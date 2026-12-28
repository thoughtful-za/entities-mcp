import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AppError } from "../errors.js";
import { encodeCursor, parseIdCursor, parseSearchCursor, tokenizeQuery } from "../normalize.js";
import { recordTime } from "../time.js";
import { normalizeKeyRecord, type EntityRecord, type KeyRecord, type SearchQuery, type TypeRequest, type TypeRequestFilter } from "../types.js";
import { canClaimTypeRequest, matchesTypeRequestFilter, normalizeTypeRequest, sortTypeRequests } from "./type-request-store.js";

import { CompositeStore } from "./facade.js";
import { SqliteOrganizerStorage } from "./organizer-sqlite.js";
import type { IdLocation, RecordStorage, Registry, SearchHitResult, SearchIndex, TypeStorageInfo } from "./interfaces.js";
import { COUNT_SHARDS, countShard, sqliteFtsTable, sqliteRecordTable } from "./names.js";
import type { Store } from "./types.js";

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function openDb(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

class SqliteRegistry implements Registry {
  constructor(private db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS types (
        name TEXT PRIMARY KEY,
        storage_id TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        aliases TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS aliases (
        alias TEXT PRIMARY KEY,
        type_name TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ids (
        id TEXT PRIMARY KEY,
        type_name TEXT NOT NULL,
        storage_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS counts (
        storage_id TEXT NOT NULL,
        shard INTEGER NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (storage_id, shard)
      );
      CREATE TABLE IF NOT EXISTS keys (
        name TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        no_rate_limit INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS rate_limits (
        client TEXT NOT NULL,
        window_id TEXT NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (client, window_id)
      );
      CREATE TABLE IF NOT EXISTS organizer_budget (
        day TEXT PRIMARY KEY,
        count INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS type_requests (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        state TEXT NOT NULL,
        name TEXT NOT NULL,
        from_name TEXT,
        description TEXT NOT NULL DEFAULT '',
        aliases TEXT NOT NULL DEFAULT '[]',
        reason TEXT,
        requested_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        review_ends_at TEXT NOT NULL,
        finalized_at TEXT,
        reject_code TEXT,
        reject_reason TEXT,
        suggested_type TEXT,
        review_attempts INTEGER NOT NULL DEFAULT 0,
        record_count INTEGER,
        finalize_owner TEXT,
        finalize_expires INTEGER
      );
      CREATE TABLE IF NOT EXISTS type_review_budget (
        day TEXT PRIMARY KEY,
        count INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS keys_hash ON keys (hash);
      CREATE INDEX IF NOT EXISTS type_requests_state ON type_requests (state, name);
    `);
    const keyColumns = this.db.prepare("PRAGMA table_info(keys)").all() as Array<{ name: string }>;
    if (!keyColumns.some((column) => column.name === "no_rate_limit")) {
      this.db.exec("ALTER TABLE keys ADD COLUMN no_rate_limit INTEGER NOT NULL DEFAULT 0");
    }
  }

  private readKey(row: Record<string, unknown>): KeyRecord {
    return normalizeKeyRecord({
      name: String(row.name),
      hash: String(row.hash),
      createdAt: String(row.created_at),
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
      noRateLimit: Number(row.no_rate_limit) === 1,
    });
  }

  private readType(row: Record<string, unknown> | undefined): TypeStorageInfo | null {
    if (!row) return null;
    return {
      name: String(row.name),
      storageId: String(row.storage_id),
      description: String(row.description ?? ""),
      aliases: parseJson<string[]>(String(row.aliases ?? "[]")),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  async listTypes(): Promise<TypeStorageInfo[]> {
    return (this.db.prepare("SELECT * FROM types ORDER BY name").all() as Record<string, unknown>[]).map((row) => this.readType(row)!);
  }

  async getType(name: string): Promise<TypeStorageInfo | null> {
    return this.readType(this.db.prepare("SELECT * FROM types WHERE name = ?").get(name) as Record<string, unknown> | undefined);
  }

  async resolveType(nameOrAlias: string): Promise<TypeStorageInfo | null> {
    const direct = await this.getType(nameOrAlias);
    if (direct) return direct;
    const alias = this.db.prepare("SELECT type_name FROM aliases WHERE alias = ?").get(nameOrAlias) as { type_name: string } | undefined;
    return alias ? this.getType(alias.type_name) : null;
  }

  async createType(input: { name: string; storageId: string; description?: string; aliases?: string[] }): Promise<TypeStorageInfo> {
    if (await this.resolveType(input.name)) throw new AppError("type_exists", `Type or alias "${input.name}" already exists`);
    const aliases: string[] = [];
    for (const alias of input.aliases ?? []) {
      if (alias === input.name) continue;
      if ((await this.resolveType(alias)) || aliases.includes(alias)) {
        throw new AppError("alias_exists", `Alias "${alias}" already exists`);
      }
      aliases.push(alias);
    }
    const now = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare("INSERT INTO types (name, storage_id, description, aliases, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(input.name, input.storageId, input.description ?? "", JSON.stringify(aliases), now, now);
      const insertAlias = this.db.prepare("INSERT INTO aliases (alias, type_name) VALUES (?, ?)");
      for (const alias of aliases) insertAlias.run(alias, input.name);
      const insertCount = this.db.prepare("INSERT INTO counts (storage_id, shard, count) VALUES (?, ?, 0)");
      for (let shard = 0; shard < COUNT_SHARDS; shard += 1) insertCount.run(input.storageId, shard);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return (await this.getType(input.name))!;
  }

  async addAlias(typeName: string, alias: string): Promise<TypeStorageInfo> {
    const type = await this.getType(typeName);
    if (!type) throw new AppError("type_not_found", `Type "${typeName}" was not found`);
    if (alias === typeName || type.aliases.includes(alias)) return type;
    const mapped = await this.resolveType(alias);
    if (mapped && mapped.name !== typeName) throw new AppError("alias_exists", `Alias "${alias}" already exists`);
    const aliases = [...type.aliases, alias].sort();
    this.db.prepare("UPDATE types SET aliases = ?, updated_at = ? WHERE name = ?").run(JSON.stringify(aliases), new Date().toISOString(), typeName);
    this.db.prepare("INSERT OR IGNORE INTO aliases (alias, type_name) VALUES (?, ?)").run(alias, typeName);
    return (await this.getType(typeName))!;
  }

  async renameType(from: string, to: string): Promise<TypeStorageInfo> {
    const source = await this.getType(from);
    if (!source) throw new AppError("type_not_found", `Type "${from}" was not found`);
    if ((await this.resolveType(to)) && to !== from) throw new AppError("type_exists", `Cannot rename to "${to}"`);
    const aliases = [...source.aliases, from].sort();
    const now = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM types WHERE name = ?").run(from);
      this.db
        .prepare("INSERT INTO types (name, storage_id, description, aliases, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(to, source.storageId, source.description, JSON.stringify(aliases), source.createdAt, now);
      this.db.prepare("UPDATE aliases SET type_name = ? WHERE type_name = ?").run(to, from);
      this.db.prepare("INSERT OR REPLACE INTO aliases (alias, type_name) VALUES (?, ?)").run(from, to);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return (await this.getType(to))!;
  }

  async deleteType(name: string): Promise<void> {
    const type = await this.getType(name);
    if (!type) return;
    this.db.prepare("DELETE FROM aliases WHERE type_name = ?").run(name);
    this.db.prepare("DELETE FROM types WHERE name = ?").run(name);
    this.db.prepare("DELETE FROM counts WHERE storage_id = ?").run(type.storageId);
  }

  async lookupId(id: string): Promise<IdLocation | null> {
    const row = this.db.prepare("SELECT * FROM ids WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return { id: String(row.id), storageId: String(row.storage_id), typeName: row.type_name ? String(row.type_name) : undefined };
  }

  async putIds(locations: IdLocation[]): Promise<void> {
    const stmt = this.db.prepare("INSERT OR REPLACE INTO ids (id, type_name, storage_id) VALUES (?, ?, ?)");
    for (const location of locations) stmt.run(location.id, location.typeName ?? "", location.storageId);
  }

  async deleteId(id: string): Promise<void> {
    this.db.prepare("DELETE FROM ids WHERE id = ?").run(id);
  }

  async reassignIds(_fromType: string, _toType: string, _toStorageId: string): Promise<void> {}

  async adjustCount(storageId: string, delta: number): Promise<void> {
    if (delta >= 0) {
      const shard = countShard();
      this.db
        .prepare(
          `INSERT INTO counts (storage_id, shard, count) VALUES (?, ?, ?)
           ON CONFLICT(storage_id, shard) DO UPDATE SET count = count + excluded.count`,
        )
        .run(storageId, shard, delta);
      return;
    }
    let remaining = -delta;
    const rows = this.db.prepare("SELECT shard, count FROM counts WHERE storage_id = ? ORDER BY shard").all(storageId) as Array<{
      shard: number;
      count: number;
    }>;
    const update = this.db.prepare("UPDATE counts SET count = ? WHERE storage_id = ? AND shard = ?");
    for (const row of rows) {
      if (remaining <= 0) break;
      const take = Math.min(Number(row.count), remaining);
      update.run(Number(row.count) - take, storageId, row.shard);
      remaining -= take;
    }
  }

  async getCount(storageId: string): Promise<number> {
    const row = this.db.prepare("SELECT COALESCE(SUM(count), 0) AS count FROM counts WHERE storage_id = ?").get(storageId) as { count: number };
    return Number(row.count);
  }

  async findKeyByHash(hash: string): Promise<KeyRecord | null> {
    const row = this.db.prepare("SELECT * FROM keys WHERE hash = ?").get(hash) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.readKey(row);
  }

  async hasActiveKeys(): Promise<boolean> {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM keys WHERE revoked_at IS NULL").get() as { count: number };
    return Number(row.count) > 0;
  }

  async consumeOrganizerBudget(day: string, limit: number): Promise<boolean> {
    this.db.prepare("INSERT OR IGNORE INTO organizer_budget (day, count) VALUES (?, 0)").run(day);
    const result = this.db.prepare("UPDATE organizer_budget SET count = count + 1 WHERE day = ? AND count < ?").run(day, limit);
    return Number(result.changes) > 0;
  }

  async hasOrganizerBudget(day: string, limit: number): Promise<boolean> {
    const row = this.db.prepare("SELECT count FROM organizer_budget WHERE day = ?").get(day) as { count: number } | undefined;
    return Number(row?.count ?? 0) < limit;
  }

  async listKeys(): Promise<KeyRecord[]> {
    return (this.db.prepare("SELECT * FROM keys ORDER BY name").all() as Record<string, unknown>[]).map((row) => this.readKey(row));
  }

  async putKey(record: KeyRecord): Promise<void> {
    const stored = normalizeKeyRecord(record);
    this.db
      .prepare(
        `INSERT INTO keys (name, hash, created_at, revoked_at, no_rate_limit) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET hash = excluded.hash, created_at = excluded.created_at, revoked_at = excluded.revoked_at, no_rate_limit = excluded.no_rate_limit`,
      )
      .run(stored.name, stored.hash, stored.createdAt, stored.revokedAt, stored.noRateLimit ? 1 : 0);
  }

  async revokeKey(name: string): Promise<boolean> {
    const result = this.db.prepare("UPDATE keys SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL").run(new Date().toISOString(), name);
    return Number(result.changes) > 0;
  }

  async setKeyNoRateLimit(name: string, noRateLimit: boolean): Promise<boolean> {
    const existing = this.db.prepare("SELECT name FROM keys WHERE name = ? AND revoked_at IS NULL").get(name);
    if (!existing) return false;
    this.db.prepare("UPDATE keys SET no_rate_limit = ? WHERE name = ? AND revoked_at IS NULL").run(noRateLimit ? 1 : 0, name);
    return true;
  }

  async consumeRateLimit(client: string, windowId: string, limit: number): Promise<boolean> {
    this.db
      .prepare(
        `INSERT INTO rate_limits (client, window_id, count) VALUES (?, ?, 1)
         ON CONFLICT(client, window_id) DO UPDATE SET count = count + 1`,
      )
      .run(client, windowId);
    const row = this.db.prepare("SELECT count FROM rate_limits WHERE client = ? AND window_id = ?").get(client, windowId) as { count: number };
    return Number(row.count) <= limit;
  }

  private readTypeRequest(row: Record<string, unknown> | undefined): TypeRequest | null {
    if (!row) return null;
    return normalizeTypeRequest({
      id: String(row.id),
      kind: String(row.kind) as TypeRequest["kind"],
      state: String(row.state) as TypeRequest["state"],
      name: String(row.name),
      fromName: row.from_name ? String(row.from_name) : null,
      description: String(row.description ?? ""),
      aliases: parseJson<string[]>(String(row.aliases ?? "[]")),
      reason: row.reason ? String(row.reason) : null,
      requestedBy: String(row.requested_by),
      createdAt: String(row.created_at),
      reviewEndsAt: String(row.review_ends_at),
      finalizedAt: row.finalized_at ? String(row.finalized_at) : null,
      rejectCode: row.reject_code ? String(row.reject_code) : null,
      rejectReason: row.reject_reason ? String(row.reject_reason) : null,
      suggestedType: row.suggested_type ? String(row.suggested_type) : null,
      reviewAttempts: Number(row.review_attempts ?? 0),
      recordCount: row.record_count === null || row.record_count === undefined ? null : Number(row.record_count),
      finalizeOwner: row.finalize_owner ? String(row.finalize_owner) : null,
      finalizeExpires: row.finalize_expires === null || row.finalize_expires === undefined ? null : Number(row.finalize_expires),
    });
  }

  async putTypeRequest(request: TypeRequest): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO type_requests (
          id, kind, state, name, from_name, description, aliases, reason, requested_by, created_at, review_ends_at,
          finalized_at, reject_code, reject_reason, suggested_type, review_attempts, record_count, finalize_owner, finalize_expires
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          kind = excluded.kind, state = excluded.state, name = excluded.name, from_name = excluded.from_name,
          description = excluded.description, aliases = excluded.aliases, reason = excluded.reason,
          requested_by = excluded.requested_by, created_at = excluded.created_at, review_ends_at = excluded.review_ends_at,
          finalized_at = excluded.finalized_at, reject_code = excluded.reject_code, reject_reason = excluded.reject_reason,
          suggested_type = excluded.suggested_type, review_attempts = excluded.review_attempts, record_count = excluded.record_count,
          finalize_owner = excluded.finalize_owner, finalize_expires = excluded.finalize_expires`,
      )
      .run(
        request.id,
        request.kind,
        request.state,
        request.name,
        request.fromName,
        request.description,
        JSON.stringify(request.aliases),
        request.reason,
        request.requestedBy,
        request.createdAt,
        request.reviewEndsAt,
        request.finalizedAt,
        request.rejectCode,
        request.rejectReason,
        request.suggestedType,
        request.reviewAttempts,
        request.recordCount,
        request.finalizeOwner,
        request.finalizeExpires,
      );
  }

  async getTypeRequest(id: string, _consistent?: boolean): Promise<TypeRequest | null> {
    return this.readTypeRequest(this.db.prepare("SELECT * FROM type_requests WHERE id = ?").get(id) as Record<string, unknown> | undefined);
  }

  async listTypeRequests(filter?: TypeRequestFilter): Promise<TypeRequest[]> {
    const rows = this.db.prepare("SELECT * FROM type_requests").all() as Record<string, unknown>[];
    return sortTypeRequests(rows.map((row) => this.readTypeRequest(row)!).filter((request) => matchesTypeRequestFilter(request, filter)));
  }

  async listPendingTypeRequests(): Promise<TypeRequest[]> {
    return this.listTypeRequests({ state: "pending" });
  }

  async findPendingTypeRequestByName(name: string): Promise<TypeRequest | null> {
    return this.readTypeRequest(
      this.db.prepare("SELECT * FROM type_requests WHERE state = 'pending' AND kind = 'create' AND name = ? ORDER BY created_at DESC").get(name) as
        | Record<string, unknown>
        | undefined,
    );
  }

  async findPendingRenameForType(fromName: string): Promise<TypeRequest | null> {
    return this.readTypeRequest(
      this.db.prepare("SELECT * FROM type_requests WHERE state = 'pending' AND kind = 'rename' AND from_name = ?").get(fromName) as
        | Record<string, unknown>
        | undefined,
    );
  }

  async countPendingTypeRequests(requestedBy: string): Promise<number> {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM type_requests WHERE state = 'pending' AND requested_by = ?").get(requestedBy) as {
      count: number;
    };
    return Number(row.count);
  }

  async findLatestRejectedTypeRequest(name: string, kind: TypeRequest["kind"]): Promise<TypeRequest | null> {
    return this.readTypeRequest(
      this.db
        .prepare("SELECT * FROM type_requests WHERE state = 'rejected' AND name = ? AND kind = ? ORDER BY finalized_at DESC, created_at DESC")
        .get(name, kind) as Record<string, unknown> | undefined,
    );
  }

  async claimTypeRequestFinalize(id: string, owner: string, leaseMs: number): Promise<boolean> {
    const current = await this.getTypeRequest(id);
    if (!current || !canClaimTypeRequest(current)) return false;
    const expires = Date.now() + leaseMs;
    const result = this.db
      .prepare(
        `UPDATE type_requests SET finalize_owner = ?, finalize_expires = ?
         WHERE id = ? AND state = 'pending' AND (finalize_owner IS NULL OR finalize_expires IS NULL OR finalize_expires <= ?)`,
      )
      .run(owner, expires, id, Date.now());
    return Number(result.changes) > 0;
  }

  async completeTypeRequest(request: TypeRequest, owner: string): Promise<boolean> {
    const result = this.db
      .prepare(
        `UPDATE type_requests SET
          kind = ?, state = ?, name = ?, from_name = ?, description = ?, aliases = ?, reason = ?,
          requested_by = ?, created_at = ?, review_ends_at = ?, finalized_at = ?, reject_code = ?,
          reject_reason = ?, suggested_type = ?, review_attempts = ?, record_count = ?,
          finalize_owner = NULL, finalize_expires = NULL
         WHERE id = ? AND state = 'pending' AND finalize_owner = ?`,
      )
      .run(
        request.kind,
        request.state,
        request.name,
        request.fromName,
        request.description,
        JSON.stringify(request.aliases),
        request.reason,
        request.requestedBy,
        request.createdAt,
        request.reviewEndsAt,
        request.finalizedAt,
        request.rejectCode,
        request.rejectReason,
        request.suggestedType,
        request.reviewAttempts,
        request.recordCount,
        request.id,
        owner,
      );
    return Number(result.changes) > 0;
  }

  async consumeTypeReviewBudget(day: string, limit: number): Promise<boolean> {
    this.db.prepare("INSERT OR IGNORE INTO type_review_budget (day, count) VALUES (?, 0)").run(day);
    const result = this.db.prepare("UPDATE type_review_budget SET count = count + 1 WHERE day = ? AND count < ?").run(day, limit);
    return Number(result.changes) > 0;
  }

  async hasTypeReviewBudget(day: string, limit: number): Promise<boolean> {
    const row = this.db.prepare("SELECT count FROM type_review_budget WHERE day = ?").get(day) as { count: number } | undefined;
    return Number(row?.count ?? 0) < limit;
  }

  async close(): Promise<void> {}
}

function readEntity(row: Record<string, unknown> | undefined): EntityRecord | null {
  if (!row) return null;
  const kind = String(row.content_kind) === "json" ? "json" : "text";
  const raw = String(row.content);
  return {
    id: String(row.id),
    type: String(row.type),
    content: kind === "json" ? parseJson(raw) : raw,
    contentKind: kind,
    searchText: String(row.search_text),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    fedAt: String(row.fed_at ?? row.created_at),
    observedAt: row.observed_at ? String(row.observed_at) : null,
    createdBy: String(row.created_by),
    updatedBy: String(row.updated_by),
    organizationStatus: row.organization_status ? (String(row.organization_status) as EntityRecord["organizationStatus"]) : undefined,
    organized: row.organized_json ? parseJson(String(row.organized_json)) : null,
    sourceHash: row.source_hash ? String(row.source_hash) : undefined,
    mergedInto: row.merged_into ? String(row.merged_into) : null,
    mergedFrom: row.merged_from ? parseJson<string[]>(String(row.merged_from)) : [],
  };
}

class SqliteRecords implements RecordStorage {
  constructor(private db: DatabaseSync) {}

  async ensureUnit(storageId: string): Promise<void> {
    const table = sqliteRecordTable(storageId);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ${table} (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        content_kind TEXT NOT NULL,
        search_text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        organization_status TEXT,
        organized_json TEXT,
        source_hash TEXT,
        merged_into TEXT,
        merged_from TEXT,
        fed_at TEXT,
        observed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS ${table}_list_id ON ${table}(id);
      CREATE INDEX IF NOT EXISTS ${table}_list_time ON ${table}(COALESCE(observed_at, fed_at, created_at), id);
    `);
    for (const column of ["organization_status", "organized_json", "source_hash", "merged_into", "merged_from", "fed_at", "observed_at"]) {
      try {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      } catch {
        // Column already exists.
      }
    }
  }

  async dropUnit(storageId: string): Promise<void> {
    this.db.exec(`DROP TABLE IF EXISTS ${sqliteRecordTable(storageId)}`);
  }

  async putMany(storageId: string, records: EntityRecord[]): Promise<void> {
    await this.ensureUnit(storageId);
    const table = sqliteRecordTable(storageId);
    const stmt = this.db.prepare(`
      INSERT INTO ${table} (id, type, content, content_kind, search_text, created_at, updated_at, created_by, updated_by, organization_status, organized_json, source_hash, merged_into, merged_from, fed_at, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        type = excluded.type,
        content = excluded.content,
        content_kind = excluded.content_kind,
        search_text = excluded.search_text,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by,
        organization_status = excluded.organization_status,
        organized_json = excluded.organized_json,
        source_hash = excluded.source_hash,
        merged_into = excluded.merged_into,
        merged_from = excluded.merged_from,
        fed_at = excluded.fed_at,
        observed_at = excluded.observed_at
    `);
    this.db.exec("BEGIN");
    try {
      for (const record of records) {
        const content = record.contentKind === "json" ? JSON.stringify(record.content) : String(record.content);
        stmt.run(
          record.id,
          record.type,
          content,
          record.contentKind,
          record.searchText,
          record.createdAt,
          record.updatedAt,
          record.createdBy,
          record.updatedBy,
          record.organizationStatus ?? null,
          record.organized ? JSON.stringify(record.organized) : null,
          record.sourceHash ?? null,
          record.mergedInto ?? null,
          JSON.stringify(record.mergedFrom ?? []),
          record.fedAt ?? record.createdAt,
          record.observedAt ?? null,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async get(storageId: string, id: string): Promise<EntityRecord | null> {
    await this.ensureUnit(storageId);
    return readEntity(this.db.prepare(`SELECT * FROM ${sqliteRecordTable(storageId)} WHERE id = ?`).get(id) as Record<string, unknown> | undefined);
  }

  async delete(storageId: string, id: string): Promise<EntityRecord | null> {
    const existing = await this.get(storageId, id);
    if (!existing) return null;
    this.db.prepare(`DELETE FROM ${sqliteRecordTable(storageId)} WHERE id = ?`).run(id);
    return existing;
  }

  async listAll(
    storageId: string,
    cursor?: string,
    limit = 50,
    filter?: { from?: string; to?: string },
  ): Promise<{ items: EntityRecord[]; nextCursor?: string }> {
    await this.ensureUnit(storageId);
    const after = parseIdCursor(cursor) ?? "";
    const clauses = ["id > ?"];
    const params: Array<string | number> = [after];
    if (filter?.from) {
      clauses.push("COALESCE(observed_at, fed_at, created_at) >= ?");
      params.push(filter.from);
    }
    if (filter?.to) {
      clauses.push("COALESCE(observed_at, fed_at, created_at) <= ?");
      params.push(filter.to);
    }
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM ${sqliteRecordTable(storageId)} WHERE ${clauses.join(" AND ")} ORDER BY id ASC LIMIT ?`)
      .all(...params) as Record<string, unknown>[];
    const items = rows.map((row) => readEntity(row)!);
    return { items, nextCursor: items.length === limit ? encodeCursor({ id: items[items.length - 1]?.id }) : undefined };
  }

  async close(): Promise<void> {}
}

class SqliteSearch implements SearchIndex {
  constructor(private db: DatabaseSync) {}

  async ensureIndex(storageId: string): Promise<void> {
    const table = sqliteFtsTable(storageId);
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(id UNINDEXED, search_text, updated_at UNINDEXED, record_time UNINDEXED)`);
  }

  async dropIndex(storageId: string): Promise<void> {
    this.db.exec(`DROP TABLE IF EXISTS ${sqliteFtsTable(storageId)}`);
  }

  async indexMany(storageId: string, records: EntityRecord[]): Promise<void> {
    await this.ensureIndex(storageId);
    const table = sqliteFtsTable(storageId);
    const del = this.db.prepare(`DELETE FROM ${table} WHERE id = ?`);
    const insert = this.db.prepare(`INSERT INTO ${table} (id, search_text, updated_at, record_time) VALUES (?, ?, ?, ?)`);
    for (const record of records) {
      del.run(record.id);
      insert.run(record.id, record.searchText, record.updatedAt, recordTime(record));
    }
  }

  async deleteDoc(storageId: string, id: string): Promise<void> {
    await this.ensureIndex(storageId);
    this.db.prepare(`DELETE FROM ${sqliteFtsTable(storageId)} WHERE id = ?`).run(id);
  }

  async search(storageIds: string[], query: SearchQuery): Promise<SearchHitResult> {
    const tokens = tokenizeQuery(query.text);
    const match = tokens.length > 0 ? tokens.map((token) => `"${token.replaceAll('"', "")}"`).join(" ") : "";
    const cursor = parseSearchCursor(query.cursor);
    const hits = (
      await Promise.all(
        storageIds.map(async (storageId) => {
          await this.ensureIndex(storageId);
          const table = sqliteFtsTable(storageId);
          const clauses = [];
          const params: string[] = [];
          if (match) {
            clauses.push(`${table} MATCH ?`);
            params.push(match);
          }
          if (query.from) {
            clauses.push("record_time >= ?");
            params.push(query.from);
          }
          if (query.to) {
            clauses.push("record_time <= ?");
            params.push(query.to);
          }
          const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
          const rows = this.db.prepare(`SELECT id, updated_at FROM ${table}${where}`).all(...params) as Array<{ id: string; updated_at: string }>;
          return rows.map((row) => ({ id: row.id, storageId, updatedAt: row.updated_at }));
        }),
      )
    )
      .flat()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      .filter((hit) => {
        if (!cursor) return true;
        return hit.updatedAt < cursor.updatedAt || (hit.updatedAt === cursor.updatedAt && hit.id > cursor.id);
      });
    const page = hits.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      hits: page,
      nextCursor: hits.length > page.length && last ? encodeCursor({ updatedAt: last.updatedAt, id: last.id }) : undefined,
    };
  }

  async clearIndex(storageId: string): Promise<void> {
    await this.ensureIndex(storageId);
    this.db.exec(`DELETE FROM ${sqliteFtsTable(storageId)}`);
  }

  async close(): Promise<void> {}
}

export class SqliteStore extends CompositeStore implements Store {
  private db: DatabaseSync;
  organizerStore: SqliteOrganizerStorage;

  constructor(path: string) {
    const db = openDb(path);
    super(new SqliteRegistry(db), new SqliteRecords(db), new SqliteSearch(db));
    this.db = db;
    this.organizerStore = new SqliteOrganizerStorage(db);
  }

  override async close(): Promise<void> {
    await super.close();
    this.db.close();
  }
}
