export type ContentKind = "text" | "json";
export type OrganizationStatus = "off" | "pending" | "organized" | "failed" | "merged";

export interface OrganizedFact {
  key: string;
  value: string;
  observedAt: string;
  sourceId: string;
}

export interface FactHistoryEntry {
  key: string;
  value: string;
  observedAt: string;
  sourceId: string;
}

export interface RelatedRecord {
  id: string;
  type: string;
  reason: string;
}

export interface OrganizedView {
  summary: string;
  facts: OrganizedFact[];
  factHistory: FactHistoryEntry[];
  related: RelatedRecord[];
  typeCheck: {
    ok: boolean;
    suggestedType?: string;
    reason: string;
  };
  model: string;
  organizedAt: string;
  sourceHash: string;
}

export interface EntityRecord {
  id: string;
  type: string;
  content: string | unknown;
  contentKind: ContentKind;
  searchText: string;
  createdAt: string;
  updatedAt: string;
  fedAt: string;
  observedAt?: string | null;
  createdBy: string;
  updatedBy: string;
  organizationStatus?: OrganizationStatus;
  organized?: OrganizedView | null;
  sourceHash?: string;
  mergedInto?: string | null;
  mergedFrom?: string[];
  preMerge?: {
    organized?: OrganizedView | null;
    organizationStatus?: OrganizationStatus;
    observedAt?: string | null;
    mergedFrom?: string[];
    mergedInto?: string | null;
  };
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
  from?: string;
  to?: string;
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
