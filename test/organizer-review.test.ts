import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { loadConfig } from "../src/config.ts";
import { createOrganizer } from "../src/organizer/index.ts";
import { OrganizerEngine } from "../src/organizer/engine.ts";
import { createOrganizerProvider, createPanelProviders, parseProviderSpec } from "../src/organizer/providers.ts";
import type { OrganizeJob, OrganizerQueue } from "../src/organizer/queue.ts";
import { applyRun, rollbackRun, startReprocess } from "../src/organizer/reprocess.ts";
import { scorePair } from "../src/organizer/match.ts";
import { extractRecord } from "../src/organizer/extract.ts";
import { EntityService } from "../src/service.ts";
import { CompositeStore } from "../src/store/facade.ts";
import { DynamoRecords, DynamoRegistry } from "../src/store/dynamodb.ts";
import { MemoryStore } from "../src/store/memory.ts";
import { DynamoOrganizerStorage } from "../src/store/organizer-dynamodb.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { SearchIndex } from "../src/store/interfaces.ts";
import type { Store } from "../src/store/types.ts";
import type { EntityRecord, SearchQuery } from "../src/types.ts";
import { decodeCursor, encodeCursor, matchesQuery } from "../src/normalize.ts";
import { inTimeRange, recordTime } from "../src/time.ts";

function nowRecord(id: string, content: unknown, extra: Partial<EntityRecord> = {}): EntityRecord {
  const now = extra.createdAt ?? new Date().toISOString();
  return {
    id,
    type: "people",
    content,
    contentKind: typeof content === "string" ? "text" : "json",
    searchText: typeof content === "string" ? content : JSON.stringify(content),
    createdAt: now,
    updatedAt: extra.updatedAt ?? now,
    fedAt: extra.fedAt ?? now,
    observedAt: extra.observedAt ?? null,
    createdBy: "tester",
    updatedBy: "tester",
    ...extra,
  };
}

class MemorySearch implements SearchIndex {
  units = new Map<string, Map<string, EntityRecord>>();
  async ensureIndex(storageId: string): Promise<void> {
    if (!this.units.has(storageId)) this.units.set(storageId, new Map());
  }
  async dropIndex(storageId: string): Promise<void> {
    this.units.delete(storageId);
  }
  async indexMany(storageId: string, records: EntityRecord[]): Promise<void> {
    await this.ensureIndex(storageId);
    const unit = this.units.get(storageId)!;
    for (const record of records) unit.set(record.id, structuredClone(record));
  }
  async deleteDoc(storageId: string, id: string): Promise<void> {
    this.units.get(storageId)?.delete(id);
  }
  async search(storageIds: string[], query: SearchQuery) {
    const cursor = decodeCursor<{ updatedAt: string; id: string }>(query.cursor);
    const hits = storageIds
      .flatMap((storageId) =>
        [...(this.units.get(storageId)?.values() ?? [])]
          .filter((record) => matchesQuery(record.searchText, query.text))
          .filter((record) => inTimeRange(recordTime(record), query.from, query.to))
          .map((record) => ({ id: record.id, storageId, updatedAt: record.updatedAt })),
      )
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
    this.units.set(storageId, new Map());
  }
  async close(): Promise<void> {}
}

class FakeDynamo {
  private tables = new Map<string, Map<string, Record<string, unknown>>>();

  asClient(): DynamoDBClient {
    return { send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => this.send(command) } as unknown as DynamoDBClient;
  }

  asDoc(): DynamoDBDocumentClient {
    return { send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => this.send(command) } as unknown as DynamoDBDocumentClient;
  }

  private table(name: string): Map<string, Record<string, unknown>> {
    let table = this.tables.get(name);
    if (!table) {
      table = new Map();
      this.tables.set(name, table);
    }
    return table;
  }

  private keyOf(key: Record<string, unknown>): string {
    if (typeof key.pk === "string") return `${key.pk}\0${String(key.sk ?? "")}`;
    return String(key.id ?? "");
  }

