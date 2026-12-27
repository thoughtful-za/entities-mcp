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

interface MemoryState {
  types: Map<string, TypeRecord>;
  aliases: Map<string, string>;
  entities: Map<string, EntityRecord>;
  keys: Map<string, KeyRecord>;
  rates: Map<string, number>;
}

function cloneType(type: TypeRecord): TypeRecord {
  return { ...type, aliases: [...type.aliases] };
}

function cloneEntity(entity: EntityRecord): EntityRecord {
  return { ...entity, content: structuredClone(entity.content) };
}

export class MemoryStore implements Store {
  private state: MemoryState = {
    types: new Map(),
    aliases: new Map(),
    entities: new Map(),
    keys: new Map(),
    rates: new Map(),
  };

  async listTypes(): Promise<TypeRecord[]> {
    return [...this.state.types.values()].map(cloneType).sort((a, b) => a.name.localeCompare(b.name));
  }

  async getType(name: string): Promise<TypeRecord | null> {
    const type = this.state.types.get(name);
    return type ? cloneType(type) : null;
  }

  async resolveType(nameOrAlias: string): Promise<TypeRecord | null> {
    const direct = this.state.types.get(nameOrAlias);
    if (direct) return cloneType(direct);
    const mapped = this.state.aliases.get(nameOrAlias);
    if (!mapped) return null;
    return this.getType(mapped);
  }

