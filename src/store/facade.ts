import { AppError } from "../errors.js";
import type {
  EntityRecord,
  KeyRecord,
  SearchQuery,
  SearchResult,
  StoreBatchInput,
  TypeRecord,
  TypeRequest,
  TypeRequestFilter,
} from "../types.js";
import type { RecordStorage, Registry, SearchIndex, TypeStorageInfo } from "./interfaces.js";
import { newStorageId } from "./names.js";
import type { Store } from "./types.js";

function withType(record: EntityRecord, typeName: string): EntityRecord {
  return { ...record, type: typeName };
}

export class CompositeStore implements Store {
  organizerStore?: import("./organizer-types.js").OrganizerStorage;

  constructor(
    private registry: Registry,
    private records: RecordStorage,
    private searchIndex: SearchIndex,
  ) {}

  private indexRetry?: (jobs: Array<{ id: string; storageId: string }>) => Promise<void>;

  private indexFailure(error: unknown): never {
    if (error instanceof AppError) throw error;
    throw new AppError(
      "search_unavailable",
      "Records were stored, but the search index could not be updated. Retry the search later or rebuild the index.",
      503,
      true,
    );
  }

  private async queueIndex(jobs: Array<{ id: string; storageId: string }>, error: unknown): Promise<void> {
    if (this.indexRetry) {
      await this.indexRetry(jobs);
      return;
    }
    this.indexFailure(error);
  }

  private async indexRecords(storageId: string, records: EntityRecord[]): Promise<void> {
    try {
      await this.searchIndex.ensureIndex(storageId);
      await this.searchIndex.indexMany(storageId, records);
    } catch (error) {
      await this.queueIndex(
        records.map((record) => ({ id: record.id, storageId })),
        error,
      );
    }
  }

  private async deleteIndexed(storageId: string, id: string): Promise<void> {
    try {
      await this.searchIndex.deleteDoc(storageId, id);
    } catch (error) {
      await this.queueIndex([{ id, storageId }], error);
    }
  }

  private async toTypeRecord(info: TypeStorageInfo): Promise<TypeRecord> {
    return {
      name: info.name,
      description: info.description,
      aliases: info.aliases,
      count: await this.registry.getCount(info.storageId),
      createdAt: info.createdAt,
      updatedAt: info.updatedAt,
    };
  }

  async listTypes(): Promise<TypeRecord[]> {
    const types = await this.registry.listTypes();
    const records = await Promise.all(types.map((type) => this.toTypeRecord(type)));
    return records.sort((a, b) => a.name.localeCompare(b.name));
  }

  async getType(name: string): Promise<TypeRecord | null> {
    const type = await this.registry.getType(name);
    return type ? this.toTypeRecord(type) : null;
  }

  async resolveType(nameOrAlias: string): Promise<TypeRecord | null> {
    const type = await this.registry.resolveType(nameOrAlias);
    return type ? this.toTypeRecord(type) : null;
  }

  async createType(input: { name: string; description?: string; aliases?: string[] }): Promise<TypeRecord> {
    if (await this.registry.resolveType(input.name)) {
      throw new AppError("type_exists", `Type or alias "${input.name}" already exists`);
    }
    const aliases = [...new Set((input.aliases ?? []).map((alias) => alias.trim()).filter(Boolean))];
    for (const alias of aliases) {
      if (alias === input.name) continue;
      if (await this.registry.resolveType(alias)) {
        throw new AppError("alias_exists", `Alias "${alias}" already exists`);
      }
    }
    const storageId = newStorageId();
    await this.records.ensureUnit(storageId);
    try {
      await this.searchIndex.ensureIndex(storageId);
    } catch {
      // A cold collection must not block type creation. The next index write recreates the index.
    }
    const created = await this.registry.createType({ ...input, aliases, storageId });
    return this.toTypeRecord(created);
  }

  async addAlias(typeName: string, alias: string): Promise<TypeRecord> {
    return this.toTypeRecord(await this.registry.addAlias(typeName, alias));
  }

