export interface IdentifierHit {
  originalId: string;
  entityId?: string;
}

export interface OriginalVersion {
  id: string;
  versionAt: string;
  type: string;
  content: unknown;
  contentKind: "text" | "json";
  fedAt: string;
  observedAt?: string | null;
  updatedBy: string;
}

export interface Membership {
  originalId: string;
  entityId: string;
  skillId?: string;
  skillVersion?: string;
}

export interface EvidenceEntry {
  id: string;
  recordId: string;
  runId: string;
  createdAt: string;
  skillId: string;
  skillVersion: string;
  specVersion: string;
  decision: string;
  payload: unknown;
}

export interface BacklogItem {
  id: string;
  enqueuedAt: string;
  reason: string;
  attempts?: number;
}

export interface ExtractCacheEntry {
  key: string;
  value: unknown;
}

export interface ReprocessRun {
  id: string;
  createdAt: string;
  updatedAt: string;
  state: "planned" | "dry-run" | "preview" | "applying" | "paused" | "done" | "cancelled" | "rolled-back" | "failed";
  error?: string;
  selection: unknown;
  cursor?: string;
  progress: { total: number; done: number; modelCalls: number };
  preview?: unknown;
  snapshot?: unknown;
  dirtyIds?: string[];
  snapshotIds?: string[];
  mode?: "preview" | "apply";
  shadow?: unknown;
}

export interface ActiveChain {
  id: string;
  chainId: string;
  sequence: number;
  kind: "backfill" | "reprocess";
  runId?: string;
  concurrency?: number;
  fresh?: boolean;
  sliceOwner?: string;
  sliceExpires?: number;
  drainRestarts?: number;
  graceUntil?: number;
  lastError?: string;
}

export interface OrganizerStorage {
  ensure(): Promise<void>;
  putIdentifiers(originalId: string, entityId: string, entries: Array<{ kind: string; value: string }>): Promise<void>;
  lookupIdentifier(kind: string, value: string, limit?: number): Promise<IdentifierHit[]>;
  identifierCount(kind: string, value: string): Promise<number>;
  putVersion(version: OriginalVersion): Promise<void>;
  listVersions(originalId: string): Promise<OriginalVersion[]>;
  getMembership(originalId: string): Promise<Membership | null>;
  setMembership(membership: Membership): Promise<void>;
  listMembers(entityId: string): Promise<string[]>;
  clearMembership(originalId: string): Promise<void>;
  appendEvidence(entry: EvidenceEntry): Promise<void>;
  listEvidence(recordId: string): Promise<EvidenceEntry[]>;
  enqueueBacklog(item: BacklogItem): Promise<void>;
  removeBacklog(id: string): Promise<void>;
  listBacklog(limit?: number): Promise<BacklogItem[]>;
  getBacklog(id: string): Promise<BacklogItem | null>;
  claimBacklog(limit: number, owner: string, ttlMs: number): Promise<BacklogItem[]>;
  backlogCount(): Promise<number>;
  hasBacklog(): Promise<boolean>;
  putFailedId(id: string): Promise<void>;
  removeFailedId(id: string): Promise<void>;
  listFailedIds(): Promise<string[]>;
  getCache(key: string): Promise<unknown | null>;
  putCache(key: string, value: unknown): Promise<void>;
  putRun(run: ReprocessRun): Promise<void>;
  getRun(id: string): Promise<ReprocessRun | null>;
  putActiveChain(chain: ActiveChain): Promise<void>;
  getActiveChain(id: string): Promise<ActiveChain | null>;
  listActiveChains(): Promise<ActiveChain[]>;
  removeActiveChain(id: string): Promise<void>;
  claimActiveChain(id: string, chainId: string, sequence: number, owner: string, leaseMs: number): Promise<boolean>;
  handoffActiveChain(id: string, chainId: string, sequence: number, owner: string): Promise<boolean>;
  releaseActiveChain(id: string, chainId: string, sequence: number, owner: string, error?: string): Promise<void>;
  tryLock(key: string, owner: string, ttlMs: number): Promise<boolean>;
  unlock(key: string, owner: string): Promise<void>;
  tryClaimDrainWake(ttlMs: number): Promise<boolean>;
  releaseDrainWake(): Promise<void>;
  getSkillOverride(skillId: string): Promise<string | null>;
  putSkillOverride(skillId: string, markdown: string): Promise<void>;
  consumeShare(day: string, share: string, limit: number): Promise<boolean>;
  putUnmergePair(leftId: string, rightId: string): Promise<void>;
  hasUnmergePair(leftId: string, rightId: string): Promise<boolean>;
  close(): Promise<void>;
}

export function unmergePairKey(leftId: string, rightId: string): string {
  return [leftId, rightId].sort().join(":");
}
