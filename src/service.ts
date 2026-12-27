import { randomUUID } from "node:crypto";
import type { AppConfig } from "./config.js";
import { AppError } from "./errors.js";
import { negotiationPayload } from "./negotiate.js";
import {
  contentToSearchText,
  isValidTypeName,
  normalizeTypeName,
  serializeContent,
} from "./normalize.js";
import type { Store } from "./store/types.js";
import type { EntityRecord, TypeSummary } from "./types.js";

export interface IncomingRecord {
  id?: string;
  content: string | unknown;
}

function publicEntity(record: EntityRecord) {
  return {
    id: record.id,
    type: record.type,
    content: record.content,
    content_kind: record.contentKind,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    created_by: record.createdBy,
    updated_by: record.updatedBy,
  };
}

export class EntityService {
  constructor(
    private store: Store,
    private config: AppConfig,
  ) {}

  async typeSummaries(): Promise<TypeSummary[]> {
    const types = await this.store.listTypes();
    return types.map((type) => ({
      name: type.name,
      description: type.description,
      aliases: type.aliases,
      count: type.count,
    }));
  }

  private requireTypeName(raw: string): string {
    const normalized = normalizeTypeName(raw);
    if (!normalized || !isValidTypeName(normalized)) {
      throw new AppError("invalid_type", "Type names must use letters, numbers, spaces, or hyphens");
    }
    return normalized;
  }

  private prepareRecord(input: IncomingRecord, type: string, client: string, now: string): EntityRecord {
    const serialized = serializeContent(input.content);
    if (serialized.bytes > this.config.maxRecordBytes) {
      throw new AppError("record_too_large", `Each record must be at most ${this.config.maxRecordBytes} bytes`);
    }
    const id = input.id?.trim() || randomUUID();
    return {
      id,
      type,
      content: serialized.stored,
      contentKind: serialized.kind,
      searchText: contentToSearchText(serialized.stored, serialized.kind),
      createdAt: now,
      updatedAt: now,
      createdBy: client,
      updatedBy: client,
    };
  }

  async storeEntities(input: {
    type: string;
    records: IncomingRecord[];
    createType?: boolean;
    typeDescription?: string;
    rememberAlias?: string;
    client: string;
  }) {
    if (!Array.isArray(input.records) || input.records.length === 0) {
      throw new AppError("empty_batch", "Provide at least one record");
    }
    if (input.records.length > this.config.maxBatchSize) {
      throw new AppError("batch_too_large", `A batch can contain at most ${this.config.maxBatchSize} records`);
    }

    const normalized = this.requireTypeName(input.type);
    const resolved = await this.store.resolveType(normalized);
    const types = await this.typeSummaries();

    if (!resolved && !input.createType) {
      return negotiationPayload(input.type, types);
    }

    const typeName = resolved?.name ?? normalized;
    const now = new Date().toISOString();
    const records = input.records.map((record) => this.prepareRecord(record, typeName, input.client, now));
    const ids = new Set<string>();
    for (const record of records) {
      if (ids.has(record.id)) throw new AppError("duplicate_id", `Duplicate id "${record.id}" in batch`);
      ids.add(record.id);
      const existing = await this.store.getEntity(record.id);
      if (existing) throw new AppError("id_exists", `Record "${record.id}" already exists`);
    }

    let addAlias: string | undefined;
    if (input.rememberAlias) {
      const alias = this.requireTypeName(input.rememberAlias);
      if (alias !== typeName) addAlias = alias;
    }

    await this.store.storeBatch({
      typeName,
      createType: !resolved && input.createType ? { name: typeName, description: input.typeDescription ?? "" } : undefined,
      addAlias,
      records,
    });

    return {
      status: "stored" as const,
      stored: true,
      type: typeName,
      count: records.length,
      records: records.map(publicEntity),
      types: await this.typeSummaries(),
    };
  }

