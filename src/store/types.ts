import type {
  EntityRecord,
  KeyRecord,
  SearchQuery,
  SearchResult,
  StoreBatchInput,
  TypeRecord,
} from "../types.js";

export interface Store {
  listTypes(): Promise<TypeRecord[]>;
  getType(name: string): Promise<TypeRecord | null>;
  resolveType(nameOrAlias: string): Promise<TypeRecord | null>;
  createType(input: { name: string; description?: string; aliases?: string[]; freshnessSeconds?: number }): Promise<TypeRecord>;
  addAlias(typeName: string, alias: string): Promise<TypeRecord>;
  renameOrMergeType(from: string, to: string): Promise<TypeRecord>;
  storeBatch(input: StoreBatchInput): Promise<void>;
  getEntity(id: string): Promise<EntityRecord | null>;
  updateEntity(record: EntityRecord, previousType: string): Promise<void>;
  deleteEntity(id: string): Promise<EntityRecord | null>;
  search(query: SearchQuery): Promise<SearchResult>;
  listKeys(): Promise<KeyRecord[]>;
  putKey(record: KeyRecord): Promise<void>;
  revokeKey(name: string): Promise<boolean>;
  consumeRateLimit(client: string, windowId: string, limit: number): Promise<boolean>;
  seedTypes(types: Array<{ name: string; description?: string; aliases?: string[] }>): Promise<void>;
  rebuildIndex?(typeName?: string): Promise<{ rebuilt: string[] }>;
  listTypeRecords?(typeName: string): Promise<EntityRecord[]>;
  saveRecord?(record: EntityRecord): Promise<void>;
  close(): Promise<void>;
}
