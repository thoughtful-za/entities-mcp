export type FactCardinality = "single" | "multi";
export type FactRole = "identity" | "supporting" | "connection" | "noise";
export type EvidenceClass = "strong" | "supporting" | "connection" | "noise" | "contradiction";
export type MatchDecision = "same" | "related" | "separate" | "uncertain";
export type PhoneClass =
  | "mobile"
  | "mobile_small"
  | "fixed_or_mobile"
  | "landline"
  | "voip"
  | "toll_free"
  | "premium"
  | "shared_cost"
  | "unknown"
  | "country_unknown";

export interface CanonicalFactDef {
  name: string;
  cardinality: FactCardinality;
  aliases: string[];
  normalizer: string;
  role: FactRole;
}

export interface LoadedSkill {
  id: string;
  version: string;
  status: string;
  appliesTo: string[];
  sha256: string;
  text: string;
  specVersion: string;
  rules?: SkillRules;
}

export interface ExtractedFact {
  key: string;
  value: string;
  canonical: string;
  cardinality: FactCardinality;
  role: FactRole;
  normalized: string;
  phoneClass?: PhoneClass;
  placeholder?: boolean;
  invalidCheck?: boolean;
  lookupKeys: string[];
}

export interface ExtractedRecord {
  id: string;
  type: string;
  organizedType?: string;
  source: string;
  contentHash: string;
  recordTime: string;
  fedAt: string;
  facts: ExtractedFact[];
  summary: string;
  typeCheck: { ok: boolean; suggestedType?: string; reason: string; confidence?: number };
  identicalKey: string;
}

export interface EvidenceItem {
  fact: string;
  value: string;
  class: EvidenceClass;
  weight: number;
  reason: string;
}

export interface PairScore {
  leftId: string;
  rightId: string;
  score: number;
  decision: MatchDecision;
  strongIdentity: boolean;
  contradiction: boolean;
  blockingContradiction: boolean;
  connection: boolean;
  supportingSum: number;
  clearlyDifferentName: boolean;
  relatedReason?: string;
  evidence: EvidenceItem[];
}

export interface SkillRules {
  id: string;
  sameAt: number;
  relatedAt: number;
  uncertainMin: number;
  uncertainMax: number;
  candidateLimit: number;
  commonLimits: Record<string, number>;
  facts: CanonicalFactDef[];
  mergeNeedsStrong: boolean;
  weights: Record<string, number>;
  phoneClasses: Record<string, { role: "strong" | "supporting" | "connection"; weight: number }>;
}
