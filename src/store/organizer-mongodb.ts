import type { Db } from "mongodb";
import type {
  BacklogItem,
  EvidenceEntry,
  IdentifierHit,
  Membership,
  OrganizerStorage,
  OriginalVersion,
  ReprocessRun,
} from "./organizer-types.js";

export class MongoOrganizerStorage implements OrganizerStorage {
  constructor(private db: Db) {}

  async ensure(): Promise<void> {
    await this.db.collection("organizer_identifiers").createIndex({ kind: 1, value: 1, originalId: 1 }, { unique: true });
    await this.db.collection("organizer_identifiers").createIndex({ originalId: 1 });
    await this.db.collection("organizer_versions").createIndex({ id: 1, versionAt: 1 }, { unique: true });
    await this.db.collection("organizer_membership").createIndex({ originalId: 1 }, { unique: true });
    await this.db.collection("organizer_membership").createIndex({ entityId: 1 });
    await this.db.collection("organizer_backlog").createIndex({ id: 1 }, { unique: true });
    await this.db.collection("organizer_backlog").createIndex({ enqueuedAt: 1, id: 1 });
    await this.db.collection("organizer_failed").createIndex({ id: 1 }, { unique: true });
    await this.db.collection("organizer_chains").createIndex({ id: 1 }, { unique: true });
    await this.db.collection("organizer_runs").createIndex({ id: 1 }, { unique: true });
    await this.db.collection("organizer_cache").createIndex({ key: 1 }, { unique: true });
  }

