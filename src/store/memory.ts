import { AppError } from "../errors.js";
import { encodeCursor, matchesQuery, parseIdCursor, parseSearchCursor } from "../normalize.js";
import { inTimeRange, recordTime } from "../time.js";
import { normalizeKeyRecord, type EntityRecord, type KeyRecord, type SearchQuery, type TypeRequest, type TypeRequestFilter } from "../types.js";
import { canClaimTypeRequest, cloneTypeRequest, matchesTypeRequestFilter, sortTypeRequests } from "./type-request-store.js";
import { CompositeStore } from "./facade.js";
import { MemoryOrganizerStorage } from "./organizer-memory.js";
import type { IdLocation, RecordStorage, Registry, SearchHitResult, SearchIndex, TypeStorageInfo } from "./interfaces.js";
import { COUNT_SHARDS, countShard } from "./names.js";
import type { Store } from "./types.js";

class MemoryRegistry implements Registry {
  types = new Map<string, TypeStorageInfo>();
  aliases = new Map<string, string>();
  ids = new Map<string, IdLocation>();
  counts = new Map<string, number[]>();
  keys = new Map<string, KeyRecord>();
  rates = new Map<string, number>();
  budgets = new Map<string, number>();
  typeReviewBudgets = new Map<string, number>();
  typeRequests = new Map<string, TypeRequest>();

  async listTypes(): Promise<TypeStorageInfo[]> {
    return [...this.types.values()].map((type) => ({ ...type, aliases: [...type.aliases] }));
  }

  async getType(name: string): Promise<TypeStorageInfo | null> {
    const type = this.types.get(name);
    return type ? { ...type, aliases: [...type.aliases] } : null;
  }

  async resolveType(nameOrAlias: string): Promise<TypeStorageInfo | null> {
    return (await this.getType(nameOrAlias)) ?? (this.aliases.has(nameOrAlias) ? this.getType(this.aliases.get(nameOrAlias)!) : null);
  }

  async createType(input: { name: string; storageId: string; description?: string; aliases?: string[] }): Promise<TypeStorageInfo> {
    if (await this.resolveType(input.name)) throw new AppError("type_exists", `Type or alias "${input.name}" already exists`);
    const now = new Date().toISOString();
    const aliases: string[] = [];
    for (const alias of input.aliases ?? []) {
      if (alias === input.name) continue;
      if (await this.resolveType(alias) || aliases.includes(alias)) {
        throw new AppError("alias_exists", `Alias "${alias}" already exists`);
      }
      aliases.push(alias);
    }
    const record: TypeStorageInfo = {
      name: input.name,
      storageId: input.storageId,
      description: input.description ?? "",
      aliases,
      createdAt: now,
      updatedAt: now,
    };
    this.types.set(record.name, record);
    this.counts.set(record.storageId, Array.from({ length: COUNT_SHARDS }, () => 0));
    for (const alias of aliases) this.aliases.set(alias, record.name);
    return { ...record, aliases: [...aliases] };
  }

  async addAlias(typeName: string, alias: string): Promise<TypeStorageInfo> {
    const type = this.types.get(typeName);
    if (!type) throw new AppError("type_not_found", `Type "${typeName}" was not found`);
    if (alias === typeName) return this.getType(typeName) as Promise<TypeStorageInfo>;
    const mapped = await this.resolveType(alias);
    if (mapped && mapped.name !== typeName) throw new AppError("alias_exists", `Alias "${alias}" already exists`);
    if (!type.aliases.includes(alias)) {
      type.aliases.push(alias);
      type.aliases.sort();
      type.updatedAt = new Date().toISOString();
      this.aliases.set(alias, typeName);
    }
    return (await this.getType(typeName))!;
  }

  async renameType(from: string, to: string): Promise<TypeStorageInfo> {
    const source = this.types.get(from);
    if (!source) throw new AppError("type_not_found", `Type "${from}" was not found`);
    if (this.types.has(to) || this.aliases.has(to)) throw new AppError("type_exists", `Cannot rename to "${to}"`);
    this.types.delete(from);
    const renamed = { ...source, name: to, aliases: [...source.aliases, from].sort(), updatedAt: new Date().toISOString() };
    this.types.set(to, renamed);
    for (const [alias, typeName] of this.aliases) {
      if (typeName === from) this.aliases.set(alias, to);
    }
    this.aliases.set(from, to);
    return { ...renamed, aliases: [...renamed.aliases] };
  }

  async deleteType(name: string): Promise<void> {
    const type = this.types.get(name);
    if (!type) return;
    for (const alias of type.aliases) this.aliases.delete(alias);
    this.types.delete(name);
    this.counts.delete(type.storageId);
  }

  async lookupId(id: string): Promise<IdLocation | null> {
    return this.ids.get(id) ?? null;
  }

  async putIds(locations: IdLocation[]): Promise<void> {
    for (const location of locations) this.ids.set(location.id, { ...location });
  }

