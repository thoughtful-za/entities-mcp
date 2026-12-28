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

export interface Store {
  listTypes(): Promise<TypeRecord[]>;
  getType(name: string): Promise<TypeRecord | null>;
  resolveType(nameOrAlias: string): Promise<TypeRecord | null>;
  createType(input: { name: string; description?: string; aliases?: string[] }): Promise<TypeRecord>;
  addAlias(typeName: string, alias: string): Promise<TypeRecord>;
  renameOrMergeType(from: string, to: string): Promise<TypeRecord>;
  storeBatch(input: StoreBatchInput): Promise<void>;
  getEntity(id: string): Promise<EntityRecord | null>;
  updateEntity(record: EntityRecord, previousType: string): Promise<void>;
  deleteEntity(id: string): Promise<EntityRecord | null>;
  search(query: SearchQuery): Promise<SearchResult>;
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
  setIndexRetry?(handler: (jobs: Array<{ id: string; storageId: string }>) => Promise<void>): void;
  seedTypes(types: Array<{ name: string; description?: string; aliases?: string[] }>): Promise<void>;
  rebuildIndex?(typeName?: string): Promise<{ rebuilt: string[] }>;
  listTypeRecords?(typeName: string): Promise<EntityRecord[]>;
  listTypeRecordPage?(
    typeName: string,
    cursor?: string,
    limit?: number,
    filter?: { from?: string; to?: string },
  ): Promise<{ items: EntityRecord[]; nextCursor?: string }>;
  countOrganizationStatuses?(): Promise<{ pending: number; failed: number; organized: number; merged: number }>;
  saveRecord?(record: EntityRecord): Promise<void>;
  syncIndex?(id: string, storageId?: string): Promise<void>;
  organizerStore?: import("./organizer-types.js").OrganizerStorage;
  close(): Promise<void>;
}