  async putIdentifiers(originalId: string, entityId: string, entries: Array<{ kind: string; value: string }>): Promise<void> {
    await this.ensure();
    await this.db.collection("organizer_identifiers").deleteMany({ originalId });
    const seen = new Set<string>();
    const unique = entries.filter((entry) => {
      const key = `${entry.kind}\0${entry.value}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (unique.length) {
      await this.db.collection("organizer_identifiers").insertMany(unique.map((entry) => ({ ...entry, originalId, entityId })));
    }
  }

  async lookupIdentifier(kind: string, value: string, limit = 50): Promise<IdentifierHit[]> {
    await this.ensure();
    const rows = await this.db.collection<{ originalId: string; entityId: string }>("organizer_identifiers").find({ kind, value }).limit(limit).toArray();
    return rows.map((row) => ({ originalId: row.originalId, entityId: row.entityId }));
  }

  async identifierCount(kind: string, value: string): Promise<number> {
    const hits = await this.lookupIdentifier(kind, value, 500);
    return new Set(hits.map((hit) => hit.entityId ?? hit.originalId)).size;
  }

  async putVersion(version: OriginalVersion): Promise<void> {
    await this.ensure();
    await this.db.collection("organizer_versions").updateOne({ id: version.id, versionAt: version.versionAt }, { $set: version }, { upsert: true });
  }

  async listVersions(originalId: string): Promise<OriginalVersion[]> {
    return this.db.collection<OriginalVersion>("organizer_versions").find({ id: originalId }, { projection: { _id: 0 } }).sort({ versionAt: 1 }).toArray();
  }

  async getMembership(originalId: string): Promise<Membership | null> {
    return this.db.collection<Membership>("organizer_membership").findOne({ originalId }, { projection: { _id: 0 } });
  }

  async setMembership(membership: Membership): Promise<void> {
    await this.ensure();
    await this.db.collection("organizer_membership").updateOne({ originalId: membership.originalId }, { $set: membership }, { upsert: true });
  }

  async listMembers(entityId: string): Promise<string[]> {
    const rows = await this.db.collection<Membership>("organizer_membership").find({ entityId }).toArray();
    return rows.map((row) => row.originalId);
  }

  async clearMembership(originalId: string): Promise<void> {
    await this.db.collection("organizer_membership").deleteOne({ originalId });
  }

  async appendEvidence(entry: EvidenceEntry): Promise<void> {
    await this.db.collection("organizer_evidence").insertOne(entry);
  }

  async listEvidence(recordId: string): Promise<EvidenceEntry[]> {
    return this.db.collection<EvidenceEntry>("organizer_evidence").find({ recordId }, { projection: { _id: 0 } }).toArray();
  }

  async enqueueBacklog(item: BacklogItem): Promise<void> {
    await this.ensure();
    await this.db.collection("organizer_backlog").updateOne({ id: item.id }, { $set: item }, { upsert: true });
  }

  async removeBacklog(id: string): Promise<void> {
    await this.db.collection("organizer_backlog").deleteOne({ id });
  }

  async getBacklog(id: string): Promise<BacklogItem | null> {
    return this.db.collection<BacklogItem>("organizer_backlog").findOne({ id }, { projection: { _id: 0 } });
  }

  async listBacklog(limit = 50): Promise<BacklogItem[]> {
    return this.db.collection<BacklogItem>("organizer_backlog").find({}, { projection: { _id: 0 } }).sort({ enqueuedAt: 1, id: 1 }).limit(limit).toArray();
  }

  async claimBacklog(limit: number, owner: string, ttlMs: number): Promise<BacklogItem[]> {
    const claimed: BacklogItem[] = [];
    for (const item of await this.listBacklog(limit * 2)) {
      if (claimed.length >= limit) break;
      if (await this.tryLock(`CLAIM#${item.id}`, owner, ttlMs)) claimed.push(item);
    }
    return claimed;
  }

  async backlogCount(): Promise<number> {
    return this.db.collection("organizer_backlog").countDocuments();
  }

  async putFailedId(id: string): Promise<void> {
    await this.ensure();
    await this.db.collection("organizer_failed").updateOne({ id }, { $set: { id } }, { upsert: true });
  }

  async removeFailedId(id: string): Promise<void> {
    await this.db.collection("organizer_failed").deleteOne({ id });
  }

  async listFailedIds(): Promise<string[]> {
    const rows = await this.db.collection<{ id: string }>("organizer_failed").find({}, { projection: { _id: 0, id: 1 } }).sort({ id: 1 }).toArray();
    return rows.map((row) => row.id);
  }

  async hasBacklog(): Promise<boolean> {
    const row = await this.db.collection("organizer_backlog").findOne({}, { projection: { _id: 1 } });
    return Boolean(row);
  }

  async getCache(key: string): Promise<unknown | null> {
    const row = await this.db.collection<{ key: string; value: unknown }>("organizer_cache").findOne({ key });
    return row?.value ?? null;
  }

  async putCache(key: string, value: unknown): Promise<void> {
    await this.db.collection("organizer_cache").updateOne({ key }, { $set: { key, value } }, { upsert: true });
  }

  async putRun(run: ReprocessRun): Promise<void> {
    await this.db.collection("organizer_runs").updateOne({ id: run.id }, { $set: run }, { upsert: true });
  }

  async getRun(id: string): Promise<ReprocessRun | null> {
    return this.db.collection<ReprocessRun>("organizer_runs").findOne({ id }, { projection: { _id: 0 } });
  }

  async putActiveChain(chain: import("./organizer-types.js").ActiveChain): Promise<void> {
    await this.ensure();
    await this.db.collection("organizer_chains").updateOne({ id: chain.id }, { $set: chain }, { upsert: true });
  }

  async getActiveChain(id: string): Promise<import("./organizer-types.js").ActiveChain | null> {
    return this.db.collection<import("./organizer-types.js").ActiveChain>("organizer_chains").findOne({ id }, { projection: { _id: 0 } });
  }

  async listActiveChains(): Promise<import("./organizer-types.js").ActiveChain[]> {
    return this.db.collection<import("./organizer-types.js").ActiveChain>("organizer_chains").find({}, { projection: { _id: 0 } }).toArray();
  }

  async removeActiveChain(id: string): Promise<void> {
    await this.db.collection("organizer_chains").deleteOne({ id });
  }

  async claimActiveChain(id: string, chainId: string, sequence: number, owner: string, leaseMs: number): Promise<boolean> {
    const now = Date.now();
    const result = await this.db.collection("organizer_chains").updateOne(
      {
        id,
        chainId,
        sequence,
        $or: [{ sliceOwner: { $exists: false } }, { sliceExpires: { $lt: now } }],
      },
      { $set: { sliceOwner: owner, sliceExpires: now + leaseMs } },
    );
    return result.modifiedCount === 1;
  }

  async handoffActiveChain(id: string, chainId: string, sequence: number, owner: string): Promise<boolean> {
    const result = await this.db.collection("organizer_chains").updateOne(
      { id, chainId, sequence, sliceOwner: owner },
      { $set: { sequence: sequence + 1, drainRestarts: 0, graceUntil: Date.now() + 120000 }, $unset: { sliceOwner: "", sliceExpires: "" } },
    );
    return result.modifiedCount === 1;
  }

  async releaseActiveChain(id: string, chainId: string, sequence: number, owner: string, error?: string): Promise<void> {
    await this.db.collection("organizer_chains").updateOne(
      { id, chainId, sequence, sliceOwner: owner },
      { $unset: { sliceOwner: "", sliceExpires: "" }, ...(error ? { $set: { lastError: error } } : {}) },
    );
  }

  async tryLock(key: string, owner: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    const result = await this.db.collection("organizer_locks").findOneAndUpdate(
      { key, $or: [{ expires: { $lt: now } }, { owner }] },
      { $set: { key, owner, expires: now + ttlMs } },
      { upsert: true, returnDocument: "after" },
    ).catch(() => null);
    return Boolean(result);
  }

  async unlock(key: string, owner: string): Promise<void> {
    await this.db.collection("organizer_locks").deleteOne({ key, owner });
  }

  async tryClaimDrainWake(ttlMs: number): Promise<boolean> {
    const now = Date.now();
    const updated = await this.db.collection("organizer_locks").findOneAndUpdate(
      { key: "DRAIN_WAKE", expires: { $lt: now } },
      { $set: { key: "DRAIN_WAKE", owner: "drain-wake", expires: now + ttlMs } },
      { returnDocument: "after" },
    );
    if (updated) return true;
    try {
      await this.db.collection("organizer_locks").insertOne({ key: "DRAIN_WAKE", owner: "drain-wake", expires: now + ttlMs });
      return true;
    } catch {
      return false;
    }
  }

  async releaseDrainWake(): Promise<void> {
    await this.db.collection("organizer_locks").deleteOne({ key: "DRAIN_WAKE" });
  }

  async getSkillOverride(skillId: string): Promise<string | null> {
    const row = await this.db.collection<{ skillId: string; markdown: string }>("organizer_skills").findOne({ skillId });
    return row?.markdown ?? null;
  }

  async putSkillOverride(skillId: string, markdown: string): Promise<void> {
    await this.db.collection("organizer_skills").updateOne({ skillId }, { $set: { skillId, markdown } }, { upsert: true });
  }

  async consumeShare(day: string, share: string, limit: number): Promise<boolean> {
    const result = await this.db.collection<{ day: string; share: string; count: number }>("organizer_shares").findOneAndUpdate(
      { day, share, count: { $lt: limit } },
      { $inc: { count: 1 }, $setOnInsert: { day, share } },
      { upsert: true, returnDocument: "after" },
    ).catch(() => null);
    if (!result) {
      const existing = await this.db.collection<{ count: number }>("organizer_shares").findOne({ day, share });
      if (!existing) {
        await this.db.collection("organizer_shares").insertOne({ day, share, count: 1 });
        return limit >= 1;
      }
      return false;
    }
    return true;
  }

  async putUnmergePair(leftId: string, rightId: string): Promise<void> {
    const pair = [leftId, rightId].sort().join(":");
    await this.db.collection("organizer_unmerge").updateOne({ pair }, { $set: { pair } }, { upsert: true });
  }

  async hasUnmergePair(leftId: string, rightId: string): Promise<boolean> {
    const pair = [leftId, rightId].sort().join(":");
    return Boolean(await this.db.collection("organizer_unmerge").findOne({ pair }));
  }

  async close(): Promise<void> {}
}