  async renameOrMergeType(from: string, to: string): Promise<TypeRecord> {
    const source = await this.registry.getType(from);
    if (!source) throw new AppError("type_not_found", `Type "${from}" was not found`);
    if (from === to) return this.toTypeRecord(source);

    const target = await this.registry.getType(to);
    if (!target) {
      const renamed = await this.registry.renameType(from, to);
      return this.toTypeRecord(renamed);
    }

    let cursor: string | undefined;
    do {
      const page = await this.records.listAll(source.storageId, cursor, 50);
      if (page.items.length > 0) {
        const moved = page.items.map((item) => withType(item, target.name));
        await this.records.putMany(target.storageId, moved);
        await this.searchIndex.indexMany(target.storageId, moved);
        await this.registry.putIds(moved.map((item) => ({ id: item.id, typeName: target.name, storageId: target.storageId })));
        await this.registry.adjustCount(target.storageId, moved.length);
        for (const item of page.items) {
          await this.records.delete(source.storageId, item.id);
          await this.searchIndex.deleteDoc(source.storageId, item.id);
        }
        await this.registry.adjustCount(source.storageId, -page.items.length);
      }
      cursor = page.nextCursor;
    } while (cursor);

    for (const alias of source.aliases) {
      await this.registry.addAlias(target.name, alias);
    }
    await this.registry.deleteType(source.name);
    await this.registry.addAlias(target.name, source.name);
    await this.records.dropUnit(source.storageId);
    await this.searchIndex.dropIndex(source.storageId);
    return this.toTypeRecord((await this.registry.getType(target.name))!);
  }

  async storeBatch(input: StoreBatchInput): Promise<void> {
    let type = input.createType
      ? await this.registry.getType(input.createType.name)
      : await this.registry.resolveType(input.typeName);

    if (!type && input.createType) {
      await this.createType(input.createType);
      type = await this.registry.getType(input.createType.name);
    }
    if (!type) throw new AppError("type_not_found", `Type "${input.typeName}" was not found`);

    if (input.addAlias) {
      await this.registry.addAlias(type.name, input.addAlias);
    }

    const records = input.records.map((record) => withType(record, type!.name));
    await this.records.ensureUnit(type.storageId);
    await this.records.putMany(type.storageId, records);
    await this.registry.putIds(records.map((record) => ({ id: record.id, typeName: type!.name, storageId: type!.storageId })));
    await this.registry.adjustCount(type.storageId, records.length);
    await this.indexRecords(type.storageId, records);
    await this.syncFailedIndex(records);
  }

  async getEntity(id: string): Promise<EntityRecord | null> {
    const location = await this.registry.lookupId(id);
    if (!location) return null;
    const record = await this.records.get(location.storageId, id);
    if (!record) return null;
    const type = await this.registry.resolveType(record.type);
    return withType(record, type?.name ?? record.type);
  }

  async updateEntity(record: EntityRecord, previousType: string): Promise<void> {
    const location = await this.registry.lookupId(record.id);
    if (!location) throw new AppError("not_found", `Record "${record.id}" was not found`, 404);
    const previous = await this.registry.resolveType(previousType);
    const next = await this.registry.resolveType(record.type);
    if (!previous || !next) throw new AppError("type_not_found", "Type was not found");

    if (previous.storageId === next.storageId) {
      await this.records.putMany(next.storageId, [withType(record, next.name)]);
      await this.indexRecords(next.storageId, [withType(record, next.name)]);
      await this.syncFailedIndex([record]);
      return;
    }

    await this.records.putMany(next.storageId, [withType(record, next.name)]);
    await this.records.delete(previous.storageId, record.id);
    await this.registry.putIds([{ id: record.id, typeName: next.name, storageId: next.storageId }]);
    await this.registry.adjustCount(previous.storageId, -1);
    await this.registry.adjustCount(next.storageId, 1);
    await this.indexRecords(next.storageId, [withType(record, next.name)]);
    await this.deleteIndexed(previous.storageId, record.id);
    await this.syncFailedIndex([record]);
  }

