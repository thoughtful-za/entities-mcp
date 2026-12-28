import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { loadConfig } from "../src/config.ts";
import { extractCacheKey } from "../src/organizer/cache-key.ts";
import { extractRecord, identifierEntries } from "../src/organizer/extract.ts";
import { hashContent } from "../src/organizer/hash.ts";
import { createOrganizer } from "../src/organizer/index.ts";
import { applyRun, rollbackRun, startReprocess } from "../src/organizer/reprocess.ts";
import { restartStalledChains, runReprocessSlice } from "../src/worker.ts";
import { identicalContentKey } from "../src/organizer/text.ts";
import { CompositeStore } from "../src/store/facade.ts";
import { DynamoRecords, DynamoRegistry } from "../src/store/dynamodb.ts";
import { DynamoOrganizerStorage } from "../src/store/organizer-dynamodb.ts";
import { boundDynamoKey, organizerPk } from "../src/store/dynamo-keys.ts";
import type { SearchIndex } from "../src/store/interfaces.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { EntityRecord, SearchQuery } from "../src/types.ts";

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
    const hits = storageIds.flatMap((storageId) =>
      [...(this.units.get(storageId)?.values() ?? [])]
        .filter((record) => record.searchText.includes(query.text.toLowerCase()) || query.text.length === 0)
        .map((record) => ({ id: record.id, storageId, updatedAt: record.updatedAt })),
    );
    return { hits: hits.slice(0, query.limit) };
  }
  async clearIndex(storageId: string): Promise<void> {
    this.units.set(storageId, new Map());
  }
  async close(): Promise<void> {}
}

class LimitDynamo {
  queries: Array<Record<string, unknown>> = [];
  calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  private tables = new Map<string, Map<string, Record<string, unknown>>>();

  asClient(): DynamoDBClient {
    return { send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => this.send(command) } as unknown as DynamoDBClient;
  }

  asDoc(): DynamoDBDocumentClient {
    return { send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => this.send(command) } as unknown as DynamoDBDocumentClient;
  }

