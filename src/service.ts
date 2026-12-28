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
import type { OrganizerEngine } from "./organizer/engine.js";
import type { Store } from "./store/types.js";
import { parseTimestamp } from "./time.js";
import { publicTypeRequest, TypeReviewService } from "./type-review.js";
import type { EntityRecord, TypeSummary } from "./types.js";

export interface IncomingRecord {
  id?: string;
  content: string | unknown;
  observedAt?: string;
}

export function publicEntity(record: EntityRecord) {
  const organized = record.organized ?? null;
  const fedAt = record.fedAt ?? record.createdAt;
  const observedAt = record.observedAt ?? null;
  const facts = (organized?.facts ?? []).map((fact) => ({
    key: fact.key,
    value: fact.value,
    observed_at: fact.observedAt,
    source_id: fact.sourceId,
  }));
  return {
    id: record.id,
    type: record.type,
    summary: organized?.summary ?? null,
    facts,
    fact_history: (organized?.factHistory ?? []).map((fact) => ({
      key: fact.key,
      value: fact.value,
      observed_at: fact.observedAt,
      source_id: fact.sourceId,
    })),
    related: organized?.related ?? [],
    type_check: organized?.typeCheck ?? null,
    content: record.content,
    original_content: record.content,
    content_kind: record.contentKind,
    organization_status: record.organizationStatus ?? "off",
    organized_at: organized?.organizedAt ?? null,
    model: organized?.model ?? null,
    merged_into: record.mergedInto ?? null,
    merged_from: record.mergedFrom ?? [],
    fed_at: fedAt,
    observed_at: observedAt,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    created_by: record.createdBy,
    updated_by: record.updatedBy,
  };
}

export class EntityService {
  readonly typeReview: TypeReviewService;

  constructor(
    private store: Store,
    private config: AppConfig,
    private organizer: OrganizerEngine | null = null,
    typeReview?: TypeReviewService,
  ) {
    this.typeReview = typeReview ?? new TypeReviewService(store, config);
  }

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
      fedAt: now,
      observedAt: parseTimestamp(input.observedAt, "observed_at") ?? null,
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

    if (!resolved && input.createType) {
      const request = await this.typeReview.submitCreate({
        name: normalized,
        description: input.typeDescription,
        client: input.client,
        recordCount: input.records.length,
      });
      return {
        status: "type_pending" as const,
        stored: false,
        code: "type_pending",
        requested_type: input.type,
        normalized_type: normalized,
        message:
          `Type "${normalized}" is pending review. Nothing was stored. ` +
          `Poll get_type_request or GET /v1/type-requests/${request.id} and retry the write after the type is approved.`,
        request: publicTypeRequest(request),
        types: await this.typeSummaries(),
        pending_requests: await this.typeReview.pendingPublic(),
      };
    }