  private itemKey(item: Record<string, unknown>): string {
    if (typeof item.pk === "string") return `${item.pk}\0${String(item.sk ?? "")}`;
    return String(item.id ?? "");
  }

  private assertKeyLimits(key: Record<string, unknown> | undefined): void {
    if (!key) return;
    if (typeof key.pk === "string" && Buffer.byteLength(key.pk, "utf8") > 2048) {
      const error = new Error("Size of hashkey has exceeded the maximum size limit of 2048 bytes");
      error.name = "ValidationException";
      throw error;
    }
    if (typeof key.sk === "string" && Buffer.byteLength(key.sk, "utf8") > 1024) {
      const error = new Error("Size of range key has exceeded the maximum size limit of 1024 bytes");
      error.name = "ValidationException";
      throw error;
    }
    if (typeof key.id === "string" && Buffer.byteLength(key.id, "utf8") > 2048) {
      const error = new Error("Size of hashkey has exceeded the maximum size limit of 2048 bytes");
      error.name = "ValidationException";
      throw error;
    }
  }

  private assertItemLimits(item: Record<string, unknown>): void {
    this.assertKeyLimits(item);
    if (Buffer.byteLength(JSON.stringify(item), "utf8") > 400 * 1024) {
      const error = new Error("Item size has exceeded the maximum allowed size");
      error.name = "ValidationException";
      throw error;
    }
  }

  private conditionHolds(existing: Record<string, unknown> | undefined, input: Record<string, unknown>): boolean {
    const expression = String(input.ConditionExpression ?? "");
    if (!expression) return true;
    const values = (input.ExpressionAttributeValues as Record<string, unknown> | undefined) ?? {};
    const names = (input.ExpressionAttributeNames as Record<string, string> | undefined) ?? {};
    if (expression.includes("attribute_not_exists(pk)") && !existing) return true;
    if (expression.includes("attribute_not_exists(pk)") && existing && !expression.includes("OR")) return false;
    if (expression.includes("expires < :now") && existing && Number(existing.expires ?? 0) < Number(values[":now"])) return true;
    const ownerName = names["#owner"] ?? "owner";
    if (expression.includes("#owner = :owner") && existing && existing[ownerName] === values[":owner"]) return true;
    return !existing;
  }