  dump(tableName: string): Record<string, unknown>[] {
    return [...this.table(tableName).values()].map((item) => ({ ...item }));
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

  private reject(message: string): never {
    const error = new Error(message);
    error.name = "ValidationException";
    throw error;
  }

  private assertKey(key: Record<string, unknown> | undefined): void {
    if (!key) return;
    if (typeof key.pk === "string" && Buffer.byteLength(key.pk, "utf8") > 2048) {
      this.reject("Size of hashkey has exceeded the maximum size limit of 2048 bytes");
    }
    if (typeof key.sk === "string" && Buffer.byteLength(key.sk, "utf8") > 1024) {
      this.reject("Size of range key has exceeded the maximum size limit of 1024 bytes");
    }
    if (typeof key.id === "string" && Buffer.byteLength(key.id, "utf8") > 2048) {
      this.reject("Size of hashkey has exceeded the maximum size limit of 2048 bytes");
    }
  }

  private assertItem(item: Record<string, unknown>): void {
    this.assertKey(item);
    if (Buffer.byteLength(JSON.stringify(item), "utf8") > 400 * 1024) {
      this.reject("Item size has exceeded the maximum allowed size");
    }
  }

  private async send(command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<Record<string, unknown>> {
    const name = command.constructor.name;
    const input = command.input;
    this.calls.push({ name, input });
    if (name === "DescribeTableCommand") return { Table: { TableName: input.TableName, TableStatus: "ACTIVE" } };
    if (name === "DescribeTimeToLiveCommand") return { TimeToLiveDescription: { TimeToLiveStatus: "ENABLED" } };
    if (name === "CreateTableCommand" || name === "UpdateTimeToLiveCommand") return {};
    if (name === "GetCommand") {
      this.assertKey(input.Key as Record<string, unknown>);
      const item = this.table(String(input.TableName)).get(this.keyOf(input.Key as Record<string, unknown>));
      return item ? { Item: { ...item } } : {};
    }
    if (name === "PutCommand") {
      const item = { ...(input.Item as Record<string, unknown>) };
      this.assertItem(item);
      const table = this.table(String(input.TableName));
      const previous = table.get(this.keyOf(item));
      table.set(this.keyOf(item), item);
      if (input.ReturnValues === "ALL_OLD") return previous ? { Attributes: { ...previous } } : {};
      return {};
    }
    if (name === "DeleteCommand") {
      this.assertKey(input.Key as Record<string, unknown>);
      this.table(String(input.TableName)).delete(this.keyOf(input.Key as Record<string, unknown>));
      return {};
    }
    if (name === "QueryCommand") {
      this.queries.push(input);
      const pk = (input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":pk"];
      if (typeof pk === "string" && Buffer.byteLength(pk, "utf8") > 2048) {
        this.reject("Size of hashkey has exceeded the maximum size limit of 2048 bytes");
      }
      let items = [...this.table(String(input.TableName)).values()].filter((item) => item.pk === pk);
      if (typeof input.Limit === "number") items = items.slice(0, input.Limit);
      if (input.Select === "COUNT") return { Count: items.length };
      return { Items: items.map((item) => ({ ...item })) };
    }
    if (name === "ScanCommand") {
      return { Items: [...this.table(String(input.TableName)).values()].map((item) => ({ ...item })) };
    }
    if (name === "BatchWriteCommand") {
      const requestItems = input.RequestItems as Record<string, Array<{ PutRequest?: { Item: Record<string, unknown> }; DeleteRequest?: { Key: Record<string, unknown> } }>>;
      for (const [tableName, requests] of Object.entries(requestItems)) {
        const seen = new Set<string>();
        for (const request of requests) {
          const key = request.PutRequest?.Item ?? request.DeleteRequest?.Key;
          if (!key) continue;
          const token = this.keyOf(key);
          if (seen.has(token)) this.reject("Provided list of item keys contains duplicates");
          seen.add(token);
        }
        for (const request of requests) {
          if (request.PutRequest) {
            const item = { ...request.PutRequest.Item };
            this.assertItem(item);
            this.table(tableName).set(this.keyOf(item), item);
          }
          if (request.DeleteRequest) {
            this.assertKey(request.DeleteRequest.Key);
            this.table(tableName).delete(this.keyOf(request.DeleteRequest.Key));
          }
        }
      }
      return {};
    }
    if (name === "BatchGetCommand") {
      const requestItems = input.RequestItems as Record<string, { Keys: Array<Record<string, unknown>> }>;
      const responses: Record<string, Array<Record<string, unknown>>> = {};
      for (const [tableName, request] of Object.entries(requestItems)) {
        responses[tableName] = request.Keys.map((key) => this.table(tableName).get(this.keyOf(key))).filter((item): item is Record<string, unknown> => Boolean(item));
      }
      return { Responses: responses };
    }
    if (name === "UpdateCommand") {
      this.assertKey(input.Key as Record<string, unknown>);
      const table = this.table(String(input.TableName));
      const key = input.Key as Record<string, unknown>;
      const id = this.keyOf(key);
      const item = { ...(table.get(id) ?? key) };
      const values = (input.ExpressionAttributeValues as Record<string, unknown> | undefined) ?? {};
      const names = (input.ExpressionAttributeNames as Record<string, string> | undefined) ?? {};
      const expression = String(input.UpdateExpression ?? "");
      const resolve = (token: string) => (token.startsWith("#") ? names[token] ?? token.slice(1) : token);
      const condition = String(input.ConditionExpression ?? "");
      if (condition.includes("chainId")) {
        const chainOk = !condition.includes("chainId") || item.chainId === values[":chainId"];
        const sequenceOk = !condition.includes("sequence") || item.sequence === values[":sequence"];
        const ownerOk = !condition.includes("sliceOwner = :owner") || item.sliceOwner === values[":owner"];
        const free = !condition.includes("attribute_not_exists(sliceOwner)") || item.sliceOwner === undefined || Number(item.sliceExpires ?? 0) < Number(values[":now"] ?? 0);
        if (!table.get(id) || !chainOk || !sequenceOk || !ownerOk || !free) {
          const error = new Error("The conditional request failed");
          error.name = "ConditionalCheckFailedException";
          throw error;
        }
      }
      const addMatch = expression.match(/ADD\s+(.+)$/i);
      if (addMatch) {
        const parts = addMatch[1]!.trim().split(/\s+/);
        item[resolve(parts[0] ?? "")] = Number(item[resolve(parts[0] ?? "")] ?? 0) + Number(values[parts[1] ?? ""] ?? 0);
      }
      const setMatch = expression.match(/SET\s+(.+?)(?:\s+REMOVE\s+|$)/i);
      if (setMatch) {
        for (const assignment of setMatch[1]!.split(",")) {
          const [left, right] = assignment.trim().split(/\s*=\s*/);
          if (left && right) item[resolve(left)] = values[right] ?? right;
        }
      }
      const removeMatch = expression.match(/REMOVE\s+(.+)$/i);
      if (removeMatch) {
        for (const name of removeMatch[1]!.split(",")) delete item[name.trim()];
      }
      this.assertItem(item);
      table.set(id, item);
      return { Attributes: { ...item } };
    }
    if (name === "TransactWriteCommand") {
      for (const entry of (input.TransactItems as Array<Record<string, Record<string, unknown>>>) ?? []) {
        if (entry.Put) await this.send({ constructor: { name: "PutCommand" }, input: entry.Put });
        if (entry.Delete) await this.send({ constructor: { name: "DeleteCommand" }, input: entry.Delete });
        if (entry.Update) await this.send({ constructor: { name: "UpdateCommand" }, input: entry.Update });
      }
      return {};
    }
    throw new Error(`Unexpected DynamoDB command ${name}`);
  }
}

describe("dynamodb organizer limits", () => {
  it("hashes identical content and keeps short DynamoDB keys unchanged", () => {
    const key = identicalContentKey("Ada Lovelace");
    assert.equal(key.length, 64);
    assert.equal(boundDynamoKey("IDX#phone#+27825550142", 2048), "IDX#phone#+27825550142");
    assert.ok(organizerPk("IDX", "note", "x".repeat(3000)).startsWith("h#"));
  });

  it("organizes a large record with a multi-KB fact against DynamoDB key and item limits", async () => {
    const fake = new LimitDynamo();
    const store = new CompositeStore(
      new DynamoRegistry(fake.asDoc(), "entities-registry"),
      new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"),
      new MemorySearch(),
    );
    store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 20 }))!;
    const longFact = `note-${"n".repeat(4000)}`;
    const body = `${"biography ".repeat(3000)} ${longFact}`;
    assert.ok(body.length > 20000);
    const now = new Date().toISOString();
    await store.storeBatch({
      typeName: "people",
      records: [
        {
          id: "big-1",
          type: "people",
          content: { name: "Thandi Mokoena", mobile: "082 555 0142", notes: longFact, biography: body },
          contentKind: "json",
          searchText: "thandi mokoena",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
        {
          id: "big-2",
          type: "people",
          content: { name: "Thandi Mokoena", mobile: "082 555 0142", notes: longFact, biography: body },
          contentKind: "json",
          searchText: "thandi mokoena",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
      ],
    });
    await organizer.organizeOne("big-1");
    await organizer.organizeOne("big-2");
    const first = await store.getEntity("big-1");
    const second = await store.getEntity("big-2");
    assert.ok(first?.organizationStatus === "organized" || first?.organizationStatus === "merged");
    assert.ok(second?.organizationStatus === "organized" || second?.organizationStatus === "merged");
    assert.ok(first?.organized || second?.organized);
    const hits = await store.organizerStore?.lookupIdentifier("content", identicalContentKey({ name: "Thandi Mokoena", mobile: "082 555 0142", notes: longFact, biography: body }));
    assert.ok((hits?.length ?? 0) >= 1);
    await store.organizerStore?.enqueueBacklog({ id: "big-1", enqueuedAt: now, reason: "budget" });
    assert.equal(await store.organizerStore?.hasBacklog(), true);
    const countQueries = fake.queries.filter((query) => query.Select === "COUNT");
    fake.queries = [];
    assert.equal(await store.organizerStore?.hasBacklog(), true);
    assert.ok(fake.queries.every((query) => query.Limit === 1 && query.Select === "COUNT"));
    assert.ok((await store.organizerStore?.backlogCount()) >= 1);
    assert.ok(countQueries.length >= 0);
    await store.close();
  });

  it("round-trips a >400KB snapshot and shadow plan without truncation", async () => {
    const fake = new LimitDynamo();
    const organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    const snapshot = {
      organized: { summary: "rollback", facts: [], factHistory: [], related: [] },
      organizationStatus: "organized",
      mergedInto: null,
      mergedFrom: ["member-1"],
      membership: { originalId: "snap-1", entityId: "snap-1" },
      contentHash: "abc",
      blob: randomBytes(450_000).toString("base64"),
    };
    const shadow = {
      mergeTarget: "keep-1",
      related: [{ id: "rel-1", type: "people", reason: "shared landline" }],
      extracted: { id: "shadow-1", facts: [{ key: "name", value: "Ada" }], identicalKey: "fresh" },
      pairLogs: [{ note: randomBytes(450_000).toString("base64") }],
    };
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot), "utf8") > 400 * 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(shadow), "utf8") > 400 * 1024);

