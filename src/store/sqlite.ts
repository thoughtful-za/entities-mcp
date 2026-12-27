import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AppError } from "../errors.js";
import { decodeCursor, encodeCursor, matchesQuery } from "../normalize.js";
import type {
  EntityRecord,
  KeyRecord,
  SearchQuery,
  SearchResult,
  StoreBatchInput,
  TypeRecord,
} from "../types.js";
import type { Store } from "./types.js";

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

export class SqliteStore implements Store {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS types (
        name TEXT PRIMARY KEY,
        description TEXT NOT NULL DEFAULT '',
        aliases TEXT NOT NULL DEFAULT '[]',
        count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS aliases (
        alias TEXT PRIMARY KEY,
        type_name TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS entities (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        content_kind TEXT NOT NULL,
        search_text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        updated_by TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS entities_type_idx ON entities(type);
      CREATE TABLE IF NOT EXISTS keys (
        name TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS rate_limits (
        client TEXT NOT NULL,
        window_id TEXT NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (client, window_id)
      );
    `);
  }

  private readType(row: Record<string, unknown> | undefined): TypeRecord | null {
    if (!row) return null;
    return {
      name: String(row.name),
      description: String(row.description ?? ""),
      aliases: parseJson<string[]>(String(row.aliases ?? "[]")),
      count: Number(row.count ?? 0),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private readEntity(row: Record<string, unknown> | undefined): EntityRecord | null {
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
      createdBy: String(row.created_by),
      updatedBy: String(row.updated_by),
    };
  }

  async listTypes(): Promise<TypeRecord[]> {
    const rows = this.db.prepare("SELECT * FROM types ORDER BY name").all() as Record<string, unknown>[];
    return rows.map((row) => this.readType(row)!);
  }

  async getType(name: string): Promise<TypeRecord | null> {
    const row = this.db.prepare("SELECT * FROM types WHERE name = ?").get(name) as Record<string, unknown> | undefined;
    return this.readType(row);
  }

  async resolveType(nameOrAlias: string): Promise<TypeRecord | null> {
    const direct = await this.getType(nameOrAlias);
    if (direct) return direct;
    const alias = this.db.prepare("SELECT type_name FROM aliases WHERE alias = ?").get(nameOrAlias) as
      | { type_name: string }
      | undefined;
    if (!alias) return null;
    return this.getType(alias.type_name);
  }

  async createType(input: { name: string; description?: string; aliases?: string[] }): Promise<TypeRecord> {
    const existing = await this.resolveType(input.name);
    if (existing) throw new AppError("type_exists", `Type or alias "${input.name}" already exists`);
    const now = new Date().toISOString();
    const aliases: string[] = [];
    for (const alias of input.aliases ?? []) {
      if (alias === input.name) continue;
      if (await this.resolveType(alias) || aliases.includes(alias)) {
        throw new AppError("alias_exists", `Alias "${alias}" already exists`);
      }
      aliases.push(alias);
    }
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          "INSERT INTO types (name, description, aliases, count, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)",
        )
        .run(input.name, input.description ?? "", JSON.stringify(aliases), now, now);
      const insertAlias = this.db.prepare("INSERT INTO aliases (alias, type_name) VALUES (?, ?)");
      for (const alias of aliases) insertAlias.run(alias, input.name);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return (await this.getType(input.name))!;
  }

  async addAlias(typeName: string, alias: string): Promise<TypeRecord> {
    const type = await this.getType(typeName);
    if (!type) throw new AppError("type_not_found", `Type "${typeName}" was not found`);
    if (alias === typeName) return type;
    const mapped = await this.resolveType(alias);
    if (mapped && mapped.name !== typeName) {
      throw new AppError("alias_exists", `Alias "${alias}" already exists`);
    }
    if (!type.aliases.includes(alias)) {
      const aliases = [...type.aliases, alias].sort();
      const now = new Date().toISOString();
      this.db.exec("BEGIN");
      try {
        this.db.prepare("UPDATE types SET aliases = ?, updated_at = ? WHERE name = ?").run(JSON.stringify(aliases), now, typeName);
        this.db.prepare("INSERT OR IGNORE INTO aliases (alias, type_name) VALUES (?, ?)").run(alias, typeName);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    return (await this.getType(typeName))!;
  }

  async renameOrMergeType(from: string, to: string): Promise<TypeRecord> {
    const source = await this.getType(from);
    if (!source) throw new AppError("type_not_found", `Type "${from}" was not found`);
    if (from === to) return source;
    const aliasHit = this.db.prepare("SELECT type_name FROM aliases WHERE alias = ?").get(to) as
      | { type_name: string }
      | undefined;
    if (aliasHit) throw new AppError("alias_exists", `Cannot rename to "${to}" because it is already an alias`);

    const now = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      let target = await this.getType(to);
      if (!target) {
        this.db
          .prepare(
            "INSERT INTO types (name, description, aliases, count, created_at, updated_at) VALUES (?, ?, '[]', 0, ?, ?)",
          )
          .run(to, source.description, now, now);
        target = (await this.getType(to))!;
      }
      this.db.prepare("UPDATE entities SET type = ?, updated_at = ? WHERE type = ?").run(to, now, from);
      const aliases = new Set([...source.aliases, from, ...target.aliases]);
      aliases.delete(to);
      const aliasList = [...aliases].sort();
      this.db.prepare("DELETE FROM aliases WHERE type_name = ?").run(from);
      this.db.prepare("DELETE FROM types WHERE name = ?").run(from);
      const countRow = this.db.prepare("SELECT COUNT(*) AS count FROM entities WHERE type = ?").get(to) as { count: number };
      this.db
        .prepare("UPDATE types SET aliases = ?, count = ?, description = ?, updated_at = ? WHERE name = ?")
        .run(JSON.stringify(aliasList), Number(countRow.count), target.description || source.description, now, to);
      const insertAlias = this.db.prepare("INSERT OR REPLACE INTO aliases (alias, type_name) VALUES (?, ?)");
      for (const alias of aliasList) insertAlias.run(alias, to);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return (await this.getType(to))!;
  }

  async storeBatch(input: StoreBatchInput): Promise<void> {
    this.db.exec("BEGIN");
    try {
      if (input.createType) {
        const existing = await this.resolveType(input.createType.name);
        if (existing) throw new AppError("type_exists", `Type or alias "${input.createType.name}" already exists`);
        const now = new Date().toISOString();
        this.db
          .prepare(
            "INSERT INTO types (name, description, aliases, count, created_at, updated_at) VALUES (?, ?, '[]', 0, ?, ?)",
          )
          .run(input.createType.name, input.createType.description, now, now);
      }
      const type = await this.resolveType(input.typeName);
      if (!type) throw new AppError("type_not_found", `Type "${input.typeName}" was not found`);
      if (input.addAlias && input.addAlias !== type.name && !type.aliases.includes(input.addAlias)) {
        const mapped = await this.resolveType(input.addAlias);
        if (mapped && mapped.name !== type.name) {
          throw new AppError("alias_exists", `Alias "${input.addAlias}" already exists`);
        }
        const aliases = [...type.aliases, input.addAlias].sort();
        this.db.prepare("UPDATE types SET aliases = ? WHERE name = ?").run(JSON.stringify(aliases), type.name);
        this.db.prepare("INSERT OR IGNORE INTO aliases (alias, type_name) VALUES (?, ?)").run(input.addAlias, type.name);
      }
      const insert = this.db.prepare(`
        INSERT INTO entities (id, type, content, content_kind, search_text, created_at, updated_at, created_by, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const record of input.records) {
        const content = record.contentKind === "json" ? JSON.stringify(record.content) : String(record.content);
        insert.run(
          record.id,
          type.name,
          content,
          record.contentKind,
          record.searchText,
          record.createdAt,
          record.updatedAt,
          record.createdBy,
          record.updatedBy,
        );
      }
      this.db
        .prepare("UPDATE types SET count = count + ?, updated_at = ? WHERE name = ?")
        .run(input.records.length, new Date().toISOString(), type.name);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async getEntity(id: string): Promise<EntityRecord | null> {
    const row = this.db.prepare("SELECT * FROM entities WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return this.readEntity(row);
  }

  async updateEntity(record: EntityRecord, previousType: string): Promise<void> {
    const content = record.contentKind === "json" ? JSON.stringify(record.content) : String(record.content);
    this.db.exec("BEGIN");
    try {
      const result = this.db
        .prepare(
          `UPDATE entities SET type = ?, content = ?, content_kind = ?, search_text = ?, updated_at = ?, updated_by = ? WHERE id = ?`,
        )
        .run(record.type, content, record.contentKind, record.searchText, record.updatedAt, record.updatedBy, record.id);
      if (Number(result.changes) === 0) {
        throw new AppError("not_found", `Record "${record.id}" was not found`, 404);
      }
      if (previousType !== record.type) {
        this.db.prepare("UPDATE types SET count = CASE WHEN count > 0 THEN count - 1 ELSE 0 END WHERE name = ?").run(previousType);
        this.db.prepare("UPDATE types SET count = count + 1 WHERE name = ?").run(record.type);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async deleteEntity(id: string): Promise<EntityRecord | null> {
    const entity = await this.getEntity(id);
    if (!entity) return null;
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM entities WHERE id = ?").run(id);
      this.db
        .prepare("UPDATE types SET count = CASE WHEN count > 0 THEN count - 1 ELSE 0 END WHERE name = ?")
        .run(entity.type);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return entity;
  }

  async search(query: SearchQuery): Promise<SearchResult> {
    const offset = decodeCursor<{ offset: number }>(query.cursor)?.offset ?? 0;
    const rows = (
      query.type
        ? this.db.prepare("SELECT * FROM entities WHERE type = ? ORDER BY updated_at DESC, id ASC").all(query.type)
        : this.db.prepare("SELECT * FROM entities ORDER BY updated_at DESC, id ASC").all()
    ) as Record<string, unknown>[];
    const matched = rows.map((row) => this.readEntity(row)!).filter((entity) => matchesQuery(entity.searchText, query.text));
    const page = matched.slice(offset, offset + query.limit);
    const nextOffset = offset + page.length;
    return {
      items: page,
      nextCursor: nextOffset < matched.length ? encodeCursor({ offset: nextOffset }) : undefined,
    };
  }

  async listKeys(): Promise<KeyRecord[]> {
    const rows = this.db.prepare("SELECT * FROM keys ORDER BY name").all() as Record<string, unknown>[];
    return rows.map((row) => ({
      name: String(row.name),
      hash: String(row.hash),
      createdAt: String(row.created_at),
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    }));
  }

  async putKey(record: KeyRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO keys (name, hash, created_at, revoked_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET hash = excluded.hash, created_at = excluded.created_at, revoked_at = excluded.revoked_at`,
      )
      .run(record.name, record.hash, record.createdAt, record.revokedAt);
  }

  async revokeKey(name: string): Promise<boolean> {
    const result = this.db
      .prepare("UPDATE keys SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL")
      .run(new Date().toISOString(), name);
    return Number(result.changes) > 0;
  }

  async consumeRateLimit(client: string, windowId: string, limit: number): Promise<boolean> {
    this.db
      .prepare(
        `INSERT INTO rate_limits (client, window_id, count) VALUES (?, ?, 1)
         ON CONFLICT(client, window_id) DO UPDATE SET count = count + 1`,
      )
      .run(client, windowId);
    const row = this.db.prepare("SELECT count FROM rate_limits WHERE client = ? AND window_id = ?").get(client, windowId) as {
      count: number;
    };
    return Number(row.count) <= limit;
  }

  async seedTypes(types: Array<{ name: string; description?: string; aliases?: string[] }>): Promise<void> {
    const existing = await this.listTypes();
    if (existing.length > 0) return;
    for (const type of types) {
      await this.createType(type);
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