  async deleteId(id: string): Promise<void> {
    this.ids.delete(id);
  }

  async reassignIds(_fromType: string, _toType: string, _toStorageId: string): Promise<void> {}

  async adjustCount(storageId: string, delta: number): Promise<void> {
    const shards = this.counts.get(storageId) ?? Array.from({ length: COUNT_SHARDS }, () => 0);
    if (delta >= 0) {
      const shard = countShard();
      shards[shard] = (shards[shard] ?? 0) + delta;
    } else {
      let remaining = -delta;
      for (let shard = 0; shard < shards.length && remaining > 0; shard += 1) {
        const take = Math.min(shards[shard] ?? 0, remaining);
        shards[shard] = (shards[shard] ?? 0) - take;
        remaining -= take;
      }
    }
    this.counts.set(storageId, shards);
  }

  async getCount(storageId: string): Promise<number> {
    return (this.counts.get(storageId) ?? []).reduce((sum, value) => sum + value, 0);
  }

  async findKeyByHash(hash: string): Promise<KeyRecord | null> {
    const key = [...this.keys.values()].find((item) => item.hash === hash);
    return key ? normalizeKeyRecord(key) : null;
  }

  async hasActiveKeys(): Promise<boolean> {
    return [...this.keys.values()].some((key) => !key.revokedAt);
  }

  async consumeOrganizerBudget(day: string, limit: number): Promise<boolean> {
    const next = (this.budgets.get(day) ?? 0) + 1;
    if (next > limit) return false;
    this.budgets.set(day, next);
    return true;
  }

  async hasOrganizerBudget(day: string, limit: number): Promise<boolean> {
    return (this.budgets.get(day) ?? 0) < limit;
  }

  async listKeys(): Promise<KeyRecord[]> {
    return [...this.keys.values()].map((key) => normalizeKeyRecord(key)).sort((a, b) => a.name.localeCompare(b.name));
  }

  async putKey(record: KeyRecord): Promise<void> {
    this.keys.set(record.name, normalizeKeyRecord(record));
  }

  async revokeKey(name: string): Promise<boolean> {
    const key = this.keys.get(name);
    if (!key || key.revokedAt) return false;
    key.revokedAt = new Date().toISOString();
    return true;
  }

  async setKeyNoRateLimit(name: string, noRateLimit: boolean): Promise<boolean> {
    const key = this.keys.get(name);
    if (!key || key.revokedAt) return false;
    key.noRateLimit = noRateLimit;
    return true;
  }

  async consumeRateLimit(client: string, windowId: string, limit: number): Promise<boolean> {
    const key = `${client}:${windowId}`;
    const next = (this.rates.get(key) ?? 0) + 1;
    this.rates.set(key, next);
    return next <= limit;
  }

  async putTypeRequest(request: TypeRequest): Promise<void> {
    this.typeRequests.set(request.id, cloneTypeRequest(request));
  }

  async getTypeRequest(id: string, _consistent?: boolean): Promise<TypeRequest | null> {
    const request = this.typeRequests.get(id);
    return request ? cloneTypeRequest(request) : null;
  }

  async listTypeRequests(filter?: TypeRequestFilter): Promise<TypeRequest[]> {
    return sortTypeRequests([...this.typeRequests.values()].filter((request) => matchesTypeRequestFilter(request, filter)).map(cloneTypeRequest));
  }

  async listPendingTypeRequests(): Promise<TypeRequest[]> {
    return this.listTypeRequests({ state: "pending" });
  }

  async findPendingTypeRequestByName(name: string): Promise<TypeRequest | null> {
    const found = [...this.typeRequests.values()].find((request) => request.state === "pending" && request.kind === "create" && request.name === name);
    return found ? cloneTypeRequest(found) : null;
  }

  async findPendingRenameForType(fromName: string): Promise<TypeRequest | null> {
    const found = [...this.typeRequests.values()].find((request) => request.state === "pending" && request.kind === "rename" && request.fromName === fromName);
    return found ? cloneTypeRequest(found) : null;
  }

  async countPendingTypeRequests(requestedBy: string): Promise<number> {
    return [...this.typeRequests.values()].filter((request) => request.state === "pending" && request.requestedBy === requestedBy).length;
  }

  async findLatestRejectedTypeRequest(name: string, kind: TypeRequest["kind"]): Promise<TypeRequest | null> {
    const matches = sortTypeRequests(
      [...this.typeRequests.values()].filter((request) => request.state === "rejected" && request.name === name && request.kind === kind),
    );
    return matches[0] ? cloneTypeRequest(matches[0]) : null;
  }

  async claimTypeRequestFinalize(id: string, owner: string, leaseMs: number): Promise<boolean> {
    const request = this.typeRequests.get(id);
    if (!request || !canClaimTypeRequest(request)) return false;
    request.finalizeOwner = owner;
    request.finalizeExpires = Date.now() + leaseMs;
    return true;
  }

