import { MongoClient, type Db } from "mongodb";
import { AppError } from "../errors.js";
import { encodeCursor, parseIdCursor, parseSearchCursor, tokenizeQuery } from "../normalize.js";
import { inTimeRange, recordTime } from "../time.js";
import { normalizeKeyRecord, type EntityRecord, type KeyRecord, type SearchQuery, type TypeRequest, type TypeRequestFilter } from "../types.js";
import { canClaimTypeRequest, matchesTypeRequestFilter, normalizeTypeRequest, sortTypeRequests } from "./type-request-store.js";
import { CompositeStore } from "./facade.js";
import { MongoOrganizerStorage } from "./organizer-mongodb.js";
import type { IdLocation, RecordStorage, Registry, SearchHitResult, SearchIndex, TypeStorageInfo } from "./interfaces.js";
import { COUNT_SHARDS, countShard, typeCollectionName } from "./names.js";
import type { Store } from "./types.js";

class MongoRegistry implements Registry {
  constructor(private db: Db, private prefix: string) {}

  private types() { return this.db.collection<TypeStorageInfo>("registry_types"); }
  private aliases() { return this.db.collection<{ alias: string; typeName: string }>("registry_aliases"); }
  private ids() { return this.db.collection<IdLocation>("registry_ids"); }
  private counts() { return this.db.collection<{ storageId: string; shard: number; count: number }>("registry_counts"); }
  private keys() { return this.db.collection<KeyRecord>("registry_keys"); }
  private rates() { return this.db.collection<{ client: string; windowId: string; count: number }>("registry_rates"); }
  private typeRequests() { return this.db.collection<TypeRequest>("registry_type_requests"); }

  async ensure(): Promise<void> {
    await this.types().createIndex({ name: 1 }, { unique: true });
    await this.aliases().createIndex({ alias: 1 }, { unique: true });
    await this.ids().createIndex({ id: 1 }, { unique: true });
    await this.counts().createIndex({ storageId: 1, shard: 1 }, { unique: true });
    await this.keys().createIndex({ name: 1 }, { unique: true });
    await this.keys().createIndex({ hash: 1 });
    await this.db.collection("registry_budget").createIndex({ day: 1 }, { unique: true });
    await this.typeRequests().createIndex({ id: 1 }, { unique: true });
    await this.typeRequests().createIndex({ state: 1, name: 1 });
    await this.typeRequests().createIndex({ requestedBy: 1, state: 1 });
    await this.db.collection("registry_type_review_budget").createIndex({ day: 1 }, { unique: true });
  }

  async listTypes(): Promise<TypeStorageInfo[]> {
    return this.types().find({}, { projection: { _id: 0 } }).sort({ name: 1 }).toArray();
  }

  async getType(name: string): Promise<TypeStorageInfo | null> {
    return this.types().findOne({ name }, { projection: { _id: 0 } });
  }

  async resolveType(nameOrAlias: string): Promise<TypeStorageInfo | null> {
    const direct = await this.getType(nameOrAlias);
    if (direct) return direct;
    const alias = await this.aliases().findOne({ alias: nameOrAlias });
    return alias ? this.getType(alias.typeName) : null;
  }

  async createType(input: { name: string; storageId: string; description?: string; aliases?: string[] }): Promise<TypeStorageInfo> {
    if (await this.resolveType(input.name)) throw new AppError("type_exists", `Type or alias "${input.name}" already exists`);
    const aliases: string[] = [];
    for (const alias of input.aliases ?? []) {
      if (alias === input.name) continue;
      if ((await this.resolveType(alias)) || aliases.includes(alias)) throw new AppError("alias_exists", `Alias "${alias}" already exists`);
      aliases.push(alias);
    }
    const now = new Date().toISOString();
    const record: TypeStorageInfo = {
      name: input.name,
      storageId: input.storageId,
      description: input.description ?? "",
      aliases,
      createdAt: now,
      updatedAt: now,
    };
    await this.types().insertOne(record);
    if (aliases.length) await this.aliases().insertMany(aliases.map((alias) => ({ alias, typeName: input.name })));
    await this.counts().insertMany(Array.from({ length: COUNT_SHARDS }, (_, shard) => ({ storageId: input.storageId, shard, count: 0 })));
    return record;
  }

