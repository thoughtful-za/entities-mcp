import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { loadConfig } from "../src/config.ts";
import { DynamoRegistry } from "../src/store/dynamodb.ts";
import { MemoryStore } from "../src/store/memory.ts";
import { TypeReviewService } from "../src/type-review.ts";
import type { OrganizerProvider } from "../src/organizer/providers.ts";
import type { TypeRequest } from "../src/types.ts";
import { callTool, startTestServer, type TestServer } from "./helpers.ts";

function pendingRequest(id: string): TypeRequest {
  const now = new Date().toISOString();
  return {
    id,
    kind: "create",
    state: "pending",
    name: "vessel",
    fromName: null,
    description: "A ship or boat used on water",
    aliases: [],
    reason: null,
    requestedBy: "tester",
    createdAt: now,
    reviewEndsAt: now,
    finalizedAt: null,
    rejectCode: null,
    rejectReason: null,
    suggestedType: null,
    reviewAttempts: 0,
    recordCount: null,
    finalizeOwner: null,
    finalizeExpires: null,
  };
}

class ConditionDynamo {
  private tables = new Map<string, Map<string, Record<string, unknown>>>();

  asDoc(): DynamoDBDocumentClient {
    return { send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => this.send(command) } as unknown as DynamoDBDocumentClient;
  }

  asClient(): DynamoDBClient {
    return { send: async () => ({}) } as unknown as DynamoDBClient;
  }

  private table(name: string) {
    let table = this.tables.get(name);
    if (!table) {
      table = new Map();
      this.tables.set(name, table);
    }
    return table;
  }

  private key(item: Record<string, unknown>) {
    return `${String(item.pk)}\0${String(item.sk ?? "")}`;
  }