  async createType(input: { name: string; description?: string; aliases?: string[] }): Promise<TypeRecord> {
    if (this.state.types.has(input.name) || this.state.aliases.has(input.name)) {
      throw new AppError("type_exists", `Type or alias "${input.name}" already exists`);
    }
    const now = new Date().toISOString();
    const aliases: string[] = [];
    for (const alias of input.aliases ?? []) {
      if (alias === input.name) continue;
      if (this.state.types.has(alias) || this.state.aliases.has(alias) || aliases.includes(alias)) {
        throw new AppError("alias_exists", `Alias "${alias}" already exists`);
      }
      aliases.push(alias);
    }
    const record: TypeRecord = {
      name: input.name,
      description: input.description ?? "",
      aliases,
      count: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.state.types.set(record.name, record);
    for (const alias of aliases) this.state.aliases.set(alias, record.name);
    return cloneType(record);
  }

  async addAlias(typeName: string, alias: string): Promise<TypeRecord> {
    const type = this.state.types.get(typeName);
    if (!type) throw new AppError("type_not_found", `Type "${typeName}" was not found`);
    if (alias === typeName) return cloneType(type);
    if (this.state.types.has(alias) || (this.state.aliases.has(alias) && this.state.aliases.get(alias) !== typeName)) {
      throw new AppError("alias_exists", `Alias "${alias}" already exists`);
    }
    if (!type.aliases.includes(alias)) {
      type.aliases.push(alias);
      type.aliases.sort();
      type.updatedAt = new Date().toISOString();
      this.state.aliases.set(alias, typeName);
    }
    return cloneType(type);
  }

  async renameOrMergeType(from: string, to: string): Promise<TypeRecord> {
    const source = this.state.types.get(from);
    if (!source) throw new AppError("type_not_found", `Type "${from}" was not found`);
    if (from === to) return cloneType(source);

    const now = new Date().toISOString();
    let target = this.state.types.get(to);
    if (!target) {
      if (this.state.aliases.has(to)) {
        throw new AppError("alias_exists", `Cannot rename to "${to}" because it is already an alias`);
      }
      target = {
        name: to,
        description: source.description,
        aliases: [],
        count: 0,
        createdAt: now,
        updatedAt: now,
      };
      this.state.types.set(to, target);
    }

    for (const entity of this.state.entities.values()) {
      if (entity.type === from) {
        entity.type = to;
        entity.updatedAt = now;
      }
    }

    const movedAliases = new Set([...source.aliases, from, ...target.aliases]);
    movedAliases.delete(to);
    for (const alias of source.aliases) this.state.aliases.delete(alias);
    this.state.types.delete(from);
    target.aliases = [...movedAliases].sort();
    for (const alias of target.aliases) this.state.aliases.set(alias, to);
    target.count = [...this.state.entities.values()].filter((entity) => entity.type === to).length;
    target.updatedAt = now;
    if (!target.description && source.description) target.description = source.description;
    return cloneType(target);
  }

  async storeBatch(input: StoreBatchInput): Promise<void> {
    if (input.createType) {
      await this.createType(input.createType);
    }
    const type = await this.resolveType(input.typeName);
    if (!type) throw new AppError("type_not_found", `Type "${input.typeName}" was not found`);
    if (input.addAlias) {
      await this.addAlias(type.name, input.addAlias);
    }
    const live = this.state.types.get(type.name);
    if (!live) throw new AppError("type_not_found", `Type "${type.name}" was not found`);
    for (const record of input.records) {
      if (this.state.entities.has(record.id)) {
        throw new AppError("id_exists", `Record "${record.id}" already exists`);
      }
    }
    for (const record of input.records) {
      this.state.entities.set(record.id, cloneEntity({ ...record, type: live.name }));
    }
    live.count += input.records.length;
    live.updatedAt = new Date().toISOString();
  }

  async getEntity(id: string): Promise<EntityRecord | null> {
    const entity = this.state.entities.get(id);
    return entity ? cloneEntity(entity) : null;
  }

  async updateEntity(record: EntityRecord, previousType: string): Promise<void> {
    if (!this.state.entities.has(record.id)) {
      throw new AppError("not_found", `Record "${record.id}" was not found`, 404);
    }
    this.state.entities.set(record.id, cloneEntity(record));
    if (previousType !== record.type) {
      const prev = this.state.types.get(previousType);
      const next = this.state.types.get(record.type);
      if (prev) prev.count = Math.max(0, prev.count - 1);
      if (next) next.count += 1;
    }
  }

  async deleteEntity(id: string): Promise<EntityRecord | null> {
    const entity = this.state.entities.get(id);
    if (!entity) return null;
    this.state.entities.delete(id);
    const type = this.state.types.get(entity.type);
    if (type) type.count = Math.max(0, type.count - 1);
    return cloneEntity(entity);
  }

  async search(query: SearchQuery): Promise<SearchResult> {
    const offset = decodeCursor<{ offset: number }>(query.cursor)?.offset ?? 0;
    const items = [...this.state.entities.values()]
      .filter((entity) => (query.type ? entity.type === query.type : true))
      .filter((entity) => matchesQuery(entity.searchText, query.text))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    const page = items.slice(offset, offset + query.limit).map(cloneEntity);
    const nextOffset = offset + page.length;
    return {
      items: page,
      nextCursor: nextOffset < items.length ? encodeCursor({ offset: nextOffset }) : undefined,
    };
  }

  async listKeys(): Promise<KeyRecord[]> {
    return [...this.state.keys.values()].map((key) => ({ ...key })).sort((a, b) => a.name.localeCompare(b.name));
  }

  async putKey(record: KeyRecord): Promise<void> {
    this.state.keys.set(record.name, { ...record });
  }

  async revokeKey(name: string): Promise<boolean> {
    const key = this.state.keys.get(name);
    if (!key || key.revokedAt) return false;
    key.revokedAt = new Date().toISOString();
    return true;
  }

  async consumeRateLimit(client: string, windowId: string, limit: number): Promise<boolean> {
    const key = `${client}:${windowId}`;
    const next = (this.state.rates.get(key) ?? 0) + 1;
    this.state.rates.set(key, next);
    return next <= limit;
  }

  async seedTypes(types: Array<{ name: string; description?: string; aliases?: string[] }>): Promise<void> {
    if (this.state.types.size > 0) return;
    for (const type of types) {
      await this.createType(type);
    }
  }

  async close(): Promise<void> {
    return;
  }
}