  async addAlias(typeName: string, alias: string): Promise<TypeStorageInfo> {
    const type = await this.getType(typeName);
    if (!type) throw new AppError("type_not_found", `Type "${typeName}" was not found`);
    if (alias === typeName || type.aliases.includes(alias)) return type;
    if (await this.resolveType(alias)) throw new AppError("alias_exists", `Alias "${alias}" already exists`);
    await this.aliases().insertOne({ alias, typeName });
    await this.types().updateOne({ name: typeName }, { $addToSet: { aliases: alias }, $set: { updatedAt: new Date().toISOString() } });
    return (await this.getType(typeName))!;
  }

  async renameType(from: string, to: string): Promise<TypeStorageInfo> {
    const source = await this.getType(from);
    if (!source) throw new AppError("type_not_found", `Type "${from}" was not found`);
    if (await this.resolveType(to)) throw new AppError("type_exists", `Cannot rename to "${to}"`);
    const aliases = [...source.aliases, from].sort();
    await this.types().insertOne({ ...source, name: to, aliases, updatedAt: new Date().toISOString() });
    await this.aliases().updateMany({ typeName: from }, { $set: { typeName: to } });
    await this.aliases().insertOne({ alias: from, typeName: to });
    await this.types().deleteOne({ name: from });
    return (await this.getType(to))!;
  }

  async deleteType(name: string): Promise<void> {
    const type = await this.getType(name);
    if (!type) return;
    await this.aliases().deleteMany({ typeName: name });
    await this.types().deleteOne({ name });
    await this.counts().deleteMany({ storageId: type.storageId });
  }

  async lookupId(id: string): Promise<IdLocation | null> {
    return this.ids().findOne({ id }, { projection: { _id: 0 } });
  }

  async putIds(locations: IdLocation[]): Promise<void> {
    for (const location of locations) {
      await this.ids().updateOne({ id: location.id }, { $set: location }, { upsert: true });
    }
  }

  async deleteId(id: string): Promise<void> {
    await this.ids().deleteOne({ id });
  }

  async reassignIds(_fromType: string, _toType: string, _toStorageId: string): Promise<void> {}

  async adjustCount(storageId: string, delta: number): Promise<void> {
    if (delta >= 0) {
      await this.counts().updateOne({ storageId, shard: countShard() }, { $inc: { count: delta } }, { upsert: true });
      return;
    }
    let remaining = -delta;
    const rows = await this.counts().find({ storageId }).sort({ shard: 1 }).toArray();
    for (const row of rows) {
      if (remaining <= 0) break;
      const take = Math.min(Math.max(0, row.count), remaining);
      if (take === 0) continue;
      await this.counts().updateOne({ storageId, shard: row.shard }, { $inc: { count: -take } });
      remaining -= take;
    }
  }

  async getCount(storageId: string): Promise<number> {
    const rows = await this.counts().find({ storageId }).toArray();
    return rows.reduce((sum, row) => sum + Math.max(0, row.count), 0);
  }

  async findKeyByHash(hash: string): Promise<KeyRecord | null> {
    const item = await this.keys().findOne({ hash }, { projection: { _id: 0 } });
    return item ? normalizeKeyRecord(item) : null;
  }

  async hasActiveKeys(): Promise<boolean> {
    return (await this.keys().countDocuments({ revokedAt: null })) > 0;
  }

  async consumeOrganizerBudget(day: string, limit: number): Promise<boolean> {
    const result = await this.db.collection<{ day: string; count: number }>("registry_budget").findOneAndUpdate(
      { day, count: { $lt: limit } },
      { $inc: { count: 1 }, $setOnInsert: { day } },
      { upsert: true, returnDocument: "after" },
    ).catch(() => null);
    if (!result) {
      const existing = await this.db.collection<{ day: string; count: number }>("registry_budget").findOne({ day });
      if (!existing) {
        await this.db.collection("registry_budget").insertOne({ day, count: 1 });
        return limit >= 1;
      }
      return false;
    }
    return true;
  }

  async hasOrganizerBudget(day: string, limit: number): Promise<boolean> {
    const existing = await this.db.collection<{ day: string; count: number }>("registry_budget").findOne({ day });
    return Number(existing?.count ?? 0) < limit;
  }