  private evalCondition(item: Record<string, unknown> | undefined, expression: string | undefined, names: Record<string, string>, values: Record<string, unknown>): boolean {
    if (!expression) return true;
    const resolve = (token: string) => (token.startsWith("#") ? names[token] ?? token.slice(1) : token);
    const valueOf = (token: string) => (token.startsWith(":") ? values[token] : item?.[resolve(token)]);
    const attr = (name: string) => item?.[resolve(name)];
    const parts = expression.split(/\s+AND\s+/i).map((part) => part.trim());
    return parts.every((part) => {
      const orParts = part.replace(/^\(|\)$/g, "").split(/\s+OR\s+/i).map((itemPart) => itemPart.trim());
      return orParts.some((clause) => {
        let match = clause.match(/^attribute_not_exists\(([^)]+)\)$/);
        if (match) return attr(match[1]!) === undefined;
        match = clause.match(/^attribute_type\(([^,]+),\s*(:[A-Za-z0-9_]+)\)$/);
        if (match) return attr(match[1]!.trim()) === null && values[match[2]!] === "NULL";
        match = clause.match(/^([#A-Za-z0-9_]+)\s*=\s*(:[A-Za-z0-9_]+)$/);
        if (match) return attr(match[1]!) === valueOf(match[2]!);
        match = clause.match(/^([#A-Za-z0-9_]+)\s*<=\s*(:[A-Za-z0-9_]+)$/);
        if (match) return Number(attr(match[1]!)) <= Number(valueOf(match[2]!));
        return false;
      });
    });
  }

  private async send(command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<Record<string, unknown>> {
    const name = command.constructor.name;
    const input = command.input;
    if (name === "GetCommand") {
      const item = this.table(String(input.TableName)).get(this.key(input.Key as Record<string, unknown>));
      return item ? { Item: { ...item } } : {};
    }
    if (name === "PutCommand") {
      const item = { ...(input.Item as Record<string, unknown>) };
      this.table(String(input.TableName)).set(this.key(item), item);
      return {};
    }
    if (name === "DeleteCommand") {
      this.table(String(input.TableName)).delete(this.key(input.Key as Record<string, unknown>));
      return {};
    }
    if (name === "QueryCommand") {
      const pk = (input.ExpressionAttributeValues as Record<string, unknown>)[":pk"];
      const items = [...this.table(String(input.TableName)).values()].filter((item) => item.pk === pk);
      return { Items: items.map((item) => ({ ...item })) };
    }
    if (name === "UpdateCommand") {
      const table = this.table(String(input.TableName));
      const key = input.Key as Record<string, unknown>;
      const current = table.get(this.key(key));
      const names = (input.ExpressionAttributeNames as Record<string, string> | undefined) ?? {};
      const values = (input.ExpressionAttributeValues as Record<string, unknown> | undefined) ?? {};
      if (!this.evalCondition(current, input.ConditionExpression as string | undefined, names, values)) {
        const error = new Error("conditional");
        (error as { name: string }).name = "ConditionalCheckFailedException";
        throw error;
      }
      const item = { ...(current ?? key) };
      const setMatch = String(input.UpdateExpression ?? "").match(/SET\s+(.+)$/i);
      if (setMatch) {
        for (const assignment of setMatch[1]!.split(",")) {
          const [rawName, rawValue] = assignment.split("=").map((part) => part.trim());
          if (!rawName || !rawValue) continue;
          const field = rawName.startsWith("#") ? names[rawName] ?? rawName.slice(1) : rawName;
          item[field] = values[rawValue];
        }
      }
      table.set(this.key(item), item);
      return { Attributes: { ...item } };
    }
    if (name === "TransactWriteCommand") {
      for (const entry of (input.TransactItems as Array<Record<string, Record<string, unknown>>>) ?? []) {
        if (entry.Put) {
          const put = entry.Put;
          const item = { ...(put.Item as Record<string, unknown>) };
          const current = this.table(String(put.TableName)).get(this.key(item));
          const names = (put.ExpressionAttributeNames as Record<string, string> | undefined) ?? {};
          const values = (put.ExpressionAttributeValues as Record<string, unknown> | undefined) ?? {};
          if (!this.evalCondition(current, put.ConditionExpression as string | undefined, names, values)) {
            const error = new Error("canceled");
            (error as { name: string }).name = "TransactionCanceledException";
            throw error;
          }
          this.table(String(put.TableName)).set(this.key(item), item);
        } else if (entry.Delete) {
          this.table(String(entry.Delete.TableName)).delete(this.key(entry.Delete.Key as Record<string, unknown>));
        }
      }
      return {};
    }
    throw new Error(`Unexpected command ${name}`);
  }
}

describe("type review production blockers", () => {
  let server: TestServer | undefined;
  const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
  const previousWorker = process.env.ORGANIZER_WORKER_FUNCTION;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
    if (previousWorker === undefined) delete process.env.ORGANIZER_WORKER_FUNCTION;
    else process.env.ORGANIZER_WORKER_FUNCTION = previousWorker;
  });

  it("claims and completes a DynamoDB request when lease fields are stored as null", async () => {
    const fake = new ConditionDynamo();
    const registry = new DynamoRegistry(fake.asDoc(), "entities-registry");
    const request = pendingRequest("req-null");
    await registry.putTypeRequest(request);
    const stored = await registry.getTypeRequest("req-null", true);
    assert.equal(stored?.finalizeOwner ?? null, null);
    assert.equal(await registry.claimTypeRequestFinalize("req-null", "owner-a", 120000), true);
    assert.equal(await registry.claimTypeRequestFinalize("req-null", "owner-b", 120000), false);
    const claimed = await registry.getTypeRequest("req-null", true);
    assert.equal(claimed?.finalizeOwner, "owner-a");
    const approved = { ...claimed!, state: "approved" as const, finalizedAt: new Date().toISOString() };
    assert.equal(await registry.completeTypeRequest(approved, "owner-b"), false);
    assert.equal(await registry.completeTypeRequest(approved, "owner-a"), true);
    assert.equal((await registry.getTypeRequest("req-null", true))?.state, "approved");
    assert.equal((await registry.listPendingTypeRequests()).length, 0);
  });

  it("skips a failed panel member and does not approve a multi-member panel on one vote", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const config = loadConfig({ store: "memory", organizerProvider: "fake", typeReviewPeriodMs: 20, typeReviewDailyLimit: 20 });
    const failing: OrganizerProvider = {
      name: "fail",
      complete: async () => {
        throw new Error("member failed");
      },
    };
    const approving: OrganizerProvider = {
      name: "approve",
      complete: async () => JSON.stringify({ decision: "approve", reason_code: "approved", reason: "ok" }),
    };
    const review = new TypeReviewService(store, config, { panel: [failing, approving] });
    const request = await review.submitCreate({
      name: "vessel",
      description: "A ship or boat used on water",
      client: "tester",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const finalized = await review.finalizeRequest(request.id, { force: false, operator: false });
    assert.equal(finalized?.state, "pending");
    assert.equal(await store.getType("vessel"), null);
    await store.close();
  });

  it("does not run model review inline on Lambda", async () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = "entities-api";
    delete process.env.ORGANIZER_WORKER_FUNCTION;
    server = await startTestServer({ organizer: true, config: { typeReviewPeriodMs: 30 } });
    const created = await callTool(server.url, server.token, "create_type", {
      name: "vessel",
      description: "A ship or boat used on water",
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const got = await callTool(server.url, server.token, "get_type_request", {
      id: (created.parsed as { request: { id: string } }).request.id,
    });
    assert.equal((got.parsed as { request: { state: string } }).request.state, "pending");
    assert.equal(await server.runtime.store.getType("vessel"), null);
  });

  it("leaves a request pending when the type review budget is exhausted", async () => {
    const store = new MemoryStore();
    const config = loadConfig({
      store: "memory",
      organizerProvider: "fake",
      typeReviewPeriodMs: 20,
      typeReviewDailyLimit: 1,
    });
    const review = new TypeReviewService(store, config, {
      panel: [
        { name: "a", complete: async () => JSON.stringify({ decision: "approve", reason_code: "invented", reason: "ok" }) },
        { name: "b", complete: async () => JSON.stringify({ decision: "approve", reason_code: "approved", reason: "ok" }) },
      ],
    });
    const request = await review.submitCreate({
      name: "vessel",
      description: "A ship or boat used on water",
      client: "tester",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const finalized = await review.finalizeDue();
    assert.equal(finalized, 0);
    const current = await store.getTypeRequest(request.id);
    assert.equal(current?.state, "pending");
    assert.equal(current?.reviewAttempts, 0);
    await store.close();
  });

  it("treats an existing alias as a no-op and rejects nonsense aliases without a model", async () => {
    server = await startTestServer({ organizer: true });
    const again = await callTool(server.url, server.token, "add_type_alias", { type: "people", alias: "person" });
    assert.equal(again.result?.isError, undefined);
    assert.equal((again.parsed as { status: string }).status, "alias_added");
    const nonsense = await callTool(server.url, server.token, "add_type_alias", { type: "people", alias: "asdfgh" });
    assert.equal((nonsense.parsed as { code: string }).code, "nonsense");
  });

  it("allows resubmitting a review_failed name with the same description", async () => {
    server = await startTestServer({ config: { typeReviewPeriodMs: 5000 } });
    await server.runtime.store.putTypeRequest({
      ...pendingRequest("failed-1"),
      state: "rejected",
      rejectCode: "review_failed",
      rejectReason: "Type review failed after retries. Submit the request again later.",
      finalizedAt: new Date().toISOString(),
    });
    const created = await callTool(server.url, server.token, "create_type", {
      name: "vessel",
      description: "A ship or boat used on water",
    });
    assert.equal((created.parsed as { status: string }).status, "pending");
  });

  it("matches pending create requests by name and ignores pending renames", async () => {
    const store = new MemoryStore();
    await store.putTypeRequest({
      ...pendingRequest("rename-1"),
      kind: "rename",
      name: "vessel",
      fromName: "peple",
    });
    assert.equal(await store.findPendingTypeRequestByName("vessel"), null);
    await store.close();
  });
});
