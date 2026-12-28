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
  skillId?: string;
  skillVersion?: string;
  specVersion?: string;
  skillSha256?: string;
  organizedType?: string;
  panelModels?: string[];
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

export type TypeRequestKind = "create" | "rename";
export type TypeRequestState = "pending" | "approved" | "rejected";

export interface TypeRequest {
  id: string;
  kind: TypeRequestKind;
  state: TypeRequestState;
  name: string;
  fromName: string | null;
  description: string;
  aliases: string[];
  reason: string | null;
  requestedBy: string;
  createdAt: string;
  reviewEndsAt: string;
  finalizedAt: string | null;
  rejectCode: string | null;
  rejectReason: string | null;
  suggestedType: string | null;
  reviewAttempts: number;
  recordCount: number | null;
  finalizeOwner: string | null;
  finalizeExpires: number | null;
}

export interface TypeRequestFilter {
  state?: TypeRequestState;
  requestedBy?: string;
  name?: string;
  kind?: TypeRequestKind;
  fromName?: string;
}

export interface KeyRecord {
  name: string;
  hash: string;
  createdAt: string;
  revokedAt: string | null;
  noRateLimit?: boolean;
}

export function keyHasNoRateLimit(key: Pick<KeyRecord, "noRateLimit"> | null | undefined): boolean {
  return key?.noRateLimit === true;
}

export function normalizeKeyRecord(item: {
  name: string;
  hash: string;
  createdAt: string;
  revokedAt?: string | null;
  noRateLimit?: boolean | number | null;
}): KeyRecord {
  return {
    name: item.name,
    hash: item.hash,
    createdAt: item.createdAt,
    revokedAt: item.revokedAt ?? null,
    noRateLimit: item.noRateLimit === true || item.noRateLimit === 1,
  };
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