  async listKeys(): Promise<KeyRecord[]> {
    const items = await this.keys().find({}, { projection: { _id: 0 } }).sort({ name: 1 }).toArray();
    return items.map((item) => normalizeKeyRecord(item));
  }

  async putKey(record: KeyRecord): Promise<void> {
    const stored = normalizeKeyRecord(record);
    await this.keys().updateOne({ name: stored.name }, { $set: stored }, { upsert: true });
  }

  async revokeKey(name: string): Promise<boolean> {
    const result = await this.keys().updateOne({ name, revokedAt: null }, { $set: { revokedAt: new Date().toISOString() } });
    return result.modifiedCount > 0;
  }

  async setKeyNoRateLimit(name: string, noRateLimit: boolean): Promise<boolean> {
    const result = await this.keys().updateOne({ name, revokedAt: null }, { $set: { noRateLimit } });
    return result.matchedCount > 0;
  }

  async consumeRateLimit(client: string, windowId: string, limit: number): Promise<boolean> {
    const result = await this.rates().findOneAndUpdate(
      { client, windowId },
      { $inc: { count: 1 } },
      { upsert: true, returnDocument: "after" },
    );
    return Number(result?.count ?? 1) <= limit;
  }

  async putTypeRequest(request: TypeRequest): Promise<void> {
    await this.typeRequests().updateOne({ id: request.id }, { $set: request }, { upsert: true });
  }

  async getTypeRequest(id: string, _consistent?: boolean): Promise<TypeRequest | null> {
    const item = await this.typeRequests().findOne({ id }, { projection: { _id: 0 } });
    return item ? normalizeTypeRequest(item) : null;
  }

  async listTypeRequests(filter?: TypeRequestFilter): Promise<TypeRequest[]> {
    const items = await this.typeRequests().find({}, { projection: { _id: 0 } }).toArray();
    return sortTypeRequests(items.map((item) => normalizeTypeRequest(item)).filter((request) => matchesTypeRequestFilter(request, filter)));
  }

  async listPendingTypeRequests(): Promise<TypeRequest[]> {
    return this.listTypeRequests({ state: "pending" });
  }

  async findPendingTypeRequestByName(name: string): Promise<TypeRequest | null> {
    const item = await this.typeRequests().findOne({ state: "pending", kind: "create", name }, { projection: { _id: 0 } });
    return item ? normalizeTypeRequest(item) : null;
  }

  async findPendingRenameForType(fromName: string): Promise<TypeRequest | null> {
    const item = await this.typeRequests().findOne({ state: "pending", kind: "rename", fromName }, { projection: { _id: 0 } });
    return item ? normalizeTypeRequest(item) : null;
  }

  async countPendingTypeRequests(requestedBy: string): Promise<number> {
    return this.typeRequests().countDocuments({ state: "pending", requestedBy });
  }

  async findLatestRejectedTypeRequest(name: string, kind: TypeRequest["kind"]): Promise<TypeRequest | null> {
    const items = await this.typeRequests().find({ state: "rejected", name, kind }, { projection: { _id: 0 } }).toArray();
    const sorted = sortTypeRequests(items.map((item) => normalizeTypeRequest(item)));
    return sorted[0] ?? null;
  }

  async claimTypeRequestFinalize(id: string, owner: string, leaseMs: number): Promise<boolean> {
    const current = await this.getTypeRequest(id);
    if (!current || !canClaimTypeRequest(current)) return false;
    const now = Date.now();
    const result = await this.typeRequests().findOneAndUpdate(
      {
        id,
        state: "pending",
        $or: [{ finalizeOwner: null }, { finalizeOwner: { $exists: false } }, { finalizeExpires: { $lte: now } }],
      },
      { $set: { finalizeOwner: owner, finalizeExpires: now + leaseMs } },
      { returnDocument: "after" },
    );
    return Boolean(result);
  }

  async completeTypeRequest(request: TypeRequest, owner: string): Promise<boolean> {
    const result = await this.typeRequests().findOneAndUpdate(
      { id: request.id, state: "pending", finalizeOwner: owner },
      { $set: { ...request, finalizeOwner: null, finalizeExpires: null } },
      { returnDocument: "after" },
    );
    return Boolean(result);
  }

