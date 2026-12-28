import type {
  BacklogItem,
  EvidenceEntry,
  IdentifierHit,
  Membership,
  OrganizerStorage,
  OriginalVersion,
  ReprocessRun,
} from "./organizer-types.js";

export class MemoryOrganizerStorage implements OrganizerStorage {
  private identifiers = new Map<string, Map<string, IdentifierHit>>();
  private versions = new Map<string, OriginalVersion[]>();
  private membership = new Map<string, Membership>();
  private members = new Map<string, Set<string>>();
  private evidence = new Map<string, EvidenceEntry[]>();
  private backlog = new Map<string, BacklogItem>();
  private failed = new Set<string>();
  private cache = new Map<string, unknown>();
  private runs = new Map<string, ReprocessRun>();
  private locks = new Map<string, { owner: string; expires: number }>();
  private skills = new Map<string, string>();
  private shares = new Map<string, number>();
  private unmerged = new Set<string>();
  private chains = new Map<string, import("./organizer-types.js").ActiveChain>();

  async ensure(): Promise<void> {}

  async putIdentifiers(originalId: string, entityId: string, entries: Array<{ kind: string; value: string }>): Promise<void> {
    for (const [key, map] of this.identifiers) {
      map.delete(originalId);
      if (map.size === 0) this.identifiers.delete(key);
    }
    const seen = new Set<string>();
    for (const entry of entries) {
      const key = `${entry.kind}:${entry.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const map = this.identifiers.get(key) ?? new Map<string, IdentifierHit>();
      map.set(originalId, { originalId, entityId });
      this.identifiers.set(key, map);
    }
  }

  async lookupIdentifier(kind: string, value: string, limit = 50): Promise<IdentifierHit[]> {
    return [...(this.identifiers.get(`${kind}:${value}`)?.values() ?? [])].slice(0, limit);
  }

  async identifierCount(kind: string, value: string): Promise<number> {
    const hits = await this.lookupIdentifier(kind, value, 500);
    return new Set(hits.map((hit) => hit.entityId ?? hit.originalId)).size;
  }

  async putVersion(version: OriginalVersion): Promise<void> {
    const list = this.versions.get(version.id) ?? [];
    list.push(structuredClone(version));
    this.versions.set(version.id, list);
  }

  async listVersions(originalId: string): Promise<OriginalVersion[]> {
    return (this.versions.get(originalId) ?? []).map((item) => structuredClone(item));
  }

  async getMembership(originalId: string): Promise<Membership | null> {
    const item = this.membership.get(originalId);
    return item ? { ...item } : null;
  }

  async setMembership(membership: Membership): Promise<void> {
    const previous = this.membership.get(membership.originalId);
    if (previous) this.members.get(previous.entityId)?.delete(membership.originalId);
    this.membership.set(membership.originalId, { ...membership });
    const set = this.members.get(membership.entityId) ?? new Set<string>();
    set.add(membership.originalId);
    this.members.set(membership.entityId, set);
  }

  async listMembers(entityId: string): Promise<string[]> {
    return [...(this.members.get(entityId) ?? [])];
  }

  async clearMembership(originalId: string): Promise<void> {
    const previous = this.membership.get(originalId);
    if (previous) this.members.get(previous.entityId)?.delete(originalId);
    this.membership.delete(originalId);
  }

  async appendEvidence(entry: EvidenceEntry): Promise<void> {
    const list = this.evidence.get(entry.recordId) ?? [];
    list.push(structuredClone(entry));
    this.evidence.set(entry.recordId, list);
  }

  async listEvidence(recordId: string): Promise<EvidenceEntry[]> {
    return (this.evidence.get(recordId) ?? []).map((item) => structuredClone(item));
  }

  async enqueueBacklog(item: BacklogItem): Promise<void> {
    const previous = this.backlog.get(item.id);
    this.backlog.set(item.id, {
      ...(previous ?? item),
      ...item,
      attempts: item.attempts ?? previous?.attempts ?? 0,
    });
  }

  async removeBacklog(id: string): Promise<void> {
    this.backlog.delete(id);
  }

  async listBacklog(limit = 50): Promise<BacklogItem[]> {
    return [...this.backlog.values()].sort((a, b) => a.enqueuedAt.localeCompare(b.enqueuedAt) || a.id.localeCompare(b.id)).slice(0, limit);
  }

  async getBacklog(id: string): Promise<BacklogItem | null> {
    const item = this.backlog.get(id);
    return item ? { ...item } : null;
  }

  async claimBacklog(limit: number, owner: string, ttlMs: number): Promise<BacklogItem[]> {
    const claimed: BacklogItem[] = [];
    for (const item of await this.listBacklog(limit * 2)) {
      if (claimed.length >= limit) break;
      if (await this.tryLock(`CLAIM#${item.id}`, owner, ttlMs)) claimed.push({ ...item });
    }
    return claimed;
  }

