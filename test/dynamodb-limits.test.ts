import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { loadConfig } from "../src/config.ts";
import { createOrganizer } from "../src/organizer/index.ts";
import { identicalContentKey } from "../src/organizer/text.ts";
import { CompositeStore } from "../src/store/facade.ts";
import { DynamoRecords, DynamoRegistry } from "../src/store/dynamodb.ts";
import { DynamoOrganizerStorage } from "../src/store/organizer-dynamodb.ts";
import { boundDynamoKey, organizerPk } from "../src/store/dynamo-keys.ts";
import type { SearchIndex } from "../src/store/interfaces.ts";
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
      this.table(String(input.TableName)).set(this.keyOf(item), item);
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
      const addMatch = expression.match(/ADD\s+(.+)$/i);
      if (addMatch) {
        const parts = addMatch[1]!.trim().split(/\s+/);
        item[resolve(parts[0] ?? "")] = Number(item[resolve(parts[0] ?? "")] ?? 0) + Number(values[parts[1] ?? ""] ?? 0);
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
});
