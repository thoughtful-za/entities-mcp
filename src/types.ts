export type ContentKind = "text" | "json";

export interface EntityRecord {
  id: string;
  type: string;
  content: string | unknown;
  contentKind: ContentKind;
  searchText: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export interface TypeRecord {
  name: string;
  description: string;
  aliases: string[];
  count: number;
  createdAt: string;
  updatedAt: string;
}

export interface TypeSummary {
  name: string;
  description: string;
  aliases: string[];
  count: number;
}

export interface KeyRecord {
  name: string;
  hash: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface SearchQuery {
  text: string;
  type?: string;
  limit: number;
  cursor?: string;
}

export interface SearchResult {
  items: EntityRecord[];
  nextCursor?: string;
}

export interface StoreBatchInput {
  typeName: string;
  createType?: { name: string; description: string };
  addAlias?: string;
  records: EntityRecord[];
}

export interface CloseMatch {
  name: string;
  description: string;
  count: number;
  aliases: string[];
  score: number;
  reason: string;
}