  async searchEntities(input: { query: string; type?: string; limit?: number; cursor?: string }) {
    const limit = Math.min(input.limit ?? this.config.searchDefaultLimit, this.config.searchMaxLimit);
    let type: string | undefined;
    if (input.type) {
      const resolved = await this.store.resolveType(this.requireTypeName(input.type));
      if (!resolved) {
        return {
          status: "unknown_type" as const,
          results: [],
          types: await this.typeSummaries(),
          message: `Type "${input.type}" is not a known type or alias.`,
        };
      }
      type = resolved.name;
    }
    const result = await this.store.search({
      text: input.query ?? "",
      type,
      limit,
      cursor: input.cursor,
    });
    return {
      status: "ok" as const,
      query: input.query ?? "",
      type: type ?? null,
      results: result.items.map(publicEntity),
      next_cursor: result.nextCursor ?? null,
      types: await this.typeSummaries(),
    };
  }

  async getEntity(id: string) {
    const record = await this.store.getEntity(id);
    return {
      status: record ? ("ok" as const) : ("not_found" as const),
      record: record ? publicEntity(record) : null,
      types: await this.typeSummaries(),
    };
  }

  async updateEntity(input: { id: string; content?: string | unknown; type?: string; client: string }) {
    const existing = await this.store.getEntity(input.id);
    if (!existing) {
      return { status: "not_found" as const, record: null, types: await this.typeSummaries() };
    }
    let nextType = existing.type;
    if (input.type) {
      const resolved = await this.store.resolveType(this.requireTypeName(input.type));
      if (!resolved) {
        return {
          ...negotiationPayload(input.type, await this.typeSummaries()),
          record: publicEntity(existing),
        };
      }
      nextType = resolved.name;
    }
    const content = input.content === undefined ? existing.content : input.content;
    const serialized = serializeContent(content);
    if (serialized.bytes > this.config.maxRecordBytes) {
      throw new AppError("record_too_large", `Each record must be at most ${this.config.maxRecordBytes} bytes`);
    }
    const updated: EntityRecord = {
      ...existing,
      type: nextType,
      content: serialized.stored,
      contentKind: serialized.kind,
      searchText: contentToSearchText(serialized.stored, serialized.kind),
      updatedAt: new Date().toISOString(),
      updatedBy: input.client,
    };
    await this.store.updateEntity(updated, existing.type);
    return {
      status: "updated" as const,
      record: publicEntity(updated),
      types: await this.typeSummaries(),
    };
  }

  async deleteEntity(id: string) {
    const deleted = await this.store.deleteEntity(id);
    return {
      status: deleted ? ("deleted" as const) : ("not_found" as const),
      id,
      types: await this.typeSummaries(),
    };
  }

  async listTypes() {
    return { types: await this.typeSummaries() };
  }

  async createType(input: { name: string; description?: string; aliases?: string[] }) {
    const name = this.requireTypeName(input.name);
    const aliases = (input.aliases ?? []).map((alias) => this.requireTypeName(alias));
    const type = await this.store.createType({ name, description: input.description, aliases });
    return { status: "created" as const, type, types: await this.typeSummaries() };
  }

  async renameType(input: { from: string; to: string }) {
    const from = this.requireTypeName(input.from);
    const to = this.requireTypeName(input.to);
    const source = await this.store.resolveType(from);
    if (!source) throw new AppError("type_not_found", `Type "${input.from}" was not found`);
    const type = await this.store.renameOrMergeType(source.name, to);
    return { status: "renamed" as const, type, types: await this.typeSummaries() };
  }

  async addAlias(input: { type: string; alias: string }) {
    const resolved = await this.store.resolveType(this.requireTypeName(input.type));
    if (!resolved) throw new AppError("type_not_found", `Type "${input.type}" was not found`);
    const alias = this.requireTypeName(input.alias);
    const type = await this.store.addAlias(resolved.name, alias);
    return { status: "alias_added" as const, type, types: await this.typeSummaries() };
  }
}