  async deleteEntity(id: string): Promise<EntityRecord | null> {
    const location = await this.registry.lookupId(id);
    if (!location) return null;
    const deleted = await this.records.delete(location.storageId, id);
    if (!deleted) return null;
    await this.registry.deleteId(id);
    await this.registry.adjustCount(location.storageId, -1);
    await this.deleteIndexed(location.storageId, id);
    await this.organizerStore?.removeFailedId(id);
    const type = await this.registry.resolveType(deleted.type);
    return withType(deleted, type?.name ?? deleted.type);
  }

  async search(query: SearchQuery): Promise<SearchResult> {
    const types = query.type
      ? [await this.registry.resolveType(query.type)].filter((type): type is TypeStorageInfo => Boolean(type))
      : await this.registry.listTypes();
    if (query.type && types.length === 0) return { items: [] };

    const hits = await this.searchIndex.search(
      types.map((type) => type.storageId),
      query,
    );
    const byStorage = new Map(types.map((type) => [type.storageId, type]));
    const items: EntityRecord[] = [];
    for (const hit of hits.hits) {
      const record = await this.records.get(hit.storageId, hit.id);
      const type = byStorage.get(hit.storageId);
      if (record && type) items.push(withType(record, type.name));
    }
    return { items, nextCursor: hits.nextCursor };
  }