  private async send(command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<Record<string, unknown>> {
    const name = command.constructor.name;
    const input = command.input;
    if (name === "DescribeTableCommand") return { Table: { TableName: input.TableName, TableStatus: "ACTIVE" } };
    if (name === "DescribeTimeToLiveCommand") return { TimeToLiveDescription: { TimeToLiveStatus: "ENABLED" } };
    if (name === "CreateTableCommand" || name === "UpdateTimeToLiveCommand") return {};
    if (name === "GetCommand") {
      this.assertKeyLimits(input.Key as Record<string, unknown>);
      const item = this.table(String(input.TableName)).get(this.keyOf(input.Key as Record<string, unknown>));
      return item ? { Item: { ...item } } : {};
    }
    if (name === "PutCommand") {
      const table = this.table(String(input.TableName));
      const item = { ...(input.Item as Record<string, unknown>) };
      this.assertItemLimits(item);
      const existing = table.get(this.itemKey(item));
      if (!this.conditionHolds(existing, input)) {
        const error = new Error("conditional");
        error.name = "ConditionalCheckFailedException";
        throw error;
      }
      table.set(this.itemKey(item), item);
      return {};
    }
    if (name === "DeleteCommand") {
      this.assertKeyLimits(input.Key as Record<string, unknown>);
      const table = this.table(String(input.TableName));
      const key = this.keyOf(input.Key as Record<string, unknown>);
      const existing = table.get(key);
      if (!this.conditionHolds(existing, input) && input.ConditionExpression) {
        const error = new Error("conditional");
        error.name = "ConditionalCheckFailedException";
        throw error;
      }
      table.delete(key);
      return {};
    }
    if (name === "QueryCommand") {
      const pk = (input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":pk"];
      if (typeof pk === "string" && Buffer.byteLength(pk, "utf8") > 2048) {
        const error = new Error("Size of hashkey has exceeded the maximum size limit of 2048 bytes");
        error.name = "ValidationException";
        throw error;
      }
      let items = [...this.table(String(input.TableName)).values()].filter((item) => item.pk === pk);
      if (typeof input.Limit === "number") items = items.slice(0, input.Limit);
      if (input.Select === "COUNT") return { Count: items.length };
      return { Items: items.map((item) => ({ ...item })) };
    }
    if (name === "ScanCommand") {
      return { Items: [...this.table(String(input.TableName)).values()].map((item) => ({ ...item })) };
    }
    if (name === "BatchGetCommand") {
      const requestItems = input.RequestItems as Record<string, { Keys: Array<Record<string, unknown>> }>;
      const responses: Record<string, Array<Record<string, unknown>>> = {};
      for (const [tableName, request] of Object.entries(requestItems)) {
        const table = this.table(tableName);
        responses[tableName] = request.Keys.map((key) => table.get(this.keyOf(key))).filter((item): item is Record<string, unknown> => Boolean(item));
      }
      return { Responses: responses };
    }
    if (name === "UpdateCommand") {
      this.assertKeyLimits(input.Key as Record<string, unknown>);
      const table = this.table(String(input.TableName));
      const key = input.Key as Record<string, unknown>;
      const id = this.keyOf(key);
      const existing = table.get(id);
      const values = (input.ExpressionAttributeValues as Record<string, unknown> | undefined) ?? {};
      const names = (input.ExpressionAttributeNames as Record<string, string> | undefined) ?? {};
      const condition = String(input.ConditionExpression ?? "");
      if (condition.includes("#count < :limit")) {
        const countName = names["#count"] ?? "count";
        const current = existing?.[countName];
        if (!(current === undefined || Number(current) < Number(values[":limit"]))) {
          const error = new Error("conditional");
          error.name = "ConditionalCheckFailedException";
          throw error;
        }
      }
      const item = { ...(existing ?? key) };
      const expression = String(input.UpdateExpression ?? "");
      const resolve = (token: string) => (token.startsWith("#") ? names[token] ?? token.slice(1) : token);
      const setMatch = expression.match(/SET\s+(.+?)(?:\s+(?:ADD|REMOVE|DELETE)\b|$)/i);
      if (setMatch) {
        for (const assignment of setMatch[1]!.split(",")) {
          const [rawName, rawValue] = assignment.split("=").map((part) => part.trim());
          if (!rawName || !rawValue) continue;
          item[resolve(rawName)] = values[rawValue];
        }
      }
      const addMatch = expression.match(/ADD\s+(.+?)(?:\s+(?:SET|REMOVE|DELETE)\b|$)/i);
      if (addMatch) {
        const parts = addMatch[1]!.trim().split(/\s+/);
        const attribute = resolve(parts[0] ?? "");
        item[attribute] = Number(item[attribute] ?? 0) + Number(values[parts[1] ?? ""] ?? 0);
      }
      table.set(id, item);
      return { Attributes: { ...item } };
    }
    if (name === "BatchWriteCommand") {
      const requestItems = input.RequestItems as Record<string, Array<{ PutRequest?: { Item: Record<string, unknown> }; DeleteRequest?: { Key: Record<string, unknown> } }>>;
      for (const [tableName, requests] of Object.entries(requestItems)) {
        const seen = new Set<string>();
        for (const request of requests) {
          const key = request.PutRequest?.Item ?? request.DeleteRequest?.Key;
          if (!key) continue;
          const token = typeof key.pk === "string" ? `${key.pk}\0${String(key.sk ?? "")}` : String(key.id ?? "");
          if (seen.has(token)) {
            const error = new Error("Provided list of item keys contains duplicates");
            error.name = "ValidationException";
            throw error;
          }
          seen.add(token);
        }
        for (const request of requests) {
          if (request.PutRequest) await this.send({ constructor: { name: "PutCommand" }, input: { TableName: tableName, Item: request.PutRequest.Item } });
          if (request.DeleteRequest) await this.send({ constructor: { name: "DeleteCommand" }, input: { TableName: tableName, Key: request.DeleteRequest.Key } });
        }
      }
      return {};
    }
    if (name === "TransactWriteCommand") {
      for (const entry of (input.TransactItems as Array<Record<string, Record<string, unknown>>>) ?? []) {
        if (entry.Put) await this.send({ constructor: { name: "PutCommand" }, input: entry.Put });
        else if (entry.Delete) await this.send({ constructor: { name: "DeleteCommand" }, input: entry.Delete });
        else if (entry.Update) await this.send({ constructor: { name: "UpdateCommand" }, input: entry.Update });
      }
      return {};
    }
    throw new Error(`Unexpected DynamoDB command ${name}`);
  }
}

async function createDynamoFakeStore(): Promise<Store> {
  const fake = new FakeDynamo();
  const store = new CompositeStore(new DynamoRegistry(fake.asDoc(), "entities-registry"), new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"), new MemorySearch());
  store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
  return store;
}

class OpenQueue implements OrganizerQueue {
  jobs: OrganizeJob[] = [];
  async enqueue(job: OrganizeJob): Promise<void> {
    this.jobs.push({ ...job });
  }
  async drain(): Promise<OrganizeJob[]> {
    return this.jobs.splice(0, this.jobs.length);
  }
  async stats(): Promise<{ queued: number; dead: number }> {
    return { queued: this.jobs.length, dead: 0 };
  }
  async deadLetter(): Promise<void> {}
  async close(): Promise<void> {}
  drainCount(): number {
    return this.jobs.filter((job) => job.kind === "drain").length;
  }
}

function organizerWithQueue(store: Store, queue: OrganizerQueue, dailyLimit: number): OrganizerEngine {
  const config = loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: dailyLimit });
  const provider = createOrganizerProvider(config)!;
  const { panel, tieBreak } = createPanelProviders(config, provider);
  return new OrganizerEngine(store, config, provider, queue, panel, tieBreak);
}