  async consumeTypeReviewBudget(day: string, limit: number): Promise<boolean> {
    const result = await this.db.collection<{ day: string; count: number }>("registry_type_review_budget").findOneAndUpdate(
      { day, count: { $lt: limit } },
      { $inc: { count: 1 }, $setOnInsert: { day } },
      { upsert: true, returnDocument: "after" },
    ).catch(() => null);
    if (!result) {
      const existing = await this.db.collection<{ day: string; count: number }>("registry_type_review_budget").findOne({ day });
      if (!existing) {
        await this.db.collection("registry_type_review_budget").insertOne({ day, count: 1 });
        return limit >= 1;
      }
      return false;
    }
    return true;
  }

  async hasTypeReviewBudget(day: string, limit: number): Promise<boolean> {
    const existing = await this.db.collection<{ day: string; count: number }>("registry_type_review_budget").findOne({ day });
    return Number(existing?.count ?? 0) < limit;
  }

  async close(): Promise<void> {}
}

function mongoTimeClause(from?: string, to?: string): Record<string, unknown> {
  const range = {
    ...(from ? { $gte: from } : {}),
    ...(to ? { $lte: to } : {}),
  };
  const missingTime = { $or: [{ recordTime: { $exists: false } }, { recordTime: null }] };
  const missingObserved = { $or: [{ observedAt: { $exists: false } }, { observedAt: null }, { observedAt: "" }] };
  return {
    $or: [
      { recordTime: range },
      {
        $and: [
          missingTime,
          {
            $or: [
              { observedAt: range },
              { $and: [missingObserved, { fedAt: range }] },
              {
                $and: [
                  missingObserved,
                  { $or: [{ fedAt: { $exists: false } }, { fedAt: null }, { fedAt: "" }] },
                  { createdAt: range },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

class MongoRecords implements RecordStorage {
  constructor(private db: Db, private prefix: string) {}

  private collection(storageId: string) {
    return this.db.collection<EntityRecord>(typeCollectionName(this.prefix, storageId));
  }

  async ensureUnit(storageId: string): Promise<void> {
    await this.collection(storageId).createIndex({ id: 1 }, { unique: true });
    await this.collection(storageId).createIndex({ recordTime: 1, id: 1 });
    await this.collection(storageId).createIndex({ observedAt: 1, id: 1 });
    await this.collection(storageId).createIndex({ fedAt: 1, id: 1 });
  }

  async dropUnit(storageId: string): Promise<void> {
    await this.collection(storageId).drop().catch(() => undefined);
  }

  async putMany(storageId: string, records: EntityRecord[]): Promise<void> {
    await this.ensureUnit(storageId);
    for (const record of records) {
      await this.collection(storageId).updateOne({ id: record.id }, { $set: { ...record, recordTime: recordTime(record) } }, { upsert: true });
    }
  }

  async get(storageId: string, id: string): Promise<EntityRecord | null> {
    const item = await this.collection(storageId).findOne({ id }, { projection: { _id: 0, recordTime: 0 } });
    return item;
  }

  async delete(storageId: string, id: string): Promise<EntityRecord | null> {
    const existing = await this.get(storageId, id);
    if (!existing) return null;
    await this.collection(storageId).deleteOne({ id });
    return existing;
  }

  async listAll(
    storageId: string,
    cursor?: string,
    limit = 50,
    filter?: { from?: string; to?: string },
  ): Promise<{ items: EntityRecord[]; nextCursor?: string }> {
    await this.ensureUnit(storageId);
    const after = parseIdCursor(cursor);
    const query: Record<string, unknown> = after ? { id: { $gt: after } } : {};
    if (filter?.from || filter?.to) {
      query.$and = [mongoTimeClause(filter.from, filter.to)];
    }
    const items = await this.collection(storageId)
      .find(query, { projection: { _id: 0, recordTime: 0 } })
      .sort({ id: 1 })
      .limit(limit)
      .toArray();
    return { items, nextCursor: items.length === limit ? encodeCursor({ id: items[items.length - 1]?.id }) : undefined };
  }

  async close(): Promise<void> {}
}

class MongoSearch implements SearchIndex {
  constructor(private db: Db, private prefix: string) {}

  private collection(storageId: string) {
    return this.db.collection<{
      id: string;
      searchText: string;
      updatedAt: string;
      recordTime?: string;
      observedAt?: string | null;
      fedAt?: string;
      createdAt?: string;
    }>(`${typeCollectionName(this.prefix, storageId)}_search`);
  }

  private records(storageId: string) {
    return this.db.collection<EntityRecord>(typeCollectionName(this.prefix, storageId));
  }

  async ensureIndex(storageId: string): Promise<void> {
    await this.collection(storageId).createIndex({ id: 1 }, { unique: true });
    await this.collection(storageId).createIndex({ searchText: "text" });
  }

  async dropIndex(storageId: string): Promise<void> {
    await this.collection(storageId).drop().catch(() => undefined);
  }

  async indexMany(storageId: string, records: EntityRecord[]): Promise<void> {
    await this.ensureIndex(storageId);
    for (const record of records) {
      await this.collection(storageId).updateOne(
        { id: record.id },
        {
          $set: {
            id: record.id,
            searchText: record.searchText,
            updatedAt: record.updatedAt,
            recordTime: recordTime(record),
            observedAt: record.observedAt ?? null,
            fedAt: record.fedAt ?? record.createdAt,
            createdAt: record.createdAt,
          },
        },
        { upsert: true },
      );
    }
  }

  async deleteDoc(storageId: string, id: string): Promise<void> {
    await this.collection(storageId).deleteOne({ id });
  }

  async search(storageIds: string[], query: SearchQuery): Promise<SearchHitResult> {
    const tokens = tokenizeQuery(query.text);
    const cursor = parseSearchCursor(query.cursor);
    const hits = (
      await Promise.all(
        storageIds.map(async (storageId) => {
          await this.ensureIndex(storageId);
          const filter: Record<string, unknown> = tokens.length ? { $text: { $search: tokens.join(" ") } } : {};
          const rows = await this.collection(storageId).find(filter, { projection: { _id: 0 } }).toArray();
          const matched = [];
          for (const row of rows) {
            if (!tokens.every((token) => row.searchText.includes(token))) continue;
            if (query.from || query.to) {
              let time = row.recordTime;
              if (!time && (row.observedAt || row.fedAt || row.createdAt)) {
                time = row.observedAt || row.fedAt || row.createdAt;
              }
              if (!time) {
                const record = await this.records(storageId).findOne({ id: row.id }, { projection: { _id: 0 } });
                time = record ? recordTime(record) : undefined;
              }
              if (!time || !inTimeRange(time, query.from, query.to)) continue;
            }
            matched.push({ id: row.id, storageId, updatedAt: row.updatedAt });
          }
          return matched;
        }),
      )
    )
      .flat()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      .filter((hit) => {
        if (!cursor) return true;
        return hit.updatedAt < cursor.updatedAt || (hit.updatedAt === cursor.updatedAt && hit.id > cursor.id);
      });
    const page = hits.slice(0, query.limit);
    const last = page[page.length - 1];
    return { hits: page, nextCursor: hits.length > page.length && last ? encodeCursor({ updatedAt: last.updatedAt, id: last.id }) : undefined };
  }

  async clearIndex(storageId: string): Promise<void> {
    await this.ensureIndex(storageId);
    await this.collection(storageId).deleteMany({});
  }

  async close(): Promise<void> {}
}

export class MongoStore extends CompositeStore implements Store {
  organizerStore: MongoOrganizerStorage;

  constructor(
    private client: MongoClient,
    db: Db,
    prefix: string,
  ) {
    super(new MongoRegistry(db, prefix), new MongoRecords(db, prefix), new MongoSearch(db, prefix));
    this.organizerStore = new MongoOrganizerStorage(db);
  }

  static async connect(uri: string, dbName: string, prefix: string): Promise<MongoStore> {
    const client = new MongoClient(uri);
    await client.connect();
    const db = client.db(dbName);
    const registry = new MongoRegistry(db, prefix);
    await registry.ensure();
    const store = new MongoStore(client, db, prefix);
    await store.organizerStore.ensure();
    return store;
  }

  override async close(): Promise<void> {
    await super.close();
    await this.client.close();
  }
}
