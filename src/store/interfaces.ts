import type { EntityRecord, KeyRecord, SearchQuery, TypeRequest, TypeRequestFilter } from "../types.js";

export interface TypeStorageInfo {
  name: string;
  storageId: string;
  description: string;
  aliases: string[];
  createdAt: string;
  updatedAt: string;
}

export interface IdLocation {
  id: string;
  storageId: string;
  typeName?: string;
}

export interface SearchHit {
  id: string;
  storageId: string;
  updatedAt: string;
}

export interface SearchHitResult {
  hits: SearchHit[];
  nextCursor?: string;
}

export interface Registry {
  listTypes(): Promise<TypeStorageInfo[]>;
  getType(name: string): Promise<TypeStorageInfo | null>;
  resolveType(nameOrAlias: string): Promise<TypeStorageInfo | null>;
  createType(input: { name: string; storageId: string; description?: string; aliases?: string[] }): Promise<TypeStorageInfo>;
  addAlias(typeName: string, alias: string): Promise<TypeStorageInfo>;
  renameType(from: string, to: string): Promise<TypeStorageInfo>;
  deleteType(name: string): Promise<void>;
  lookupId(id: string): Promise<IdLocation | null>;
  putIds(locations: IdLocation[]): Promise<void>;
  deleteId(id: string): Promise<void>;
  reassignIds(fromType: string, toType: string, toStorageId: string): Promise<void>;
  adjustCount(storageId: string, delta: number): Promise<void>;
  getCount(storageId: string): Promise<number>;
  listKeys(): Promise<KeyRecord[]>;
  findKeyByHash(hash: string): Promise<KeyRecord | null>;
  hasActiveKeys(): Promise<boolean>;
  putKey(record: KeyRecord): Promise<void>;
  revokeKey(name: string): Promise<boolean>;
  setKeyNoRateLimit(name: string, noRateLimit: boolean): Promise<boolean>;
  consumeRateLimit(client: string, windowId: string, limit: number): Promise<boolean>;
  consumeOrganizerBudget(day: string, limit: number): Promise<boolean>;
  hasOrganizerBudget(day: string, limit: number): Promise<boolean>;
  putTypeRequest(request: TypeRequest): Promise<void>;
  getTypeRequest(id: string, consistent?: boolean): Promise<TypeRequest | null>;
  listTypeRequests(filter?: TypeRequestFilter): Promise<TypeRequest[]>;
  listPendingTypeRequests(): Promise<TypeRequest[]>;
  findPendingTypeRequestByName(name: string): Promise<TypeRequest | null>;
  findPendingRenameForType(fromName: string): Promise<TypeRequest | null>;
  countPendingTypeRequests(requestedBy: string): Promise<number>;
  findLatestRejectedTypeRequest(name: string, kind: TypeRequest["kind"]): Promise<TypeRequest | null>;
  claimTypeRequestFinalize(id: string, owner: string, leaseMs: number): Promise<boolean>;
  completeTypeRequest(request: TypeRequest, owner: string): Promise<boolean>;
  consumeTypeReviewBudget(day: string, limit: number): Promise<boolean>;
  hasTypeReviewBudget(day: string, limit: number): Promise<boolean>;
  close(): Promise<void>;
}

export interface ListRecordsFilter {
  from?: string;
  to?: string;
}

export interface RecordStorage {
  ensureUnit(storageId: string): Promise<void>;
  dropUnit(storageId: string): Promise<void>;
  putMany(storageId: string, records: EntityRecord[]): Promise<void>;
  get(storageId: string, id: string): Promise<EntityRecord | null>;
  delete(storageId: string, id: string): Promise<EntityRecord | null>;
  listAll(
    storageId: string,
    cursor?: string,
    limit?: number,
    filter?: ListRecordsFilter,
  ): Promise<{ items: EntityRecord[]; nextCursor?: string }>;
  close(): Promise<void>;
}

export interface SearchIndex {
  ensureIndex(storageId: string): Promise<void>;
  dropIndex(storageId: string): Promise<void>;
  indexMany(storageId: string, records: EntityRecord[]): Promise<void>;
  deleteDoc(storageId: string, id: string): Promise<void>;
  search(storageIds: string[], query: SearchQuery): Promise<SearchHitResult>;
  clearIndex(storageId: string): Promise<void>;
  close(): Promise<void>;
}