    const typeName = resolved!.name;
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
      if (alias !== typeName) {
        const checked = await this.typeReview.checkAlias({ typeName, alias });
        if (checked === "ok") addAlias = alias;
      }
    }

    await this.store.storeBatch({
      typeName,
      addAlias,
      records: records.map((record) => ({
        ...record,
        organizationStatus: this.organizer ? "pending" : "off",
        sourceHash: undefined,
      })),
    });
    await this.organizer?.enqueue(records.map((record) => record.id));

    return {
      status: "stored" as const,
      stored: true,
      type: typeName,
      count: records.length,
      records: records.map(publicEntity),
      types: await this.typeSummaries(),
    };
  }

  async searchEntities(input: {
    query: string;
    type?: string;
    limit?: number;
    cursor?: string;
    from?: string;
    to?: string;
  }) {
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
    const from = parseTimestamp(input.from, "from");
    const to = parseTimestamp(input.to, "to");
    let result;
    try {
      result = await this.store.search({
        text: input.query ?? "",
        type,
        limit,
        cursor: input.cursor,
        from,
        to,
      });
    } catch (error) {
      if (error instanceof Error && error.message === "Invalid cursor") {
        throw new AppError("invalid_cursor", "The pagination cursor is invalid");
      }
      throw error;
    }
    const visible: EntityRecord[] = [];
    for (const item of result.items) {
      if (item.mergedInto) {
        const canonical = await this.store.getEntity(item.mergedInto);
        if (canonical && !visible.some((record) => record.id === canonical.id)) visible.push(canonical);
        continue;
      }
      visible.push(item);
    }
    const results = visible.map(publicEntity);
    return {
      status: "ok" as const,
      query: input.query ?? "",
      type: type ?? null,
      results,
      next_cursor: result.nextCursor ?? null,
      types: await this.typeSummaries(),
    };
  }

  async getEntity(id: string) {
    const record = await this.store.getEntity(id);
    if (!record) {
      return { status: "not_found" as const, record: null, types: await this.typeSummaries() };
    }
    const view = record.mergedInto ? ((await this.store.getEntity(record.mergedInto)) ?? record) : record;
    return {
      status: "ok" as const,
      record: {
        ...publicEntity(view),
        requested_id: id,
        original_content: record.content,
        fed_at: record.fedAt ?? record.createdAt,
        observed_at: record.observedAt ?? null,
      },
      types: await this.typeSummaries(),
    };
  }

  async updateEntity(input: { id: string; content?: string | unknown; type?: string; observedAt?: string; client: string }) {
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
    const now = new Date().toISOString();
    const contentChanged =
      input.content !== undefined &&
      (serialized.kind !== existing.contentKind || JSON.stringify(serialized.stored) !== JSON.stringify(existing.content));
    await this.store.organizerStore?.putVersion({
      id: existing.id,
      versionAt: existing.updatedAt || existing.fedAt || existing.createdAt,
      type: existing.type,
      content: existing.content,
      contentKind: existing.contentKind,
      fedAt: existing.fedAt ?? existing.createdAt,
      observedAt: existing.observedAt ?? null,
      updatedBy: existing.updatedBy,
    });
    const suppliedObserved = input.observedAt === undefined ? undefined : parseTimestamp(input.observedAt, "observed_at");
    const updated: EntityRecord = {
      ...existing,
      type: nextType,
      content: serialized.stored,
      contentKind: serialized.kind,
      searchText: contentToSearchText(serialized.stored, serialized.kind),
      updatedAt: now,
      fedAt: contentChanged ? now : existing.fedAt ?? existing.createdAt,
      updatedBy: input.client,
      observedAt:
        suppliedObserved !== undefined
          ? suppliedObserved
          : contentChanged
            ? null
            : existing.observedAt ?? null,
    };
    await this.store.updateEntity(
      {
        ...updated,
        organizationStatus: existing.mergedInto ? "merged" : this.organizer ? "pending" : existing.organizationStatus ?? "off",
        organized: existing.organized,
        mergedInto: existing.mergedInto,
        mergedFrom: existing.mergedFrom,
      },
      existing.type,
    );
    if (existing.mergedInto) await this.organizer?.rebuildEntity(existing.mergedInto);
    await this.organizer?.enqueue([updated.id]);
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
    await this.typeReview.maybeFinalizeDue();
    return { types: await this.typeSummaries(), pending_requests: await this.typeReview.pendingPublic() };
  }

  async createType(input: { name: string; description?: string; aliases?: string[]; client: string }) {
    const request = await this.typeReview.submitCreate(input);
    return {
      status: request.state === "pending" ? ("pending" as const) : request.state,
      request: publicTypeRequest(request),
      types: await this.typeSummaries(),
      pending_requests: await this.typeReview.pendingPublic(),
    };
  }

  async renameType(input: { from: string; to: string; reason?: string; client: string }) {
    const request = await this.typeReview.submitRename(input);
    return {
      status: request.state === "pending" ? ("pending" as const) : request.state,
      request: publicTypeRequest(request),
      types: await this.typeSummaries(),
      pending_requests: await this.typeReview.pendingPublic(),
    };
  }

  async getTypeRequest(id: string) {
    const request = await this.typeReview.getRequest(id);
    if (!request) throw new AppError("not_found", `Type request "${id}" was not found`, 404);
    return { status: request.state, request: publicTypeRequest(request), types: await this.typeSummaries() };
  }

  async listTypeRequests(filter?: { state?: "pending" | "approved" | "rejected" }) {
    const requests = await this.typeReview.listRequests(filter?.state ? { state: filter.state } : undefined);
    return { requests: requests.map(publicTypeRequest), types: await this.typeSummaries() };
  }

  async getRelated(id: string) {
    const record = await this.store.getEntity(id);
    if (!record) return { status: "not_found" as const, related: [], types: await this.typeSummaries() };
    const related = [];
    for (const link of record.organized?.related ?? []) {
      const target = await this.store.getEntity(link.id);
      if (target) related.push({ ...publicEntity(target), reason: link.reason });
    }
    return { status: "ok" as const, id, related, types: await this.typeSummaries() };
  }

  async askEntities(input: { question: string; query: string; type?: string }) {
    if (!this.organizer) {
      throw new AppError("organizer_off", "The organizer is not configured");
    }
    const type = input.type ? (await this.store.resolveType(this.requireTypeName(input.type)))?.name : undefined;
    return this.organizer.answer(input.question, input.query, type);
  }

  async unmergeEntity(id: string) {
    if (!this.organizer) {
      throw new AppError("organizer_off", "The organizer is not configured");
    }
    const record = await this.organizer.unmerge(id);
    return { status: "unmerged" as const, record: publicEntity(record), types: await this.typeSummaries() };
  }

  async addAlias(input: { type: string; alias: string }) {
    const resolved = await this.store.resolveType(this.requireTypeName(input.type));
    if (!resolved) throw new AppError("type_not_found", `Type "${input.type}" was not found`);
    const alias = this.requireTypeName(input.alias);
    const checked = await this.typeReview.checkAlias({ typeName: resolved.name, alias });
    const type = checked === "noop" ? resolved : await this.store.addAlias(resolved.name, alias);
    return { status: "alias_added" as const, type, types: await this.typeSummaries() };
  }

  async listEntities(input: { type: string; limit?: number; cursor?: string; from?: string; to?: string }) {
    const resolved = await this.store.resolveType(this.requireTypeName(input.type));
    if (!resolved) {
      return {
        status: "unknown_type" as const,
        type: null,
        records: [],
        next_cursor: null,
        types: await this.typeSummaries(),
        message: `Type "${input.type}" is not a known type or alias.`,
      };
    }
    const limit = Math.min(input.limit ?? this.config.searchDefaultLimit, this.config.searchMaxLimit);
    const from = parseTimestamp(input.from, "from");
    const to = parseTimestamp(input.to, "to");
    if (!this.store.listTypeRecordPage) {
      throw new AppError("list_unavailable", "Listing records is not available on this store", 503, true);
    }
    let page;
    try {
      page = await this.store.listTypeRecordPage(resolved.name, input.cursor, limit, { from, to });
    } catch (error) {
      if (error instanceof Error && error.message === "Invalid cursor") {
        throw new AppError("invalid_cursor", "The pagination cursor is invalid");
      }
      throw error;
    }
    return {
      status: "ok" as const,
      type: resolved.name,
      records: page.items.map(publicEntity),
      next_cursor: page.nextCursor ?? null,
      types: await this.typeSummaries(),
    };
  }

  async getEntities(ids: string[]) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new AppError("empty_batch", "Provide at least one id");
    }
    if (ids.length > this.config.maxBatchSize) {
      throw new AppError("batch_too_large", `A batch can contain at most ${this.config.maxBatchSize} ids`);
    }
    const records = [];
    for (const id of ids) {
      const record = await this.store.getEntity(id);
      if (!record) {
        records.push({ id, status: "not_found" as const, record: null });
        continue;
      }
      const view = record.mergedInto ? ((await this.store.getEntity(record.mergedInto)) ?? record) : record;
      records.push({
        id,
        status: "ok" as const,
        record: {
          ...publicEntity(view),
          requested_id: id,
          original_content: record.content,
          fed_at: record.fedAt ?? record.createdAt,
          observed_at: record.observedAt ?? null,
        },
      });
    }
    return { status: "ok" as const, records, types: await this.typeSummaries() };
  }

  async deleteEntities(ids: string[]) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new AppError("empty_batch", "Provide at least one id");
    }
    if (ids.length > this.config.maxBatchSize) {
      throw new AppError("batch_too_large", `A batch can contain at most ${this.config.maxBatchSize} ids`);
    }
    const results = [];
    for (const id of ids) {
      const deleted = await this.store.deleteEntity(id);
      results.push({ id, status: deleted ? ("deleted" as const) : ("not_found" as const) });
    }
    return { status: "ok" as const, results, types: await this.typeSummaries() };
  }

  async getEntityHistory(id: string) {
    const record = await this.store.getEntity(id);
    if (!record) {
      return { status: "not_found" as const, id, versions: [], types: await this.typeSummaries() };
    }
    const versions = (await this.store.organizerStore?.listVersions(id)) ?? [];
    const limit = this.config.searchMaxLimit;
    return {
      status: "ok" as const,
      id,
      current: publicEntity(record),
      versions: versions.slice(-limit).map((version) => ({
        version_at: version.versionAt,
        type: version.type,
        content: version.content,
        content_kind: version.contentKind,
        fed_at: version.fedAt,
        observed_at: version.observedAt ?? null,
        updated_by: version.updatedBy,
      })),
      truncated: versions.length > limit,
      types: await this.typeSummaries(),
    };
  }

  async getStats() {
    const types = await this.typeSummaries();
    return {
      status: "ok" as const,
      type_count: types.length,
      record_count: types.reduce((sum, type) => sum + type.count, 0),
      types,
    };
  }

  describeClient(input: { name: string; noRateLimit: boolean }) {
    return {
      status: "ok" as const,
      key: {
        name: input.name,
        rate_limited: !input.noRateLimit,
      },
      limits: {
        rate_limit_per_minute: input.noRateLimit ? null : this.config.rateLimitPerMinute,
        max_record_bytes: this.config.maxRecordBytes,
        max_batch_size: this.config.maxBatchSize,
        max_request_bytes: this.config.maxRequestBytes,
        search_default_limit: this.config.searchDefaultLimit,
        search_max_limit: this.config.searchMaxLimit,
      },
    };
  }
}