async function withStores(run: (store: Store, label: string) => Promise<void>): Promise<void> {
  const sqlite = new SqliteStore(join(mkdtempSync(join(tmpdir(), "org-review-")), "test.db"));
  try {
    await run(sqlite, "sqlite");
  } finally {
    await sqlite.close();
  }
  const dynamo = await createDynamoFakeStore();
  try {
    await run(dynamo, "dynamodb-fake");
  } finally {
    await dynamo.close();
  }
}

describe("organizer review fixes", () => {
  it("parses panel model ids that contain colons", () => {
    assert.deepEqual(parseProviderSpec("bedrock:global.anthropic.claude-haiku-4-5-20251001-v1:0", "bedrock"), {
      provider: "bedrock",
      model: "global.anthropic.claude-haiku-4-5-20251001-v1:0",
    });
    assert.deepEqual(parseProviderSpec("global.amazon.ergo-1.0", "bedrock"), {
      provider: "bedrock",
      model: "global.amazon.ergo-1.0",
    });
    assert.deepEqual(parseProviderSpec("global.openai.gpt-6-luna", "bedrock"), {
      provider: "bedrock",
      model: "global.openai.gpt-6-luna",
    });
  });

  it("uses relatedAt as the floor for connection evidence", () => {
    const left = extractRecord({
      id: "a",
      type: "people",
      content: { name: "Sipho Dlamini", address: "14 Example St", tel: "011 555 0190" },
      source: "tester",
      recordTime: "2026-01-01T00:00:00.000Z",
      fedAt: "2026-01-01T00:00:00.000Z",
      skillId: "people",
    });
    const right = extractRecord({
      id: "b",
      type: "people",
      content: { name: "Lerato Nkosi", address: "14 Example St", office: "011 555 0190" },
      source: "tester",
      recordTime: "2026-01-01T00:00:00.000Z",
      fedAt: "2026-01-01T00:00:00.000Z",
      skillId: "people",
    });
    const low = scorePair(left, right, "people");
    assert.equal(low.decision, "related");
    const high = scorePair(left, right, "people", {}, {
      sameAt: 7,
      relatedAt: 9,
      uncertainMin: 4,
      uncertainMax: 6,
      candidateLimit: 12,
      mergeNeedsStrong: true,
      commonLimits: { mobile: 3, email: 3, phone: 3, full_name: 20 },
      facts: [],
      weights: { address: 2, name_exact: 2 },
      phoneClasses: {
        landline: { role: "connection", weight: 0 },
        unknown: { role: "supporting", weight: 1 },
      },
    });
    assert.equal(high.connection, true);
    assert.notEqual(high.decision, "related");
  });

  it("keeps drain bounded, drops deleted records, and preserves attempts", async () => {
    await withStores(async (store) => {
      await store.createType({ name: "people", description: "A person" });
      const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50, organizerMaxAttempts: 2 }))!;
      await store.storeBatch({
        typeName: "people",
        records: [nowRecord("live-1", { name: "Ada Lovelace", mobile: "082 555 0101" })],
      });
      for (let i = 0; i < 12; i += 1) {
        await store.organizerStore?.enqueueBacklog({ id: `missing-${i}`, enqueuedAt: new Date().toISOString(), reason: "budget", attempts: 1 });
      }
      await store.organizerStore?.enqueueBacklog({ id: "live-1", enqueuedAt: new Date().toISOString(), reason: "budget", attempts: 2 });
      const listed = await store.organizerStore?.listBacklog(20);
      assert.equal(listed?.find((item) => item.id === "live-1")?.attempts, 2);
      const claimed = await store.organizerStore?.claimBacklog(3, "owner-a", 60000);
      const claimedAgain = await store.organizerStore?.claimBacklog(3, "owner-b", 60000);
      assert.equal(claimed?.length, 3);
      assert.equal(claimedAgain?.some((item) => claimed?.some((first) => first.id === item.id)), false);
      for (const item of claimed ?? []) await store.organizerStore?.unlock(`CLAIM#${item.id}`, "owner-a");
      for (const item of claimedAgain ?? []) await store.organizerStore?.unlock(`CLAIM#${item.id}`, "owner-b");
      const drained = await organizer.drainBacklog(20);
      assert.ok(drained >= 1);
      assert.equal(await store.organizerStore?.backlogCount(), 0);
      const queued = await organizer.status();
      assert.ok((queued.queue.queued ?? 0) <= 1);
    });
  });

  it("does not let a dry run write live records or the live backlog", async () => {
    await withStores(async (store) => {
      await store.createType({ name: "people", description: "A person" });
      const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 1, organizerReprocessShare: 1 }))!;
      assert.equal(await store.consumeOrganizerBudget(new Date().toISOString().slice(0, 10), 1), true);
      await store.storeBatch({
        typeName: "people",
        records: [nowRecord("dry-1", { name: "Thandi Mokoena", mobile: "082 555 0142" })],
      });
      await store.saveRecord?.({ ...(await store.getEntity("dry-1"))!, organizationStatus: "organized", organized: { summary: "live", facts: [], factHistory: [], related: [], skillId: "people", skillVersion: "1.0.0", specVersion: "1.0.0", model: "fake", typeCheck: { ok: true, reason: "ok" } } });
      const before = await store.getEntity("dry-1");
      const run = await startReprocess(organizer, store, { ids: ["dry-1"] }, { dryRun: true });
      assert.equal(run.state, "paused");
      const after = await store.getEntity("dry-1");
      assert.equal(after?.organizationStatus, before?.organizationStatus);
      assert.equal(after?.organized?.summary, "live");
      assert.equal(await store.organizerStore?.backlogCount(), 0);
    });
  });

  it("applies preview unmerges and rolls back memberships and identifier links", async () => {
    await withStores(async (store) => {
      await store.createType({ name: "people", description: "A person" });
      const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 100 }))!;
      await store.storeBatch({
        typeName: "people",
        records: [
          nowRecord("keep-1", { name: "Ada Lovelace", mobile: "082 555 0111" }),
          nowRecord("drop-1", { name: "Johan van der Merwe", mobile: "082 555 0222" }),
        ],
      });
      await organizer.organizeOne("keep-1");
      await organizer.organizeOne("drop-1");
      const keep = (await store.getEntity("keep-1"))!;
      const drop = (await store.getEntity("drop-1"))!;
      await store.saveRecord?.({ ...drop, mergedInto: keep.id, organizationStatus: "merged", organized: keep.organized });
      await store.saveRecord?.({ ...keep, mergedFrom: ["drop-1"] });
      await store.organizerStore?.setMembership({ originalId: "keep-1", entityId: "keep-1" });
      await store.organizerStore?.setMembership({ originalId: "drop-1", entityId: "keep-1" });
      const run = await startReprocess(organizer, store, { ids: ["keep-1", "drop-1"] }, { dryRun: true });
      assert.equal(run.state, "preview");
      assert.ok(((run.preview as { mergesRemoved?: number }).mergesRemoved ?? 0) >= 1);
      assert.equal((run.preview as { originalsUnchanged?: boolean }).originalsUnchanged, true);
      const liveDrop = await store.getEntity("drop-1");
      assert.equal(liveDrop?.mergedInto, "keep-1");
      const applied = await applyRun(organizer, store, run.id);
      assert.equal(applied.state, "done");
      const afterDrop = await store.getEntity("drop-1");
      const afterKeep = await store.getEntity("keep-1");
      assert.equal(afterDrop?.mergedInto ?? null, null);
      assert.equal(afterKeep?.mergedFrom?.includes("drop-1") ?? false, false);
      assert.match(String(afterKeep?.organized?.summary ?? ""), /Ada|Lovelace|full_name/i);
      const rolled = await rollbackRun(store, run.id);
      assert.equal(rolled.state, "rolled-back");
      const restored = await store.getEntity("drop-1");
      assert.equal(restored?.mergedInto, "keep-1");
      assert.equal((await store.organizerStore?.getMembership("drop-1"))?.entityId, "keep-1");
      const hits = await store.organizerStore?.lookupIdentifier("phone", "+27825550222");
      assert.ok((hits ?? []).some((hit) => hit.originalId === "drop-1" && hit.entityId === "keep-1"));
    });
  });

  it("pauses reprocess when the budget is gone and does not advance done", async () => {
    await withStores(async (store) => {
      await store.createType({ name: "people", description: "A person" });
      const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 1, organizerReprocessShare: 1 }))!;
      assert.equal(await store.consumeOrganizerBudget(new Date().toISOString().slice(0, 10), 1), true);
      await store.storeBatch({
        typeName: "people",
        records: [nowRecord("pause-1", { name: "Pause Person", mobile: "082 555 0133" })],
      });
      const run = await startReprocess(organizer, store, { ids: ["pause-1"] }, { dryRun: true });
      assert.equal(run.state, "paused");
      assert.equal(run.progress.done, 0);
    });
  });

  it("checks the daily budget before spending panel or reprocess share", async () => {
    await withStores(async (store) => {
      await store.createType({ name: "people", description: "A person" });
      const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 1, organizerReprocessShare: 1, organizerPanelShare: 1 }))!;
      assert.equal(await store.consumeOrganizerBudget(new Date().toISOString().slice(0, 10), 1), true);
      assert.equal(await organizer.consumeReprocess(), false);
      const share = await store.organizerStore?.consumeShare(new Date().toISOString().slice(0, 10), "reprocess", 1);
      assert.equal(share, true);
    });
  });

  it("keeps observed_at when supplied, clears it when content changes without it, and keeps times on type-only updates", async () => {
    await withStores(async (store) => {
      await store.createType({ name: "people", description: "A person" });
      await store.createType({ name: "organization", description: "A company" });
      const config = loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 });
      const organizer = createOrganizer(store, config)!;
      const service = new EntityService(store, config, organizer);
      await service.storeEntities({
        type: "people",
        records: [{ id: "upd-1", content: { name: "Old Name", mobile: "082 555 0144" }, observedAt: "2026-01-01T00:00:00.000Z" }],
        client: "tester",
      });
      const before = await store.getEntity("upd-1");
      await new Promise((resolve) => setTimeout(resolve, 5));
      await service.updateEntity({
        id: "upd-1",
        content: { name: "Named Update", mobile: "082 555 0144" },
        observedAt: "2026-06-01T00:00:00.000Z",
        client: "tester",
      });
      const supplied = await store.getEntity("upd-1");
      assert.equal(supplied?.observedAt, "2026-06-01T00:00:00.000Z");
      await new Promise((resolve) => setTimeout(resolve, 5));
      await service.updateEntity({ id: "upd-1", content: { name: "New Name", mobile: "082 555 0144" }, client: "tester" });
      const cleared = await store.getEntity("upd-1");
      assert.equal(cleared?.observedAt ?? null, null);
      assert.ok((cleared?.fedAt ?? "") > (supplied?.fedAt ?? ""));
      const versions = await store.organizerStore?.listVersions("upd-1");
      assert.equal(versions?.some((version) => version.observedAt === "2026-06-01T00:00:00.000Z"), true);
      await service.updateEntity({ id: "upd-1", type: "organization", client: "tester" });
      const typed = await store.getEntity("upd-1");
      assert.equal(typed?.type, "organization");
      assert.equal(typed?.fedAt, cleared?.fedAt);
      assert.equal(typed?.observedAt ?? null, null);
      assert.equal(before?.observedAt, "2026-01-01T00:00:00.000Z");
    });
  });

  it("does not let a 2020 observed_at fed today beat a 2026-12-20 observation", async () => {
    await withStores(async (store) => {
      await store.createType({ name: "people", description: "A person" });
      const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
      const today = new Date().toISOString();
      await store.storeBatch({
        typeName: "people",
        records: [
          nowRecord("obs-old", { name: "Thandi Mokoena", mobile: "082 555 0188", city: "Durban" }, {
            observedAt: "2020-01-01T00:00:00.000Z",
            fedAt: today,
            createdAt: today,
            updatedAt: today,
          }),
          nowRecord("obs-new", { name: "Thandi Mokoena", mobile: "082 555 0188", city: "Cape Town" }, {
            observedAt: "2026-12-20T00:00:00.000Z",
            fedAt: "2026-12-20T00:00:00.000Z",
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-20T00:00:00.000Z",
          }),
        ],
      });
      await organizer.organizeOne("obs-old");
      await organizer.organizeOne("obs-new");
      const canonical = (await store.getEntity("obs-old"))?.mergedInto
        ? await store.getEntity((await store.getEntity("obs-old"))!.mergedInto!)
        : await store.getEntity("obs-old");
      const city = canonical?.organized?.facts.find((fact) => fact.key === "city");
      assert.equal(city?.value, "Cape Town");
    });
  });

  it("keeps at most one outstanding drain wake-up on a non-deduplicating queue", async () => {
    await withStores(async (store) => {
      await store.createType({ name: "people", description: "A person" });
      const queue = new OpenQueue();
      const organizer = organizerWithQueue(store, queue, 1);
      assert.equal(await store.consumeOrganizerBudget(new Date().toISOString().slice(0, 10), 1), true);
      const ids = ["live-a", "live-b", "live-c", "live-d", "live-e"];
      await store.storeBatch({
        typeName: "people",
        records: ids.map((id, index) => nowRecord(id, { name: `Person ${index}`, mobile: `082 555 02${10 + index}` })),
      });
      for (const id of ids) {
        assert.equal(await organizer.organizeOne(id), "backlogged");
        assert.ok(queue.drainCount() <= 1);
      }
      await organizer.scheduleDrainWake(0);
      assert.equal(queue.drainCount(), 1);
      assert.equal(queue.jobs.find((job) => job.kind === "drain")?.delaySeconds, 900);
      for (let round = 0; round < 4; round += 1) {
        const drainJobs = queue.jobs.filter((job) => job.kind === "drain");
        assert.ok(drainJobs.length <= 1);
        queue.jobs = queue.jobs.filter((job) => job.kind !== "drain");
        await organizer.drainBacklog();
        assert.ok(queue.drainCount() <= 1);
        if ((await store.organizerStore?.backlogCount()) === 0) break;
      }
      assert.ok(queue.drainCount() <= 1);
    });
  });

  it("reads stored skill overrides", async () => {
    await withStores(async (store) => {
      await store.createType({ name: "people", description: "A person" });
      const override = `---
skill: people
version: 9.0.0
status: active
applies_to: [people, person]
---

# override

\`\`\`json
{
  "sameAt": 99,
  "relatedAt": 1,
  "uncertainMin": 90,
  "uncertainMax": 98,
  "candidateLimit": 12,
  "mergeNeedsStrong": true,
  "commonLimits": { "mobile": 3 },
  "weights": { "name_exact": 2 },
  "phoneClasses": { "mobile": { "role": "strong", "weight": 7 } },
  "facts": [
    { "name": "full_name", "cardinality": "single", "aliases": ["name"], "normalizer": "name", "role": "supporting" },
    { "name": "mobile", "cardinality": "multi", "aliases": ["mobile", "cell"], "normalizer": "phone", "role": "identity" }
  ]
}
\`\`\`
`;
      await store.organizerStore?.putSkillOverride("people", override);
      const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
      await store.storeBatch({
        typeName: "people",
        records: [
          nowRecord("ov-1", { name: "Thandi Mokoena", mobile: "082 555 0142" }),
          nowRecord("ov-2", { name: "T. Mokoena", cell: "+27 82 555 0142" }),
        ],
      });
      await organizer.organizeOne("ov-1");
      await organizer.organizeOne("ov-2");
      assert.equal((await store.getEntity("ov-2"))?.mergedInto ?? null, null);
      assert.equal((await store.getEntity("ov-1"))?.organized?.skillVersion, "9.0.0");
    });
  });

  it("locks the true canonical cluster when the named target is already merged", async () => {
    await withStores(async (store) => {
      await store.createType({ name: "people", description: "A person" });
      const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
      await store.storeBatch({
        typeName: "people",
        records: [
          nowRecord("can-1", { name: "Ada Lovelace", mobile: "082 555 0155" }),
          nowRecord("mid-1", { name: "Ada Lovelace", mobile: "082 555 0155" }),
          nowRecord("new-1", { name: "Ada Lovelace", mobile: "082 555 0155" }),
        ],
      });
      await store.saveRecord?.({ ...(await store.getEntity("can-1"))!, organizationStatus: "organized" });
      await store.saveRecord?.({ ...(await store.getEntity("mid-1"))!, mergedInto: "can-1", organizationStatus: "merged" });
      await organizer.mergeInto("new-1", "mid-1");
      assert.equal((await store.getEntity("new-1"))?.mergedInto, "can-1");
      assert.equal((await store.getEntity("can-1"))?.mergedInto ?? null, null);
    });
  });
});

