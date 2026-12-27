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
import { normalizeOpenSearchEndpoint, resolveOpenSearchRegion } from "./opensearch-endpoint.js";

export interface OpenSearchConfig {
  endpoint: string;
  region?: string;
  prefix: string;
  timeoutMs: number;
  retries: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function bulkFailures(
  json: { items?: Array<Record<string, { status?: number }>> },
  lines: string[],
): { retryable: string[]; fatal: string[] } {
  const retryable: string[] = [];
  const fatal: string[] = [];
  const items = json.items ?? [];
  for (let i = 0; i < items.length; i += 1) {
    const action = Object.values(items[i] ?? {})[0];
    const status = action?.status ?? 200;
    if (status < 300) continue;
    const line = lines[i];
    if (!line) continue;
    if (status === 403 || status === 429 || status >= 500) retryable.push(line);
    else fatal.push(line);
  }
  return { retryable, fatal };
}

export class OpenSearchIndex implements SearchIndex {
  private signer: SignatureV4;
  private endpoint: string;

  constructor(private config: OpenSearchConfig) {
    this.endpoint = normalizeOpenSearchEndpoint(config.endpoint);
    const region = resolveOpenSearchRegion(config.region, config.endpoint);
    this.signer = new SignatureV4({
      credentials: defaultProvider(),
      region,
      service: "aoss",
      sha256: Sha256,
    });
  }

  private index(storageId: string): string {
    return typeIndexName(this.config.prefix, storageId);
  }

  private async request(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const url = new URL(path, this.endpoint);
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.config.retries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
      try {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const signed = await this.sign(method, url, payload, "application/json");
        const response = await fetch(url, {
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
        lastError = error;
        if (attempt < this.config.retries) await sleep(1000 * (attempt + 1));
      } finally {
        clearTimeout(timer);
      }
    }
    throw new AppError(
      "search_unavailable",
      "Search is waking up or temporarily unavailable. Retry in 10 to 30 seconds.",
      503,
      true,
    );
  }

  async ensureIndex(storageId: string): Promise<void> {
    const index = this.index(storageId);
    const existing = await this.request("HEAD", `/${index}`);
    if (existing.status !== 404) return;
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
  }

  async dropIndex(storageId: string): Promise<void> {
    await this.request("DELETE", `/${this.index(storageId)}`);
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
    await this.bulk(lines);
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

  private async bulk(lines: string[]): Promise<void> {
    let pending = lines;
    for (let attempt = 0; attempt <= this.config.retries; attempt += 1) {
      const body = `${pending.join("\n")}\n`;
      const url = new URL("/_bulk", this.endpoint);
      const signed = await this.sign("POST", url, body, "application/x-ndjson");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
      try {
        const response = await fetch(url, {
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
          throw new AppError("search_unavailable", "Search indexing failed. Retry shortly.", 503, true);
        }
        const json = text ? JSON.parse(text) as { errors?: boolean; items?: Array<Record<string, { status?: number; error?: unknown }>> } : {};
        const failed = bulkFailures(json, pending);
        if (failed.fatal.length > 0) {
          throw new AppError("search_failed", "Search indexing failed for one or more records.", 502);
        }
        if (failed.retryable.length === 0) return;
        pending = failed.retryable;
        if (attempt < this.config.retries) await sleep(1000 * (attempt + 1));
      } catch (error) {
        if (error instanceof AppError && error.code === "search_failed") throw error;
        if (attempt >= this.config.retries) {
          if (error instanceof AppError) throw error;
          throw new AppError("search_unavailable", "Search indexing failed. Retry shortly.", 503, true);
        }
        await sleep(1000 * (attempt + 1));
      } finally {
        clearTimeout(timer);
      }
    }
    throw new AppError("search_unavailable", "Search indexing failed. Retry shortly.", 503, true);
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