  async countOrganizationStatuses(): Promise<{ pending: number; failed: number; organized: number; merged: number }> {
    const counts = { pending: 0, failed: 0, organized: 0, merged: 0 };
    for (const type of await this.registry.listTypes()) {
      let cursor: string | undefined;
      do {
        const page = await this.records.listAll(type.storageId, cursor, 50);
        for (const record of page.items) {
          if (record.organizationStatus === "pending") counts.pending += 1;
          else if (record.organizationStatus === "failed") counts.failed += 1;
          else if (record.organizationStatus === "merged") counts.merged += 1;
          else if (record.organizationStatus === "organized") counts.organized += 1;
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    return counts;
  }

  async listTypeRecordPage(
    typeName: string,
    cursor?: string,
    limit = 50,
    filter?: { from?: string; to?: string },
  ): Promise<{ items: EntityRecord[]; nextCursor?: string }> {
    const type = await this.registry.resolveType(typeName);
    if (!type) return { items: [] };
    const page = await this.records.listAll(type.storageId, cursor, limit, filter);
    return { items: page.items.map((item) => withType(item, type.name)), nextCursor: page.nextCursor };
  }

  async listTypeRecords(typeName: string): Promise<EntityRecord[]> {
    const items: EntityRecord[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.listTypeRecordPage(typeName, cursor, 50);
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return items;
  }

  async saveRecord(record: EntityRecord): Promise<void> {
    const location = await this.registry.lookupId(record.id);
    if (!location) throw new AppError("not_found", `Record "${record.id}" was not found`, 404);
    await this.records.putMany(location.storageId, [record]);
    await this.indexRecords(location.storageId, [record]);
    await this.syncFailedIndex([record]);
  }

  private async syncFailedIndex(records: EntityRecord[]): Promise<void> {
    if (!this.organizerStore) return;
    for (const record of records) {
      if (record.organizationStatus === "failed") await this.organizerStore.putFailedId(record.id);
      else await this.organizerStore.removeFailedId(record.id);
    }
  }

  async syncIndex(id: string, storageId?: string): Promise<void> {
    const location = await this.registry.lookupId(id);
    if (location) {
      const record = await this.records.get(location.storageId, id);
      if (record) {
        const type = await this.registry.resolveType(record.type);
        await this.searchIndex.ensureIndex(location.storageId);
        await this.searchIndex.indexMany(location.storageId, [withType(record, type?.name ?? record.type)]);
        if (storageId && storageId !== location.storageId) {
          await this.searchIndex.deleteDoc(storageId, id);
        }
        return;
      }
    }
    const dropFrom = storageId ?? location?.storageId;
    if (dropFrom) await this.searchIndex.deleteDoc(dropFrom, id);
  }

  async rebuildIndex(typeName?: string): Promise<{ rebuilt: string[] }> {
    const types = typeName
      ? [await this.registry.resolveType(typeName)].filter((type): type is TypeStorageInfo => Boolean(type))
      : await this.registry.listTypes();
    if (typeName && types.length === 0) {
      throw new AppError("type_not_found", `Type "${typeName}" was not found`);
    }
    const rebuilt: string[] = [];
    for (const type of types) {
      await this.searchIndex.ensureIndex(type.storageId);
      await this.searchIndex.clearIndex(type.storageId);
      let cursor: string | undefined;
      do {
        const page = await this.records.listAll(type.storageId, cursor, 50);
        if (page.items.length > 0) {
          await this.searchIndex.indexMany(
            type.storageId,
            page.items.map((item) => withType(item, type.name)),
          );
        }
        cursor = page.nextCursor;
      } while (cursor);
      rebuilt.push(type.name);
    }
    return { rebuilt };
  }

  listKeys(): Promise<KeyRecord[]> {
    return this.registry.listKeys();
  }

  findKeyByHash(hash: string): Promise<KeyRecord | null> {
    return this.registry.findKeyByHash(hash);
  }

  hasActiveKeys(): Promise<boolean> {
    return this.registry.hasActiveKeys();
  }

  consumeOrganizerBudget(day: string, limit: number): Promise<boolean> {
    return this.registry.consumeOrganizerBudget(day, limit);
  }

  hasOrganizerBudget(day: string, limit: number): Promise<boolean> {
    return this.registry.hasOrganizerBudget(day, limit);
  }

  setIndexRetry(handler: (jobs: Array<{ id: string; storageId: string }>) => Promise<void>): void {
    this.indexRetry = handler;
  }

  putKey(record: KeyRecord): Promise<void> {
    return this.registry.putKey(record);
  }

  revokeKey(name: string): Promise<boolean> {
    return this.registry.revokeKey(name);
  }

  setKeyNoRateLimit(name: string, noRateLimit: boolean): Promise<boolean> {
    return this.registry.setKeyNoRateLimit(name, noRateLimit);
  }

  consumeRateLimit(client: string, windowId: string, limit: number): Promise<boolean> {
    return this.registry.consumeRateLimit(client, windowId, limit);
  }

  putTypeRequest(request: TypeRequest): Promise<void> {
    return this.registry.putTypeRequest(request);
  }

  getTypeRequest(id: string, consistent?: boolean): Promise<TypeRequest | null> {
    return this.registry.getTypeRequest(id, consistent);
  }

  listTypeRequests(filter?: TypeRequestFilter): Promise<TypeRequest[]> {
    return this.registry.listTypeRequests(filter);
  }

  listPendingTypeRequests(): Promise<TypeRequest[]> {
    return this.registry.listPendingTypeRequests();
  }

  findPendingTypeRequestByName(name: string): Promise<TypeRequest | null> {
    return this.registry.findPendingTypeRequestByName(name);
  }

  findPendingRenameForType(fromName: string): Promise<TypeRequest | null> {
    return this.registry.findPendingRenameForType(fromName);
  }

  countPendingTypeRequests(requestedBy: string): Promise<number> {
    return this.registry.countPendingTypeRequests(requestedBy);
  }

  findLatestRejectedTypeRequest(name: string, kind: TypeRequest["kind"]): Promise<TypeRequest | null> {
    return this.registry.findLatestRejectedTypeRequest(name, kind);
  }

  claimTypeRequestFinalize(id: string, owner: string, leaseMs: number): Promise<boolean> {
    return this.registry.claimTypeRequestFinalize(id, owner, leaseMs);
  }

  completeTypeRequest(request: TypeRequest, owner: string): Promise<boolean> {
    return this.registry.completeTypeRequest(request, owner);
  }

  consumeTypeReviewBudget(day: string, limit: number): Promise<boolean> {
    return this.registry.consumeTypeReviewBudget(day, limit);
  }

  hasTypeReviewBudget(day: string, limit: number): Promise<boolean> {
    return this.registry.hasTypeReviewBudget(day, limit);
  }

  async seedTypes(types: Array<{ name: string; description?: string; aliases?: string[] }>): Promise<void> {
    const existing = await this.registry.listTypes();
    if (existing.length > 0) return;
    for (const type of types) {
      await this.createType(type);
    }
  }

  async close(): Promise<void> {
    await this.organizerStore?.close();
    await this.searchIndex.close();
    await this.records.close();
    await this.registry.close();
  }
}