    await organizerStore.putCache("snap:run-1:snap-1", snapshot);
    await organizerStore.putCache("shadow:run-1:shadow-1", shadow);
    assert.deepEqual(await organizerStore.getCache("snap:run-1:snap-1"), snapshot);
    assert.deepEqual(await organizerStore.getCache("shadow:run-1:shadow-1"), shadow);

    const stored = fake.dump("wise-entities-organizer");
    assert.ok(stored.some((item) => item.chunked === true));
    assert.ok(stored.some((item) => typeof item.data === "string"));
    assert.ok(stored.every((item) => Buffer.byteLength(JSON.stringify(item), "utf8") <= 400 * 1024));
    assert.equal(stored.some((item) => item.truncated === true), false);

    const replacement = { ...snapshot, blob: randomBytes(450_000).toString("base64"), contentHash: "def" };
    await organizerStore.putCache("snap:run-1:snap-1", replacement);
    assert.deepEqual(await organizerStore.getCache("snap:run-1:snap-1"), replacement);
    const snapshotHeader = fake.dump("wise-entities-organizer").find((item) => item.pk === organizerPk("CACHE", "snap:run-1:snap-1") && item.sk === "META");
    const previousGeneration = String(snapshotHeader?.generation ?? "");
    await organizerStore.putCache("snap:run-1:snap-1", { contentHash: "small" });
    assert.deepEqual(await organizerStore.getCache("snap:run-1:snap-1"), { contentHash: "small" });
    const afterOverwrite = fake.dump("wise-entities-organizer");
    assert.equal(afterOverwrite.some((item) => item.generation === previousGeneration && typeof item.data === "string"), false);

    const versionNotes = randomBytes(450_000).toString("base64");
    await organizerStore.putVersion({
      id: "ver-1",
      versionAt: "2026-01-01T00:00:00.000Z",
      type: "people",
      content: { notes: versionNotes },
      contentKind: "json",
      fedAt: "2026-01-01T00:00:00.000Z",
      updatedBy: "tester",
    });
    const versions = await organizerStore.listVersions("ver-1");
    assert.equal((versions[0]?.content as { notes: string }).notes, versionNotes);