  async completeTypeRequest(request: TypeRequest, owner: string): Promise<boolean> {
    const current = this.typeRequests.get(request.id);
    if (!current || current.state !== "pending" || current.finalizeOwner !== owner) return false;
    this.typeRequests.set(request.id, cloneTypeRequest({ ...request, finalizeOwner: null, finalizeExpires: null }));
    return true;
  }

  async consumeTypeReviewBudget(day: string, limit: number): Promise<boolean> {
    const next = (this.typeReviewBudgets.get(day) ?? 0) + 1;
    if (next > limit) return false;
    this.typeReviewBudgets.set(day, next);
    return true;
  }

  async hasTypeReviewBudget(day: string, limit: number): Promise<boolean> {
    return (this.typeReviewBudgets.get(day) ?? 0) < limit;
  }

  async close(): Promise<void> {}
}

class MemoryRecords implements RecordStorage {
  units = new Map<string, Map<string, EntityRecord>>();

  async ensureUnit(storageId: string): Promise<void> {
    if (!this.units.has(storageId)) this.units.set(storageId, new Map());
  }

  async dropUnit(storageId: string): Promise<void> {
    this.units.delete(storageId);
  }

  async putMany(storageId: string, records: EntityRecord[]): Promise<void> {
    await this.ensureUnit(storageId);
    const unit = this.units.get(storageId)!;
    for (const record of records) {
      if (unit.has(record.id) && !records.every((item) => unit.has(item.id) || true)) {
        // updates reuse putMany
      }
      unit.set(record.id, structuredClone(record));
    }
  }

  async get(storageId: string, id: string): Promise<EntityRecord | null> {
    const record = this.units.get(storageId)?.get(id);
    return record ? structuredClone(record) : null;
  }

  async delete(storageId: string, id: string): Promise<EntityRecord | null> {
    const unit = this.units.get(storageId);
    const record = unit?.get(id);
    if (!record || !unit) return null;
    unit.delete(id);
    return structuredClone(record);
  }

  async listAll(
    storageId: string,
    cursor?: string,
    limit = 50,
    filter?: { from?: string; to?: string },
  ): Promise<{ items: EntityRecord[]; nextCursor?: string }> {
    const after = parseIdCursor(cursor) ?? "";
    const items = [...(this.units.get(storageId)?.values() ?? [])]
      .filter((record) => record.id > after)
      .filter((record) => inTimeRange(recordTime(record), filter?.from, filter?.to))
      .sort((a, b) => a.id.localeCompare(b.id));
    const page = items.slice(0, limit).map((item) => structuredClone(item));
    return {
      items: page,
      nextCursor: items.length > page.length && page.length > 0 ? encodeCursor({ id: page[page.length - 1]!.id }) : undefined,
    };
  }

  async close(): Promise<void> {}
}

class MemorySearch implements SearchIndex {
  units = new Map<string, Map<string, EntityRecord>>();

  async ensureIndex(storageId: string): Promise<void> {
    if (!this.units.has(storageId)) this.units.set(storageId, new Map());
  }

  async dropIndex(storageId: string): Promise<void> {
    this.units.delete(storageId);
  }

  async indexMany(storageId: string, records: EntityRecord[]): Promise<void> {
    await this.ensureIndex(storageId);
    const unit = this.units.get(storageId)!;
    for (const record of records) unit.set(record.id, structuredClone(record));
  }

  async deleteDoc(storageId: string, id: string): Promise<void> {
    this.units.get(storageId)?.delete(id);
  }

  async search(storageIds: string[], query: SearchQuery): Promise<SearchHitResult> {
    const cursor = parseSearchCursor(query.cursor);
    const hits = storageIds
      .flatMap((storageId) =>
        [...(this.units.get(storageId)?.values() ?? [])]
          .filter((record) => matchesQuery(record.searchText, query.text))
          .filter((record) => inTimeRange(recordTime(record), query.from, query.to))
          .map((record) => ({ id: record.id, storageId, updatedAt: record.updatedAt })),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      .filter((hit) => {
        if (!cursor) return true;
        return hit.updatedAt < cursor.updatedAt || (hit.updatedAt === cursor.updatedAt && hit.id > cursor.id);
      });
    const page = hits.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      hits: page,
      nextCursor: hits.length > page.length && last ? encodeCursor({ updatedAt: last.updatedAt, id: last.id }) : undefined,
    };
  }

  async clearIndex(storageId: string): Promise<void> {
    this.units.set(storageId, new Map());
  }

  async close(): Promise<void> {}
}

export class MemoryStore extends CompositeStore implements Store {
  organizerStore = new MemoryOrganizerStorage();

  constructor() {
    super(new MemoryRegistry(), new MemoryRecords(), new MemorySearch());
  }
}