  async backlogCount(): Promise<number> {
    return this.backlog.size;
  }

  async hasBacklog(): Promise<boolean> {
    return this.backlog.size > 0;
  }

  async putFailedId(id: string): Promise<void> {
    this.failed.add(id);
  }

  async removeFailedId(id: string): Promise<void> {
    this.failed.delete(id);
  }

  async listFailedIds(): Promise<string[]> {
    return [...this.failed].sort();
  }

  async getCache(key: string): Promise<unknown | null> {
    return this.cache.has(key) ? structuredClone(this.cache.get(key)) : null;
  }

  async putCache(key: string, value: unknown): Promise<void> {
    this.cache.set(key, structuredClone(value));
  }

  async putRun(run: ReprocessRun): Promise<void> {
    this.runs.set(run.id, structuredClone(run));
  }

  async getRun(id: string): Promise<ReprocessRun | null> {
    const run = this.runs.get(id);
    return run ? structuredClone(run) : null;
  }

  async putActiveChain(chain: import("./organizer-types.js").ActiveChain): Promise<void> {
    this.chains.set(chain.id, { ...chain });
  }

  async getActiveChain(id: string): Promise<import("./organizer-types.js").ActiveChain | null> {
    const chain = this.chains.get(id);
    return chain ? { ...chain } : null;
  }

  async listActiveChains(): Promise<import("./organizer-types.js").ActiveChain[]> {
    return [...this.chains.values()].map((chain) => ({ ...chain }));
  }

  async removeActiveChain(id: string): Promise<void> {
    this.chains.delete(id);
  }

  async claimActiveChain(id: string, chainId: string, sequence: number, owner: string, leaseMs: number): Promise<boolean> {
    const chain = this.chains.get(id);
    if (!chain || chain.chainId !== chainId || chain.sequence !== sequence) return false;
    if (chain.sliceOwner && (chain.sliceExpires ?? 0) > Date.now()) return false;
    this.chains.set(id, { ...chain, sliceOwner: owner, sliceExpires: Date.now() + leaseMs });
    return true;
  }

  async handoffActiveChain(id: string, chainId: string, sequence: number, owner: string): Promise<boolean> {
    const chain = this.chains.get(id);
    if (!chain || chain.chainId !== chainId || chain.sequence !== sequence || chain.sliceOwner !== owner) return false;
    this.chains.set(id, {
      ...chain,
      sequence: sequence + 1,
      sliceOwner: undefined,
      sliceExpires: undefined,
      drainRestarts: 0,
      graceUntil: Date.now() + 120000,
    });
    return true;
  }

  async releaseActiveChain(id: string, chainId: string, sequence: number, owner: string, error?: string): Promise<void> {
    const chain = this.chains.get(id);
    if (!chain || chain.chainId !== chainId || chain.sequence !== sequence || chain.sliceOwner !== owner) return;
    this.chains.set(id, { ...chain, sliceOwner: undefined, sliceExpires: undefined, lastError: error ?? chain.lastError });
  }

  async tryLock(key: string, owner: string, ttlMs: number): Promise<boolean> {
    const current = this.locks.get(key);
    if (current && current.expires > Date.now() && current.owner !== owner) return false;
    this.locks.set(key, { owner, expires: Date.now() + ttlMs });
    return true;
  }

  async unlock(key: string, owner: string): Promise<void> {
    const current = this.locks.get(key);
    if (current?.owner === owner) this.locks.delete(key);
  }

  async tryClaimDrainWake(ttlMs: number): Promise<boolean> {
    const current = this.locks.get("DRAIN_WAKE");
    if (current && current.expires > Date.now()) return false;
    this.locks.set("DRAIN_WAKE", { owner: "drain-wake", expires: Date.now() + ttlMs });
    return true;
  }

  async releaseDrainWake(): Promise<void> {
    this.locks.delete("DRAIN_WAKE");
  }

  async getSkillOverride(skillId: string): Promise<string | null> {
    return this.skills.get(skillId) ?? null;
  }

  async putSkillOverride(skillId: string, markdown: string): Promise<void> {
    this.skills.set(skillId, markdown);
  }

  async consumeShare(day: string, share: string, limit: number): Promise<boolean> {
    const key = `${day}:${share}`;
    const next = (this.shares.get(key) ?? 0) + 1;
    if (next > limit) return false;
    this.shares.set(key, next);
    return true;
  }

  async putUnmergePair(leftId: string, rightId: string): Promise<void> {
    this.unmerged.add([leftId, rightId].sort().join(":"));
  }

  async hasUnmergePair(leftId: string, rightId: string): Promise<boolean> {
    return this.unmerged.has([leftId, rightId].sort().join(":"));
  }

  async close(): Promise<void> {}
}
