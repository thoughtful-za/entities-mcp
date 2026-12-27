import { createHash } from "node:crypto";
import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";
import { AppError } from "../errors.js";
import { decodeCursor, encodeCursor, tokenizeQuery } from "../normalize.js";
import { recordTime } from "../time.js";
import type { EntityRecord, SearchQuery } from "../types.js";
import type { SearchHit, SearchHitResult, SearchIndex } from "./interfaces.js";
import { typeIndexName } from "./names.js";
import {
  attemptTimeoutMs,
  DEFAULT_API_DEADLINE_MS,
  DEFAULT_COLD_START_MS,
  remainingSearchMs,
  searchWarmingError,
} from "./opensearch-deadline.js";
import { normalizeOpenSearchEndpoint, resolveOpenSearchRegion } from "./opensearch-endpoint.js";

export interface OpenSearchConfig {
  endpoint: string;
  region?: string;
  prefix: string;
  timeoutMs: number;
  retries: number;
  deadlineMs?: number;
  coldStartMs?: number;
  credentials?: ConstructorParameters<typeof SignatureV4>[0]["credentials"];
  fetchImpl?: typeof fetch;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function bulkActionChunks(lines: string[]): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < lines.length; ) {
    const actionLine = lines[i];
    if (!actionLine) break;
    let actionName = "";
    try {
      actionName = Object.keys(JSON.parse(actionLine) as Record<string, unknown>)[0] ?? "";
    } catch {
      actionName = "";
    }
    if (actionName === "delete") {
      chunks.push([actionLine]);
      i += 1;
      continue;
    }
    const docLine = lines[i + 1];
    chunks.push(docLine ? [actionLine, docLine] : [actionLine]);
    i += 2;
  }
  return chunks;
}

function bulkErrorType(action: { status?: number; error?: unknown } | undefined): string {
  const error = action?.error;
  if (!error || typeof error !== "object") return "";
  if ("type" in error && typeof (error as { type?: unknown }).type === "string") {
    return (error as { type: string }).type;
  }
  return "";
}

export function bulkFailures(
  json: { items?: Array<Record<string, { status?: number; error?: unknown }>> },
  lines: string[],
): { retryable: string[]; fatal: string[]; missingIndex: boolean } {
  const retryable: string[] = [];
  const fatal: string[] = [];
  let missingIndex = false;
  const items = json.items ?? [];
  const chunks = bulkActionChunks(lines);
  for (let i = 0; i < items.length; i += 1) {
    const action = Object.values(items[i] ?? {})[0];
    const status = action?.status ?? 200;
    if (status < 300) continue;
    const chunk = chunks[i];
    if (!chunk) continue;
    const missing = bulkErrorType(action) === "index_not_found_exception";
    if (missing) missingIndex = true;
    if (missing || status === 403 || status === 429 || status >= 500) retryable.push(...chunk);
    else fatal.push(...chunk);
  }
  return { retryable, fatal, missingIndex };
}

export class OpenSearchIndex implements SearchIndex {
  private signer: SignatureV4;
  private endpoint: string;
  private knownIndexes = new Set<string>();
  private fetchImpl: typeof fetch;

