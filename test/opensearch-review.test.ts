import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { AppError } from "../src/errors.ts";
import { CompositeStore } from "../src/store/facade.ts";
import type { IdLocation, RecordStorage, Registry, SearchIndex, TypeStorageInfo } from "../src/store/interfaces.ts";
import {
  attemptTimeoutMs,
  runWithSearchDeadline,
  SEARCH_WARMING_MESSAGE,
} from "../src/store/opensearch-deadline.ts";
import { bulkActionChunks, bulkFailures, OpenSearchIndex } from "../src/store/opensearch.ts";
import type { EntityRecord, KeyRecord, SearchQuery } from "../src/types.ts";

const credentials = async () => ({ accessKeyId: "AKIATEST", secretAccessKey: "secret" });

function sampleRecord(id: string, content: string): EntityRecord {
  const now = new Date().toISOString();
  return {
    id,
    type: "people",
    content,
    contentKind: "text",
    searchText: content,
    createdAt: now,
    updatedAt: now,
    fedAt: now,
    createdBy: "tester",
    updatedBy: "tester",
  };
}

class FakeRegistry implements Registry {
  types = new Map<string, TypeStorageInfo>();
  ids = new Map<string, IdLocation>();
  counts = new Map<string, number>();

  async listTypes() { return [...this.types.values()]; }
  async getType(name: string) { return this.types.get(name) ?? null; }
  async resolveType(name: string) { return this.types.get(name) ?? null; }
  async createType(input: { name: string; storageId: string; description?: string; aliases?: string[] }) {
    const now = new Date().toISOString();
    const type = { name: input.name, storageId: input.storageId, description: input.description ?? "", aliases: input.aliases ?? [], createdAt: now, updatedAt: now };
    this.types.set(input.name, type);
    return type;
  }
  async addAlias(typeName: string) { return (await this.getType(typeName))!; }
  async renameType(from: string, to: string) {
    const type = this.types.get(from)!;
    this.types.delete(from);
    const renamed = { ...type, name: to };
    this.types.set(to, renamed);
    return renamed;
  }
  async deleteType(name: string) { this.types.delete(name); }
  async lookupId(id: string) { return this.ids.get(id) ?? null; }
  async putIds(locations: IdLocation[]) { for (const location of locations) this.ids.set(location.id, location); }
  async deleteId(id: string) { this.ids.delete(id); }
  async reassignIds() {}
  async adjustCount(storageId: string, delta: number) { this.counts.set(storageId, (this.counts.get(storageId) ?? 0) + delta); }
  async getCount(storageId: string) { return this.counts.get(storageId) ?? 0; }
  async listKeys(): Promise<KeyRecord[]> { return []; }
  async findKeyByHash() { return null; }
  async hasActiveKeys() { return true; }
  async putKey() {}
  async revokeKey() { return false; }
  async setKeyNoRateLimit() { return false; }
  async consumeRateLimit() { return true; }
  async consumeOrganizerBudget() { return true; }
  async hasOrganizerBudget() { return true; }
  async putTypeRequest() {}
  async getTypeRequest() { return null; }
  async listTypeRequests() { return []; }
  async findPendingTypeRequestByName() { return null; }
  async findPendingRenameForType() { return null; }
  async countPendingTypeRequests() { return 0; }
  async findLatestRejectedTypeRequest() { return null; }
  async claimTypeRequestFinalize() { return false; }
  async listPendingTypeRequests() { return []; }
  async completeTypeRequest() { return false; }
  async consumeTypeReviewBudget() { return true; }
  async hasTypeReviewBudget() { return true; }
  async close() {}
}

class FakeRecords implements RecordStorage {
  units = new Map<string, Map<string, EntityRecord>>();
  async ensureUnit(storageId: string) { if (!this.units.has(storageId)) this.units.set(storageId, new Map()); }
  async dropUnit(storageId: string) { this.units.delete(storageId); }
  async putMany(storageId: string, records: EntityRecord[]) {
    await this.ensureUnit(storageId);
    for (const record of records) this.units.get(storageId)!.set(record.id, structuredClone(record));
  }
  async get(storageId: string, id: string) { return this.units.get(storageId)?.get(id) ?? null; }
  async delete(storageId: string, id: string) {
    const record = this.units.get(storageId)?.get(id) ?? null;
    this.units.get(storageId)?.delete(id);
    return record;
  }
  async listAll(storageId: string) { return { items: [...(this.units.get(storageId)?.values() ?? [])] }; }
  async close() {}
}

