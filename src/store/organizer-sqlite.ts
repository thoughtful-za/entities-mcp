import type { DatabaseSync } from "node:sqlite";
import type {
  BacklogItem,
  EvidenceEntry,
  IdentifierHit,
  Membership,
  OrganizerStorage,
  OriginalVersion,
  ReprocessRun,
} from "./organizer-types.js";

export class SqliteOrganizerStorage implements OrganizerStorage {
  constructor(private db: DatabaseSync) {}

  async ensure(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS organizer_identifiers (
        kind TEXT NOT NULL,
        value TEXT NOT NULL,
        original_id TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        PRIMARY KEY (kind, value, original_id)
      );
      CREATE INDEX IF NOT EXISTS organizer_identifiers_orig ON organizer_identifiers (original_id);
      CREATE TABLE IF NOT EXISTS organizer_versions (
        id TEXT NOT NULL,
        version_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (id, version_at)
      );
      CREATE TABLE IF NOT EXISTS organizer_membership (
        original_id TEXT PRIMARY KEY,
        entity_id TEXT NOT NULL,
        skill_id TEXT,
        skill_version TEXT
      );
      CREATE INDEX IF NOT EXISTS organizer_membership_entity ON organizer_membership (entity_id);
      CREATE TABLE IF NOT EXISTS organizer_evidence (
        id TEXT PRIMARY KEY,
        record_id TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS organizer_backlog (
        id TEXT PRIMARY KEY,
        enqueued_at TEXT NOT NULL,
        reason TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS organizer_cache (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS organizer_runs (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS organizer_locks (
        key TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS organizer_skills (
        skill_id TEXT PRIMARY KEY,
        markdown TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS organizer_shares (
        day TEXT NOT NULL,
        share TEXT NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (day, share)
      );
      CREATE TABLE IF NOT EXISTS organizer_unmerge (
        pair TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS organizer_failed (
        id TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS organizer_chains (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
    `);
    try {
      this.db.exec("ALTER TABLE organizer_backlog ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    } catch {
      // Column already exists.
    }
  }

  async putIdentifiers(originalId: string, entityId: string, entries: Array<{ kind: string; value: string }>): Promise<void> {
    await this.ensure();
    this.db.prepare("DELETE FROM organizer_identifiers WHERE original_id = ?").run(originalId);
    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO organizer_identifiers (kind, value, original_id, entity_id) VALUES (?, ?, ?, ?)",
    );
    const seen = new Set<string>();
    for (const entry of entries) {
      const key = `${entry.kind}\0${entry.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      stmt.run(entry.kind, entry.value, originalId, entityId);
    }
  }

  async lookupIdentifier(kind: string, value: string, limit = 50): Promise<IdentifierHit[]> {
    await this.ensure();
    return (
      this.db
        .prepare("SELECT original_id, entity_id FROM organizer_identifiers WHERE kind = ? AND value = ? LIMIT ?")
        .all(kind, value, limit) as Array<{ original_id: string; entity_id: string }>
    ).map((row) => ({ originalId: row.original_id, entityId: row.entity_id }));
  }

  async identifierCount(kind: string, value: string): Promise<number> {
    await this.ensure();
    const row = this.db
      .prepare("SELECT COUNT(DISTINCT entity_id) AS count FROM organizer_identifiers WHERE kind = ? AND value = ?")
      .get(kind, value) as { count: number };
    return Number(row.count);
  }

  async putVersion(version: OriginalVersion): Promise<void> {
    await this.ensure();
    this.db
      .prepare("INSERT OR REPLACE INTO organizer_versions (id, version_at, payload) VALUES (?, ?, ?)")
      .run(version.id, version.versionAt, JSON.stringify(version));
  }

  async listVersions(originalId: string): Promise<OriginalVersion[]> {
    await this.ensure();
    return (this.db.prepare("SELECT payload FROM organizer_versions WHERE id = ? ORDER BY version_at ASC").all(originalId) as Array<{ payload: string }>).map(
      (row) => JSON.parse(row.payload) as OriginalVersion,
    );
  }

  async getMembership(originalId: string): Promise<Membership | null> {
    await this.ensure();
    const row = this.db.prepare("SELECT * FROM organizer_membership WHERE original_id = ?").get(originalId) as
      | { original_id: string; entity_id: string; skill_id?: string; skill_version?: string }
      | undefined;
    return row
      ? { originalId: row.original_id, entityId: row.entity_id, skillId: row.skill_id, skillVersion: row.skill_version }
      : null;
  }

  async setMembership(membership: Membership): Promise<void> {
    await this.ensure();
    this.db
      .prepare(
        "INSERT OR REPLACE INTO organizer_membership (original_id, entity_id, skill_id, skill_version) VALUES (?, ?, ?, ?)",
      )
      .run(membership.originalId, membership.entityId, membership.skillId ?? null, membership.skillVersion ?? null);
  }

  async listMembers(entityId: string): Promise<string[]> {
    await this.ensure();
    return (this.db.prepare("SELECT original_id FROM organizer_membership WHERE entity_id = ?").all(entityId) as Array<{ original_id: string }>).map(
      (row) => row.original_id,
    );
  }

  async clearMembership(originalId: string): Promise<void> {
    await this.ensure();
    this.db.prepare("DELETE FROM organizer_membership WHERE original_id = ?").run(originalId);
  }

  async appendEvidence(entry: EvidenceEntry): Promise<void> {
    await this.ensure();
    this.db.prepare("INSERT OR REPLACE INTO organizer_evidence (id, record_id, payload) VALUES (?, ?, ?)").run(entry.id, entry.recordId, JSON.stringify(entry));
  }

  async listEvidence(recordId: string): Promise<EvidenceEntry[]> {
    await this.ensure();
    return (this.db.prepare("SELECT payload FROM organizer_evidence WHERE record_id = ?").all(recordId) as Array<{ payload: string }>).map(
      (row) => JSON.parse(row.payload) as EvidenceEntry,
    );
  }

  async enqueueBacklog(item: BacklogItem): Promise<void> {
    await this.ensure();
    this.db
      .prepare(
        `INSERT INTO organizer_backlog (id, enqueued_at, reason, attempts) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET attempts = excluded.attempts, reason = excluded.reason`,
      )
      .run(item.id, item.enqueuedAt, item.reason, item.attempts ?? 0);
  }

  async removeBacklog(id: string): Promise<void> {
    await this.ensure();
    this.db.prepare("DELETE FROM organizer_backlog WHERE id = ?").run(id);
  }

  async getBacklog(id: string): Promise<BacklogItem | null> {
    await this.ensure();
    const row = this.db.prepare("SELECT id, enqueued_at, reason, attempts FROM organizer_backlog WHERE id = ?").get(id) as
      | { id: string; enqueued_at: string; reason: string; attempts: number }
      | undefined;
    return row ? { id: row.id, enqueuedAt: row.enqueued_at, reason: row.reason, attempts: Number(row.attempts ?? 0) } : null;
  }

  async listBacklog(limit = 50): Promise<BacklogItem[]> {
    await this.ensure();
    return (
      this.db.prepare("SELECT id, enqueued_at, reason, attempts FROM organizer_backlog ORDER BY enqueued_at ASC, id ASC LIMIT ?").all(limit) as Array<{
        id: string;
        enqueued_at: string;
        reason: string;
        attempts: number;
      }>
    ).map((row) => ({ id: row.id, enqueuedAt: row.enqueued_at, reason: row.reason, attempts: Number(row.attempts ?? 0) }));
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
    await this.ensure();
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM organizer_backlog").get() as { count: number };
    return Number(row.count);
  }

  async putFailedId(id: string): Promise<void> {
    await this.ensure();
    this.db.prepare("INSERT OR IGNORE INTO organizer_failed (id) VALUES (?)").run(id);
  }

  async removeFailedId(id: string): Promise<void> {
    await this.ensure();
    this.db.prepare("DELETE FROM organizer_failed WHERE id = ?").run(id);
  }

  async listFailedIds(): Promise<string[]> {
    await this.ensure();
    return (this.db.prepare("SELECT id FROM organizer_failed ORDER BY id ASC").all() as Array<{ id: string }>).map((row) => row.id);
  }

  async hasBacklog(): Promise<boolean> {
    await this.ensure();
    const row = this.db.prepare("SELECT 1 AS present FROM organizer_backlog LIMIT 1").get() as { present: number } | undefined;
    return Boolean(row);
  }

  async getCache(key: string): Promise<unknown | null> {
    await this.ensure();
    const row = this.db.prepare("SELECT value FROM organizer_cache WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : null;
  }

  async putCache(key: string, value: unknown): Promise<void> {
    await this.ensure();
    this.db.prepare("INSERT OR REPLACE INTO organizer_cache (key, value) VALUES (?, ?)").run(key, JSON.stringify(value));
  }

  async putRun(run: ReprocessRun): Promise<void> {
    await this.ensure();
    this.db.prepare("INSERT OR REPLACE INTO organizer_runs (id, payload) VALUES (?, ?)").run(run.id, JSON.stringify(run));
  }

  async getRun(id: string): Promise<ReprocessRun | null> {
    await this.ensure();
    const row = this.db.prepare("SELECT payload FROM organizer_runs WHERE id = ?").get(id) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as ReprocessRun) : null;
  }

  async putActiveChain(chain: import("./organizer-types.js").ActiveChain): Promise<void> {
    await this.ensure();
    this.db.prepare("INSERT OR REPLACE INTO organizer_chains (id, payload) VALUES (?, ?)").run(chain.id, JSON.stringify(chain));
  }

  async getActiveChain(id: string): Promise<import("./organizer-types.js").ActiveChain | null> {
    await this.ensure();
    const row = this.db.prepare("SELECT payload FROM organizer_chains WHERE id = ?").get(id) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as import("./organizer-types.js").ActiveChain) : null;
  }

  async listActiveChains(): Promise<import("./organizer-types.js").ActiveChain[]> {
    await this.ensure();
    return (this.db.prepare("SELECT payload FROM organizer_chains").all() as Array<{ payload: string }>).map(
      (row) => JSON.parse(row.payload) as import("./organizer-types.js").ActiveChain,
    );
  }

  async removeActiveChain(id: string): Promise<void> {
    await this.ensure();
    this.db.prepare("DELETE FROM organizer_chains WHERE id = ?").run(id);
  }

  async claimActiveChain(id: string, chainId: string, sequence: number, owner: string, leaseMs: number): Promise<boolean> {
    const chain = await this.getActiveChain(id);
    if (!chain || chain.chainId !== chainId || chain.sequence !== sequence) return false;
    if (chain.sliceOwner && (chain.sliceExpires ?? 0) > Date.now()) return false;
    await this.putActiveChain({ ...chain, sliceOwner: owner, sliceExpires: Date.now() + leaseMs });
    return true;
  }

  async handoffActiveChain(id: string, chainId: string, sequence: number, owner: string): Promise<boolean> {
    const chain = await this.getActiveChain(id);
    if (!chain || chain.chainId !== chainId || chain.sequence !== sequence || chain.sliceOwner !== owner) return false;
    await this.putActiveChain({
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
    const chain = await this.getActiveChain(id);
    if (!chain || chain.chainId !== chainId || chain.sequence !== sequence || chain.sliceOwner !== owner) return;
    await this.putActiveChain({ ...chain, sliceOwner: undefined, sliceExpires: undefined, lastError: error ?? chain.lastError });
  }

  async tryLock(key: string, owner: string, ttlMs: number): Promise<boolean> {
    await this.ensure();
    const now = Date.now();
    const current = this.db.prepare("SELECT owner, expires FROM organizer_locks WHERE key = ?").get(key) as { owner: string; expires: number } | undefined;
    if (current && current.expires > now && current.owner !== owner) return false;
    this.db.prepare("INSERT OR REPLACE INTO organizer_locks (key, owner, expires) VALUES (?, ?, ?)").run(key, owner, now + ttlMs);
    return true;
  }

  async unlock(key: string, owner: string): Promise<void> {
    await this.ensure();
    this.db.prepare("DELETE FROM organizer_locks WHERE key = ? AND owner = ?").run(key, owner);
  }

  async tryClaimDrainWake(ttlMs: number): Promise<boolean> {
    await this.ensure();
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT expires FROM organizer_locks WHERE key = ?").get("DRAIN_WAKE") as { expires: number } | undefined;
      if (current && current.expires > now) {
        this.db.exec("COMMIT");
        return false;
      }
      this.db.prepare("INSERT OR REPLACE INTO organizer_locks (key, owner, expires) VALUES (?, ?, ?)").run("DRAIN_WAKE", "drain-wake", now + ttlMs);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async releaseDrainWake(): Promise<void> {
    await this.ensure();
    this.db.prepare("DELETE FROM organizer_locks WHERE key = ?").run("DRAIN_WAKE");
  }

  async getSkillOverride(skillId: string): Promise<string | null> {
    await this.ensure();
    const row = this.db.prepare("SELECT markdown FROM organizer_skills WHERE skill_id = ?").get(skillId) as { markdown: string } | undefined;
    return row?.markdown ?? null;
  }

  async putSkillOverride(skillId: string, markdown: string): Promise<void> {
    await this.ensure();
    this.db.prepare("INSERT OR REPLACE INTO organizer_skills (skill_id, markdown) VALUES (?, ?)").run(skillId, markdown);
  }

  async consumeShare(day: string, share: string, limit: number): Promise<boolean> {
    await this.ensure();
    this.db.prepare("INSERT OR IGNORE INTO organizer_shares (day, share, count) VALUES (?, ?, 0)").run(day, share);
    const result = this.db.prepare("UPDATE organizer_shares SET count = count + 1 WHERE day = ? AND share = ? AND count < ?").run(day, share, limit);
    return Number(result.changes) > 0;
  }

  async putUnmergePair(leftId: string, rightId: string): Promise<void> {
    await this.ensure();
    this.db.prepare("INSERT OR IGNORE INTO organizer_unmerge (pair) VALUES (?)").run([leftId, rightId].sort().join(":"));
  }

  async hasUnmergePair(leftId: string, rightId: string): Promise<boolean> {
    await this.ensure();
    return Boolean(this.db.prepare("SELECT pair FROM organizer_unmerge WHERE pair = ?").get([leftId, rightId].sort().join(":")));
  }

  async close(): Promise<void> {}
}