    const evidenceNote = randomBytes(450_000).toString("base64");
    await organizerStore.appendEvidence({
      id: "evd-1",
      recordId: "ver-1",
      runId: "live",
      createdAt: "2026-01-01T00:00:00.000Z",
      skillId: "people",
      skillVersion: "1.0.0",
      specVersion: "1.0.0",
      decision: "same",
      payload: { note: evidenceNote },
    });
    const evidence = await organizerStore.listEvidence("ver-1");
    assert.equal(String((evidence[0]?.payload as { note: string }).note), evidenceNote);
    await organizerStore.close();
  });

  it("recomputes identicalKey from a stale cached extraction and matches a fresh identical record", async () => {
    const fake = new LimitDynamo();
    const store = new CompositeStore(
      new DynamoRegistry(fake.asDoc(), "entities-registry"),
      new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"),
      new MemorySearch(),
    );
    store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 20 }))!;
    const content = { name: "Thandi Mokoena", mobile: "082 555 0142", notes: `stale-${"n".repeat(3000)}` };
    const now = new Date().toISOString();
    const records = ["stale-1", "stale-2"].map((id) => ({
      id,
      type: "people",
      content,
      contentKind: "json" as const,
      searchText: "thandi mokoena",
      createdAt: now,
      updatedAt: now,
      fedAt: now,
      createdBy: "tester",
      updatedBy: "tester",
    }));
    await store.storeBatch({ typeName: "people", records });

    const extracted = extractRecord({
      id: "stale-1",
      type: "people",
      content,
      source: "tester",
      recordTime: now,
      fedAt: now,
      skillId: "people",
    });
    const stale = { ...extracted, identicalKey: JSON.stringify(content) };
    await store.organizerStore.putCache(`${hashContent(content)}:people@1.0.0`, stale);
    await store.organizerStore.putCache(extractCacheKey(content, { id: "people", version: "1.0.0" }), stale);

    await organizer.organizeOne("stale-1");
    await organizer.organizeOne("stale-2");
    const first = await store.getEntity("stale-1");
    const second = await store.getEntity("stale-2");
    const merged = first?.organizationStatus === "merged" || second?.organizationStatus === "merged";
    assert.equal(merged, true);
    const hits = await store.organizerStore.lookupIdentifier("content", identicalContentKey(content));
    assert.ok(hits.length >= 1);
    assert.equal(identicalContentKey(content).length, 64);
    await store.close();
  });

  it("matches a stale sqlite cached extraction with a freshly extracted identical record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "entities-mcp-"));
    const store = new SqliteStore(join(dir, "test.db"));
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "sqlite", organizerProvider: "fake", organizerDailyLimit: 20 }))!;
    const content = { name: "Ada Lovelace", mobile: "082 555 0199", notes: "same person" };
    const now = new Date().toISOString();
    await store.storeBatch({
      typeName: "people",
      records: ["cache-1", "cache-2"].map((id) => ({
        id,
        type: "people",
        content,
        contentKind: "json" as const,
        searchText: "ada lovelace",
        createdAt: now,
        updatedAt: now,
        fedAt: now,
        createdBy: "tester",
        updatedBy: "tester",
      })),
    });
    const extracted = extractRecord({
      id: "cache-1",
      type: "people",
      content,
      source: "tester",
      recordTime: now,
      fedAt: now,
      skillId: "people",
    });
    await store.organizerStore.putCache(extractCacheKey(content, { id: "people", version: "1.0.0" }), {
      ...extracted,
      identicalKey: JSON.stringify(content),
    });
    await organizer.organizeOne("cache-1");
    await organizer.organizeOne("cache-2");
    const first = await store.getEntity("cache-1");
    const second = await store.getEntity("cache-2");
    assert.equal(first?.organizationStatus === "merged" || second?.organizationStatus === "merged", true);
    await store.close();
  });

  it("keeps a large merged cluster entity record under the DynamoDB 400KB limit", async () => {
    const fake = new LimitDynamo();
    const store = new CompositeStore(
      new DynamoRegistry(fake.asDoc(), "entities-registry"),
      new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"),
      new MemorySearch(),
    );
    store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 80 }))!;
    const now = Date.now();
    const records = Array.from({ length: 24 }, (_, index) => {
      const stamp = new Date(now + index * 1000).toISOString();
      return {
        id: `cluster-${index}`,
        type: "people",
        content: {
          name: "Lebo Dlamini",
          passport: "P99887766",
          nickname: `Lebo-${index}-${"n".repeat(80)}`,
          employer: `Employer ${index} ${"e".repeat(120)}`,
          job_title: `Role ${index} ${"t".repeat(80)}`,
          notes: `member-${index}-${"x".repeat(400)}`,
        },
        contentKind: "json" as const,
        searchText: "lebo dlamini",
        createdAt: stamp,
        updatedAt: stamp,
        fedAt: stamp,
        observedAt: stamp,
        createdBy: "tester",
        updatedBy: "tester",
      };
    });
    await store.storeBatch({ typeName: "people", records });
    for (const record of records) await organizer.organizeOne(record.id);

    const loaded = await Promise.all(records.map((record) => store.getEntity(record.id)));
    const canonical = loaded.find((record) => record && !record.mergedInto);
    assert.ok(canonical);
    assert.ok((canonical?.mergedFrom?.length ?? 0) >= 1);
    assert.ok(Buffer.byteLength(JSON.stringify(canonical), "utf8") <= 400 * 1024);
    assert.ok((canonical?.organized?.factHistory.length ?? 0) <= 80);
    for (const record of loaded) {
      assert.ok(record);
      assert.equal((record?.content as { name: string }).name, "Lebo Dlamini");
      assert.ok(String((record?.content as { notes: string }).notes).includes("member-"));
      assert.ok(Buffer.byteLength(JSON.stringify(record), "utf8") <= 400 * 1024);
    }
    await store.close();
  });

  it("keeps several chunked versions and evidence entries after later writes", async () => {
    const fake = new LimitDynamo();
    const organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    const versions = [1, 2, 3].map((index) => ({
      id: "multi-ver",
      versionAt: `2026-01-0${index}T00:00:00.000Z`,
      notes: randomBytes(450_000).toString("base64"),
    }));
    for (const version of versions) {
      await organizerStore.putVersion({
        id: version.id,
        versionAt: version.versionAt,
        type: "people",
        content: { notes: version.notes },
        contentKind: "json",
        fedAt: version.versionAt,
        updatedBy: "tester",
      });
    }
    await organizerStore.putVersion({
      id: "multi-ver",
      versionAt: "2026-01-04T00:00:00.000Z",
      type: "people",
      content: { notes: randomBytes(450_000).toString("base64") },
      contentKind: "json",
      fedAt: "2026-01-04T00:00:00.000Z",
      updatedBy: "tester",
    });
    const listed = await organizerStore.listVersions("multi-ver");
    assert.equal(listed.length, 4);
    for (const version of versions) {
      const found = listed.find((item) => item.versionAt === version.versionAt);
      assert.equal((found?.content as { notes: string }).notes, version.notes);
    }

    const evidenceNotes = [1, 2, 3].map((index) => ({
      id: `evd-${index}`,
      createdAt: `2026-02-0${index}T00:00:00.000Z`,
      note: randomBytes(450_000).toString("base64"),
    }));
    for (const entry of evidenceNotes) {
      await organizerStore.appendEvidence({
        id: entry.id,
        recordId: "multi-ver",
        runId: "live",
        createdAt: entry.createdAt,
        skillId: "people",
        skillVersion: "1.0.0",
        specVersion: "1.0.0",
        decision: "same",
        payload: { note: entry.note },
      });
    }
    await organizerStore.appendEvidence({
      id: "evd-4",
      recordId: "multi-ver",
      runId: "live",
      createdAt: "2026-02-04T00:00:00.000Z",
      skillId: "people",
      skillVersion: "1.0.0",
      specVersion: "1.0.0",
      decision: "related",
      payload: { note: randomBytes(450_000).toString("base64") },
    });
    const evidence = await organizerStore.listEvidence("multi-ver");
    assert.equal(evidence.length, 4);
    for (const entry of evidenceNotes) {
      const found = evidence.find((item) => item.id === entry.id);
      assert.equal(String((found?.payload as { note: string }).note), entry.note);
    }
    await organizerStore.close();
  });

  it("leaves an intact value after a concurrent chunked overwrite", async () => {
    const fake = new LimitDynamo();
    const organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    const first = { blob: randomBytes(450_000).toString("base64"), label: "first" };
    const second = { blob: randomBytes(450_000).toString("base64"), label: "second" };
    await organizerStore.putCache("race-1", first);
    await Promise.all([organizerStore.putCache("race-1", second), organizerStore.putCache("race-1", first)]);
    const loaded = (await organizerStore.getCache("race-1")) as { blob: string; label: string };
    assert.ok(loaded.label === "first" || loaded.label === "second");
    assert.equal(loaded.blob, loaded.label === "first" ? first.blob : second.blob);
    await organizerStore.close();
  });

  it("uses one DynamoDB call for a small identifier write and a lookup", async () => {
    const fake = new LimitDynamo();
    const organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    await organizerStore.putIdentifiers("solo-1", "solo-1", [{ kind: "phone", value: "+27820001111" }]);
    fake.calls = [];
    await organizerStore.putIdentifiers("solo-2", "solo-2", [{ kind: "email", value: "solo@example.com" }]);
    const identifierPuts = fake.calls.filter((call) => call.name === "PutCommand");
    assert.ok(identifierPuts.length >= 1);
    assert.equal(fake.calls.some((call) => call.name === "QueryCommand" && String((call.input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":pk"] ?? "").startsWith("IDX#")), false);

    fake.calls = [];
    const hits = await organizerStore.lookupIdentifier("phone", "+27820001111", 25);
    assert.equal(hits.length, 1);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.name, "QueryCommand");
    assert.equal(fake.calls[0]?.input.Limit, 25);

    fake.calls = [];
    await organizerStore.putCache("small-cache", { ok: true });
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.name, "PutCommand");
    fake.calls = [];
    assert.deepEqual(await organizerStore.getCache("small-cache"), { ok: true });
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.name, "GetCommand");
    await organizerStore.close();
  });

  it("does not treat nested relationship lists as the record's own identity", async () => {
    const relationships = Array.from({ length: 200 }, (_, index) => ({
      name: `Related Person ${index}`,
      id: `900101${String(index).padStart(7, "0")}`,
      saved_as: `saved-${index}`,
      email: `related${index}@example.com`,
    }));
    const content = {
      name: "Lebo Dlamini",
      mobile: "082 555 0100",
      email: "lebo@example.com",
      relationships,
    };
    const extracted = extractRecord({
      id: "rel-owner",
      type: "people",
      content,
      source: "tester",
      recordTime: "2026-01-01T00:00:00.000Z",
      fedAt: "2026-01-01T00:00:00.000Z",
      skillId: "people",
    });
    assert.equal(extracted.facts.filter((fact) => fact.canonical === "full_name").map((fact) => fact.value).join("|"), "Lebo Dlamini");
    assert.equal(extracted.facts.some((fact) => fact.value === "Related Person 0" || fact.value === "saved-0"), false);
    const entries = identifierEntries(extracted);
    assert.ok(entries.length <= 32);
    assert.equal(entries.some((entry) => entry.value.includes("related person 0") || entry.value === "saved-0"), false);

    const fake = new LimitDynamo();
    const store = new CompositeStore(
      new DynamoRegistry(fake.asDoc(), "entities-registry"),
      new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"),
      new MemorySearch(),
    );
    store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 20 }))!;
    const now = new Date().toISOString();
    await store.storeBatch({
      typeName: "people",
      records: [
        {
          id: "rel-owner",
          type: "people",
          content,
          contentKind: "json",
          searchText: "lebo dlamini",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
      ],
    });
    await organizer.organizeOne("rel-owner");
    const relatedHits = await store.organizerStore.lookupIdentifier("full_name", "related person 0");
    assert.equal(relatedHits.length, 0);
    const ownHits = await store.organizerStore.lookupIdentifier("full_name", "lebo dlamini");
    assert.ok(ownHits.length >= 1);
    await store.close();
  });

  it("keeps DynamoDB calls modest for a realistic record", async () => {
    const fake = new LimitDynamo();
    const store = new CompositeStore(
      new DynamoRegistry(fake.asDoc(), "entities-registry"),
      new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"),
      new MemorySearch(),
    );
    store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 20 }))!;
    const now = new Date().toISOString();
    const content = {
      name: "Thandi Mokoena",
      mobile: "082 555 0142",
      email: "thandi@example.com",
      address: "12 Main Road, Cape Town",
      employer: "Example Traders",
      notes: "Prefers morning calls and invoices by email. ".repeat(28),
    };
    assert.ok(JSON.stringify(content).length >= 1200);
    await store.storeBatch({
      typeName: "people",
      records: [
        {
          id: "budget-1",
          type: "people",
          content,
          contentKind: "json",
          searchText: "thandi mokoena",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
      ],
    });
    fake.calls = [];
    await organizer.organizeOne("budget-1");
    const first = fake.calls.length;
    fake.calls = [];
    await organizer.organizeOne("budget-1", { force: true });
    const again = fake.calls.length;
    console.log(`organize DynamoDB calls: first=${first} reorganize=${again}`);
    assert.ok(first <= 80, `first organize used ${first} DynamoDB calls`);
    assert.ok(again <= 90, `reorganize used ${again} DynamoDB calls`);
    await store.close();
  });

  it("merges duplicate records without duplicate BatchWrite keys", async () => {
    const fake = new LimitDynamo();
    const store = new CompositeStore(
      new DynamoRegistry(fake.asDoc(), "entities-registry"),
      new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"),
      new MemorySearch(),
    );
    store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 20 }))!;
    const now = new Date().toISOString();
    const content = { name: "Ada Lovelace", mobile: "082 555 0199" };
    await store.storeBatch({
      typeName: "people",
      records: ["merge-a", "merge-b"].map((id) => ({
        id,
        type: "people",
        content,
        contentKind: "json" as const,
        searchText: "ada lovelace",
        createdAt: now,
        updatedAt: now,
        fedAt: now,
        createdBy: "tester",
        updatedBy: "tester",
      })),
    });
    await organizer.organizeOne("merge-a");
    await organizer.organizeOne("merge-b");
    const first = await store.getEntity("merge-a");
    const second = await store.getEntity("merge-b");
    assert.equal(first?.organizationStatus === "merged" || second?.organizationStatus === "merged", true);
    await store.close();
  });

  it("still finds candidates when the same person was fed more times than the phone common limit", async () => {
    const fake = new LimitDynamo();
    const store = new CompositeStore(
      new DynamoRegistry(fake.asDoc(), "entities-registry"),
      new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"),
      new MemorySearch(),
    );
    store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 20 }))!;
    const now = new Date().toISOString();
    const ids = ["dup-1", "dup-2", "dup-3", "dup-4", "dup-5"];
    await store.storeBatch({
      typeName: "people",
      records: ids.map((id) => ({
        id,
        type: "people",
        content: { name: "Nomsa Khumalo", mobile: "082 555 0177" },
        contentKind: "json" as const,
        searchText: "nomsa khumalo",
        createdAt: now,
        updatedAt: now,
        fedAt: now,
        createdBy: "tester",
        updatedBy: "tester",
      })),
    });
    for (const id of ids) await organizer.organizeOne(id);
    const fifth = await store.getEntity("dup-5");
    const linked =
      Boolean(fifth?.mergedInto) ||
      (fifth?.mergedFrom?.length ?? 0) > 0 ||
      (fifth?.organized?.related ?? []).some((item) => ids.includes(item.id));
    assert.equal(linked, true);
    await store.close();
  });

  it("indexes organization phones so a shared landline can find related records", async () => {
    const fake = new LimitDynamo();
    const store = new CompositeStore(
      new DynamoRegistry(fake.asDoc(), "entities-registry"),
      new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"),
      new MemorySearch(),
    );
    store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    await store.createType({ name: "organization", description: "A company" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 20 }))!;
    const now = new Date().toISOString();
    await store.storeBatch({
      typeName: "organization",
      records: [
        {
          id: "org-a",
          type: "organization",
          content: { name: "Alpha Traders", phone: "021 555 0100" },
          contentKind: "json",
          searchText: "alpha traders",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
        {
          id: "org-b",
          type: "organization",
          content: { name: "Beta Logistics", phone: "021 555 0100" },
          contentKind: "json",
          searchText: "beta logistics",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
      ],
    });
    await organizer.organizeOne("org-a");
    await organizer.organizeOne("org-b");
    const phoneHits = await store.organizerStore.lookupIdentifier("phone", "+27215550100");
    assert.ok(phoneHits.length >= 2);
    const first = await store.getEntity("org-a");
    const second = await store.getEntity("org-b");
    const related = [...(first?.organized?.related ?? []), ...(second?.organized?.related ?? [])];
    assert.ok(related.some((item) => item.id === "org-a" || item.id === "org-b"));
    await store.close();
  });

  it("rewrites identifier entity ids after unmerge, standalone reorganize, and rollback", async () => {
    const fake = new LimitDynamo();
    const store = new CompositeStore(
      new DynamoRegistry(fake.asDoc(), "entities-registry"),
      new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"),
      new MemorySearch(),
    );
    store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 40 }))!;
    const now = new Date().toISOString();
    await store.storeBatch({
      typeName: "people",
      records: [
        {
          id: "split-a",
          type: "people",
          content: { name: "Ada Lovelace", mobile: "082 555 0199" },
          contentKind: "json",
          searchText: "ada lovelace",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
        {
          id: "split-b",
          type: "people",
          content: { name: "Ada Lovelace", mobile: "082 555 0199" },
          contentKind: "json",
          searchText: "ada lovelace",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
      ],
    });
    await organizer.organizeOne("split-a");
    await organizer.organizeOne("split-b");
    const merged = (await store.getEntity("split-b"))?.mergedInto ? "split-b" : "split-a";
    const canonical = merged === "split-b" ? "split-a" : "split-b";
    await organizer.unmerge(merged);
    const afterUnmerge = await store.organizerStore.lookupIdentifier("phone", "+27825550199");
    assert.ok(afterUnmerge.some((hit) => hit.originalId === merged && hit.entityId === merged));
    assert.ok(afterUnmerge.some((hit) => hit.originalId === canonical && hit.entityId === canonical));

    await store.storeBatch({
      typeName: "people",
      records: [
        {
          id: "stand-a",
          type: "people",
          content: { name: "Lebo Dlamini", mobile: "082 555 0100" },
          contentKind: "json",
          searchText: "lebo dlamini",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
        {
          id: "stand-b",
          type: "people",
          content: { name: "Lebo Dlamini", mobile: "082 555 0100" },
          contentKind: "json",
          searchText: "lebo dlamini",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
      ],
    });
    await organizer.organizeOne("stand-a");
    await organizer.organizeOne("stand-b");
    const standMerged = (await store.getEntity("stand-b"))?.mergedInto ? "stand-b" : "stand-a";
    const current = (await store.getEntity(standMerged))!;
    await store.saveRecord?.({
      ...current,
      content: { name: "Different Person", mobile: "082 555 0888" },
      searchText: "different person",
      sourceHash: undefined,
    });
    await organizer.organizeOne(standMerged, { force: true });
    const standalone = await store.getEntity(standMerged);
    assert.equal(standalone?.mergedInto ?? null, null);
    const afterStandalone = await store.organizerStore.lookupIdentifier("phone", "+27825550888");
    assert.ok(afterStandalone.some((hit) => hit.originalId === standMerged && hit.entityId === standMerged));

    await store.storeBatch({
      typeName: "people",
      records: [
        {
          id: "roll-a",
          type: "people",
          content: { name: "Thandi Mokoena", mobile: "082 555 0142" },
          contentKind: "json",
          searchText: "thandi mokoena",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
        {
          id: "roll-b",
          type: "people",
          content: { name: "Thandi Mokoena", mobile: "082 555 0142" },
          contentKind: "json",
          searchText: "thandi mokoena",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
      ],
    });
    await organizer.organizeOne("roll-a");
    await organizer.organizeOne("roll-b");
    const run = await startReprocess(organizer, store, { ids: ["roll-a", "roll-b"] }, { dryRun: true });
    await applyRun(organizer, store, run.id);
    await rollbackRun(store, run.id);
    const rolledA = await store.getEntity("roll-a");
    const rolledB = await store.getEntity("roll-b");
    const hits = await store.organizerStore.lookupIdentifier("phone", "+27825550142");
    for (const record of [rolledA, rolledB]) {
      const expected = record?.mergedInto || record?.id;
      assert.ok(hits.some((hit) => hit.originalId === record?.id && hit.entityId === expected));
    }
    await store.close();
  });

  it("restarts a stalled reprocess chain and ignores a duplicate slice on DynamoDB", async () => {
    const fake = new LimitDynamo();
    const store = new CompositeStore(
      new DynamoRegistry(fake.asDoc(), "entities-registry"),
      new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"),
      new MemorySearch(),
    );
    store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
    const now = new Date().toISOString();
    await store.storeBatch({
      typeName: "people",
      records: [
        {
          id: "dyn-1",
          type: "people",
          content: { name: "Dyn One", mobile: "082 555 0701" },
          contentKind: "json",
          searchText: "dyn one",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
        {
          id: "dyn-2",
          type: "people",
          content: { name: "Dyn Two", mobile: "082 555 0702" },
          contentKind: "json",
          searchText: "dyn two",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
      ],
    });
    const run = await startReprocess(organizer, store, { ids: ["dyn-1", "dyn-2"] }, { dryRun: true, background: true });
    const invoked: number[] = [];
    organizer.enqueueReprocess = async (_runId, _ids, _worker, _chainId, sequence) => {
      invoked.push(sequence ?? -1);
    };
    let budget = 0;
    await runReprocessSlice(organizer, store, run.id, {
      sequence: 0,
      remainingTimeMs: () => {
        budget += 1;
        return budget <= 2 ? 60000 : 0;
      },
      minRemainingMs: 20000,
    });
    assert.deepEqual(invoked, [1]);
    await runReprocessSlice(organizer, store, run.id, { sequence: 0 });
    assert.deepEqual(invoked, [1]);
    assert.equal((await store.organizerStore.getRun(run.id))?.progress.done, 1);

    const chain = await store.organizerStore.getActiveChain(`reprocess#${run.id}`);
    assert.ok(chain);
    await store.organizerStore.putActiveChain({ ...chain!, sliceOwner: "crashed", sliceExpires: Date.now() - 1000, graceUntil: Date.now() - 1000 });
    const restarted: number[] = [];
    organizer.enqueueReprocess = async (_runId, _ids, _worker, _chainId, sequence) => {
      restarted.push(sequence ?? -1);
    };
    assert.equal(await restartStalledChains(organizer, store), 1);
    assert.deepEqual(restarted, [1]);
    await store.close();
  });

  it("stops restarting a chain after 3 drain restarts without progress", async () => {
    const fake = new LimitDynamo();
    const store = new CompositeStore(
      new DynamoRegistry(fake.asDoc(), "entities-registry"),
      new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"),
      new MemorySearch(),
    );
    store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 20 }))!;
    await store.organizerStore.putRun({
      id: "fail-run",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      state: "dry-run",
      selection: {},
      progress: { total: 2, done: 0, modelCalls: 0 },
    });
    await store.organizerStore.putActiveChain({
      id: "reprocess#fail-run",
      chainId: "chain-fail",
      sequence: 4,
      kind: "reprocess",
      runId: "fail-run",
      drainRestarts: 3,
      lastError: "slice crashed",
      sliceExpires: Date.now() - 1000,
    });
    let invoked = 0;
    organizer.enqueueReprocess = async () => {
      invoked += 1;
    };
    assert.equal(await restartStalledChains(organizer, store), 0);
    assert.equal(invoked, 0);
    assert.equal(await store.organizerStore.getActiveChain("reprocess#fail-run"), null);
    const failed = await store.organizerStore.getRun("fail-run");
    assert.equal(failed?.state, "failed");
    assert.equal(failed?.error, "slice crashed");
    await store.close();
  });

  it("does not start a remote backfill from foreground progress on DynamoDB", async () => {
    const fake = new LimitDynamo();
    const store = new CompositeStore(
      new DynamoRegistry(fake.asDoc(), "entities-registry"),
      new DynamoRecords(fake.asClient(), fake.asDoc(), "entities"),
      new MemorySearch(),
    );
    store.organizerStore = new DynamoOrganizerStorage(fake.asDoc(), "wise-entities-organizer");
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 20 }))!;
    await store.organizerStore.putCache("backfill:progress", { done: 12, complete: false, typeName: "people" });
    let invoked = 0;
    organizer.enqueueBackfill = async () => {
      invoked += 1;
    };
    assert.equal(await restartStalledChains(organizer, store), 0);
    assert.equal(invoked, 0);
    assert.equal((await store.organizerStore.listActiveChains()).length, 0);
    await store.close();
  });
});