  constructor(private config: OpenSearchConfig) {
    this.endpoint = normalizeOpenSearchEndpoint(config.endpoint);
    const region = resolveOpenSearchRegion(config.region, config.endpoint);
    this.signer = new SignatureV4({
      credentials: config.credentials ?? defaultProvider(),
      region,
      service: "aoss",
      sha256: Sha256,
    });
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private index(storageId: string): string {
    return typeIndexName(this.config.prefix, storageId);
  }

  private remainingMs(): number {
    return remainingSearchMs(this.config.deadlineMs ?? DEFAULT_API_DEADLINE_MS);
  }

  private async waitForRetry(attempt: number): Promise<void> {
    const delay = 1000 * (attempt + 1);
    const remaining = this.remainingMs();
    if (remaining <= delay) throw searchWarmingError();
    await sleep(delay);
  }

  private timeoutForAttempt(attempt: number): number {
    const remaining = this.remainingMs();
    const timeout = attemptTimeoutMs(
      attempt,
      remaining,
      this.config.timeoutMs,
      this.config.coldStartMs ?? DEFAULT_COLD_START_MS,
    );
    if (timeout <= 0) throw searchWarmingError();
    return timeout;
  }

  private async request(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const url = new URL(path, this.endpoint);
    for (let attempt = 0; attempt <= this.config.retries; attempt += 1) {
      const timeout = this.timeoutForAttempt(attempt);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const signed = await this.sign(method, url, payload, "application/json");
        const response = await this.fetchImpl(url, {
          method,
          headers: signed,
          body: payload,
          signal: controller.signal,
        });
        const text = await response.text();
        const json = text ? JSON.parse(text) : {};
        if (response.status === 404) return { status: 404, json };
        if (response.status >= 500 || response.status === 429 || response.status === 403) {
          throw new Error(`OpenSearch returned ${response.status}`);
        }
        if (!response.ok && response.status !== 404) {
          throw new AppError("search_failed", `OpenSearch request failed with HTTP ${response.status}`, 502);
        }
        return { status: response.status, json };
      } catch (error) {
        if (error instanceof AppError && error.code === "search_failed") throw error;
        if (attempt < this.config.retries) {
          try {
            await this.waitForRetry(attempt);
            continue;
          } catch (deadlineError) {
            if (deadlineError instanceof AppError) throw deadlineError;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw searchWarmingError();
  }

  async ensureIndex(storageId: string): Promise<void> {
    const index = this.index(storageId);
    if (this.knownIndexes.has(index)) return;
    const existing = await this.request("HEAD", `/${index}`);
    if (existing.status !== 404) {
      this.knownIndexes.add(index);
      return;
    }
    await this.request("PUT", `/${index}`, {
      mappings: {
        dynamic: false,
        properties: {
          id: { type: "keyword" },
          search_text: { type: "text" },
          updated_at: { type: "date" },
          fed_at: { type: "date" },
          observed_at: { type: "date" },
          record_time: { type: "date" },
        },
      },
    });
    this.knownIndexes.add(index);
  }

  async dropIndex(storageId: string): Promise<void> {
    const index = this.index(storageId);
    this.knownIndexes.delete(index);
    await this.request("DELETE", `/${index}`);
  }

  async indexMany(storageId: string, records: EntityRecord[]): Promise<void> {
    await this.ensureIndex(storageId);
    if (records.length === 0) return;
    const lines = records.flatMap((record) => [
      JSON.stringify({ index: { _index: this.index(storageId), _id: record.id } }),
      JSON.stringify({
        id: record.id,
        search_text: record.searchText,
        updated_at: record.updatedAt,
        fed_at: record.fedAt,
        observed_at: record.observedAt ?? record.fedAt,
        record_time: recordTime(record),
      }),
    ]);
    await this.bulk(lines, storageId);
  }

  async deleteDoc(storageId: string, id: string): Promise<void> {
    await this.request("DELETE", `/${this.index(storageId)}/_doc/${encodeURIComponent(id)}`);
  }

  async search(storageIds: string[], query: SearchQuery): Promise<SearchHitResult> {
    if (storageIds.length === 0) return { hits: [] };
    await Promise.all(storageIds.map((storageId) => this.ensureIndex(storageId)));
    const tokens = tokenizeQuery(query.text);
    const cursor = decodeCursor<{ searchAfter?: Array<string | number> }>(query.cursor);
    const indexes = storageIds.map((storageId) => this.index(storageId)).join(",");
    const must = tokens.length ? tokens.map((token) => ({ match: { search_text: token } })) : [{ match_all: {} }];
    const filter = [];
    if (query.from || query.to) {
      filter.push({
        range: {
          record_time: {
            ...(query.from ? { gte: query.from } : {}),
            ...(query.to ? { lte: query.to } : {}),
          },
        },
      });
    }
    const body: Record<string, unknown> = {
      size: query.limit,
      sort: [{ updated_at: "desc" }, { id: "asc" }],
      query: { bool: { must, filter } },
    };
    if (cursor?.searchAfter) body.search_after = cursor.searchAfter;
    const result = await this.request("POST", `/${indexes}/_search`, body);
    const hits: SearchHit[] = (result.json?.hits?.hits ?? []).map((hit: any) => ({
      id: String(hit._id),
      storageId: storageIds.find((storageId) => this.index(storageId) === hit._index) ?? storageIds[0],
      updatedAt: String(hit._source?.updated_at ?? ""),
    }));
    const last = result.json?.hits?.hits?.[hits.length - 1];
    return {
      hits,
      nextCursor: hits.length === query.limit && last?.sort ? encodeCursor({ searchAfter: last.sort }) : undefined,
    };
  }

  async clearIndex(storageId: string): Promise<void> {
    await this.dropIndex(storageId);
    await this.ensureIndex(storageId);
  }

  private async bulk(lines: string[], storageId: string): Promise<void> {
    let pending = lines;
    for (let attempt = 0; attempt <= this.config.retries; attempt += 1) {
      const timeout = this.timeoutForAttempt(attempt);
      const body = `${pending.join("\n")}\n`;
      const url = new URL("/_bulk", this.endpoint);
      const signed = await this.sign("POST", url, body, "application/x-ndjson");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const response = await this.fetchImpl(url, {
          method: "POST",
          headers: signed,
          body,
          signal: controller.signal,
        });
        const text = await response.text();
        if (response.status === 403 || response.status === 429 || response.status >= 500) {
          throw new Error(`OpenSearch returned ${response.status}`);
        }
        if (!response.ok) {
          throw searchWarmingError();
        }
        const json = text ? JSON.parse(text) as { errors?: boolean; items?: Array<Record<string, { status?: number; error?: unknown }>> } : {};
        const failed = bulkFailures(json, pending);
        if (failed.fatal.length > 0) {
          throw new AppError("search_failed", "Search indexing failed for one or more records.", 502);
        }
        if (failed.retryable.length === 0) return;
        pending = failed.retryable;
        if (failed.missingIndex) {
          this.knownIndexes.delete(this.index(storageId));
          await this.ensureIndex(storageId);
        }
        if (attempt < this.config.retries) await this.waitForRetry(attempt);
      } catch (error) {
        if (error instanceof AppError && (error.code === "search_failed" || error.code === "search_unavailable")) {
          if (error.code === "search_unavailable" && attempt < this.config.retries && this.remainingMs() > 1000) {
            await this.waitForRetry(attempt);
            continue;
          }
          throw error;
        }
        if (attempt >= this.config.retries) throw searchWarmingError();
        await this.waitForRetry(attempt);
      } finally {
        clearTimeout(timer);
      }
    }
    throw searchWarmingError();
  }

  private async sign(method: string, url: URL, body: string | undefined, contentType: string): Promise<Record<string, string>> {
    const payload = body ?? "";
    const request = new HttpRequest({
      method,
      protocol: url.protocol,
      hostname: url.hostname,
      path: `${url.pathname}${url.search}`,
      headers: {
        host: url.host,
        "content-type": contentType,
        "x-amz-content-sha256": createHash("sha256").update(payload).digest("hex"),
      },
      body,
    });
    const signed = await this.signer.sign(request);
    return signed.headers as Record<string, string>;
  }

  async close(): Promise<void> {}
}