class FakeSearch implements SearchIndex {
  failEnsure = false;
  failIndex = false;
  failDelete = false;
  indexed: EntityRecord[] = [];
  deleted: string[] = [];
  async ensureIndex() { if (this.failEnsure) throw new AppError("search_unavailable", SEARCH_WARMING_MESSAGE, 503, true); }
  async dropIndex() {}
  async indexMany(_storageId: string, records: EntityRecord[]) {
    if (this.failIndex) throw new AppError("search_unavailable", SEARCH_WARMING_MESSAGE, 503, true);
    this.indexed.push(...records.map((record) => structuredClone(record)));
  }
  async deleteDoc(_storageId: string, id: string) {
    if (this.failDelete) throw new AppError("search_unavailable", SEARCH_WARMING_MESSAGE, 503, true);
    this.deleted.push(id);
  }
  async search(_storageIds: string[], _query: SearchQuery) { return { hits: [] }; }
  async clearIndex() {}
  async close() {}
}

describe("OpenSearch review fixes", () => {
  it("loads the current OpenSearch deadline defaults", () => {
    const previous = {
      timeout: process.env.OPENSEARCH_TIMEOUT_MS,
      retries: process.env.OPENSEARCH_RETRIES,
      deadline: process.env.OPENSEARCH_DEADLINE_MS,
      worker: process.env.OPENSEARCH_WORKER_DEADLINE_MS,
      cold: process.env.OPENSEARCH_COLD_START_MS,
    };
    delete process.env.OPENSEARCH_TIMEOUT_MS;
    delete process.env.OPENSEARCH_RETRIES;
    delete process.env.OPENSEARCH_DEADLINE_MS;
    delete process.env.OPENSEARCH_WORKER_DEADLINE_MS;
    delete process.env.OPENSEARCH_COLD_START_MS;
    try {
      const config = loadConfig();
      assert.equal(config.opensearchTimeoutMs, 20000);
      assert.equal(config.opensearchRetries, 2);
      assert.equal(config.opensearchDeadlineMs, 45000);
      assert.equal(config.opensearchWorkerDeadlineMs, 120000);
      assert.equal(config.opensearchColdStartMs, 35000);
    } finally {
      if (previous.timeout === undefined) delete process.env.OPENSEARCH_TIMEOUT_MS;
      else process.env.OPENSEARCH_TIMEOUT_MS = previous.timeout;
      if (previous.retries === undefined) delete process.env.OPENSEARCH_RETRIES;
      else process.env.OPENSEARCH_RETRIES = previous.retries;
      if (previous.deadline === undefined) delete process.env.OPENSEARCH_DEADLINE_MS;
      else process.env.OPENSEARCH_DEADLINE_MS = previous.deadline;
      if (previous.worker === undefined) delete process.env.OPENSEARCH_WORKER_DEADLINE_MS;
      else process.env.OPENSEARCH_WORKER_DEADLINE_MS = previous.worker;
      if (previous.cold === undefined) delete process.env.OPENSEARCH_COLD_START_MS;
      else process.env.OPENSEARCH_COLD_START_MS = previous.cold;
    }
  });

  it("gives the first OpenSearch attempt enough time for a cold start", () => {
    assert.equal(attemptTimeoutMs(0, 45000, 20000, 35000), 35000);
    assert.equal(attemptTimeoutMs(1, 45000, 20000, 35000), 20000);
    assert.equal(attemptTimeoutMs(0, 12000, 20000, 35000), 12000);
  });

  it("retries the matching bulk action and document lines, including deletes", () => {
    const lines = [
      JSON.stringify({ index: { _id: "one" } }),
      JSON.stringify({ id: "one", search_text: "first" }),
      JSON.stringify({ index: { _id: "two" } }),
      JSON.stringify({ id: "two", search_text: "second" }),
      JSON.stringify({ delete: { _id: "gone" } }),
    ];
    assert.deepEqual(bulkActionChunks(lines), [
      [lines[0], lines[1]],
      [lines[2], lines[3]],
      [lines[4]],
    ]);
    const result = bulkFailures(
      {
        items: [
          { index: { status: 201 } },
          { index: { status: 429 } },
          { delete: { status: 429 } },
        ],
      },
      lines,
    );
    assert.deepEqual(result.retryable, [lines[2], lines[3], lines[4]]);
    assert.equal(result.retryable.includes(lines[1]!), false);
  });

  it("caches index existence and stops search at the request deadline", async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if ((init?.method ?? "GET") === "HEAD") return new Response("", { status: 200 });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 80);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
      return new Response(JSON.stringify({ hits: { hits: [] } }), { status: 200 });
    };
    const index = new OpenSearchIndex({
      endpoint: "https://example.aoss.us-east-1.on.aws",
      region: "us-east-1",
      prefix: "entities",
      timeoutMs: 20000,
      retries: 2,
      deadlineMs: 45000,
      coldStartMs: 35000,
      credentials,
      fetchImpl,
    });
    await index.ensureIndex("abc12345");
    await index.ensureIndex("abc12345");
    assert.equal(calls.filter((call) => call.startsWith("HEAD ")).length, 1);

    await assert.rejects(
      () => runWithSearchDeadline(40, () => index.search(["abc12345"], { text: "ada", limit: 10 })),
      (error: unknown) => error instanceof AppError && error.code === "search_unavailable" && error.retryable && error.message === SEARCH_WARMING_MESSAGE,
    );
  });

  it("writes records before indexing and queues retries for every write path", async () => {
    const registry = new FakeRegistry();
    const records = new FakeRecords();
    const search = new FakeSearch();
    const store = new CompositeStore(registry, records, search);
    const queued: Array<{ id: string; storageId: string }> = [];
    store.setIndexRetry(async (jobs) => {
      queued.push(...jobs);
    });
    await store.createType({ name: "people" });
    const type = (await store.getType("people"))!;
    const storageId = (await registry.getType("people"))!.storageId;

    search.failEnsure = true;
    await store.storeBatch({ typeName: "people", records: [sampleRecord("ada-1", "Ada")] });
    assert.equal((await store.getEntity("ada-1"))?.content, "Ada");
    assert.equal(queued.some((job) => job.id === "ada-1"), true);

    queued.length = 0;
    search.failEnsure = false;
    search.failIndex = true;
    const current = (await store.getEntity("ada-1"))!;
    await store.updateEntity({ ...current, content: "Ada Lovelace", searchText: "Ada Lovelace" }, "people");
    assert.equal((await store.getEntity("ada-1"))?.content, "Ada Lovelace");
    assert.equal(queued.some((job) => job.id === "ada-1"), true);

    queued.length = 0;
    await store.saveRecord({ ...(await store.getEntity("ada-1"))!, content: "Ada L", searchText: "Ada L" });
    assert.equal((await store.getEntity("ada-1"))?.content, "Ada L");
    assert.equal(queued.some((job) => job.id === "ada-1"), true);

    queued.length = 0;
    search.failIndex = false;
    search.failDelete = true;
    await store.deleteEntity("ada-1");
    assert.equal(await store.getEntity("ada-1"), null);
    assert.deepEqual(queued, [{ id: "ada-1", storageId }]);
    assert.equal(type.name, "people");
  });

  it("re-reads current storage during syncIndex so stale jobs cannot restore deleted data", async () => {
    const registry = new FakeRegistry();
    const records = new FakeRecords();
    const search = new FakeSearch();
    const store = new CompositeStore(registry, records, search);
    await store.createType({ name: "people" });
    const storageId = (await registry.getType("people"))!.storageId;
    await store.storeBatch({ typeName: "people", records: [sampleRecord("ada-1", "old")] });
    await store.saveRecord({ ...(await store.getEntity("ada-1"))!, content: "new", searchText: "new" });
    search.indexed = [];
    await store.syncIndex("ada-1", storageId);
    assert.equal(search.indexed[0]?.content, "new");

    await store.deleteEntity("ada-1");
    search.indexed = [];
    search.deleted = [];
    await store.syncIndex("ada-1", storageId);
    assert.equal(search.indexed.length, 0);
    assert.deepEqual(search.deleted, ["ada-1"]);
  });
});
