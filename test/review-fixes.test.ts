import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { isTemperatureRejected } from "../src/organizer/providers.ts";
import { bulkFailures } from "../src/store/opensearch.ts";
import { MemoryStore } from "../src/store/memory.ts";
import { hashKey } from "../src/auth.ts";
import { startTestServer, callTool, type TestServer } from "./helpers.ts";

describe("review fixes", () => {
  it("looks up a key by hash without listing every key", async () => {
    const store = new MemoryStore();
    await store.putKey({
      name: "agent",
      hash: hashKey("ent_secret"),
      createdAt: new Date().toISOString(),
      revokedAt: null,
    });
    const found = await store.findKeyByHash(hashKey("ent_secret"));
    assert.equal(found?.name, "agent");
    assert.equal(await store.hasActiveKeys(), true);
    await store.close();
  });

  it("rejects a registry table outside the deployment prefix", () => {
    const previous = process.env.REGISTRY_TABLE;
    process.env.REGISTRY_TABLE = "other-registry";
    process.env.RESOURCE_PREFIX = "entities";
    try {
      assert.throws(() => loadConfig(), /RESOURCE_PREFIX/);
    } finally {
      if (previous === undefined) delete process.env.REGISTRY_TABLE;
      else process.env.REGISTRY_TABLE = previous;
      delete process.env.RESOURCE_PREFIX;
    }
  });

  it("detects a Bedrock temperature ValidationException", () => {
    const error = Object.assign(new Error("This model doesn't support the temperature field"), {
      name: "ValidationException",
    });
    assert.equal(isTemperatureRejected(error), true);
    assert.equal(isTemperatureRejected(new Error("nope")), false);
  });

  it("separates retryable and fatal OpenSearch bulk item failures", () => {
    const lines = [
      JSON.stringify({ index: { _id: "one" } }),
      JSON.stringify({ id: "one" }),
      JSON.stringify({ index: { _id: "two" } }),
      JSON.stringify({ id: "two" }),
      JSON.stringify({ index: { _id: "three" } }),
      JSON.stringify({ id: "three" }),
    ];
    const result = bulkFailures(
      {
        items: [
          { index: { status: 201 } },
          { index: { status: 429 } },
          { index: { status: 400 } },
        ],
      },
      lines,
    );
    assert.deepEqual(result.retryable, [lines[2], lines[3]]);
    assert.deepEqual(result.fatal, [lines[4], lines[5]]);
    assert.equal(result.missingIndex, false);
  });

  it("enforces the organizer daily limit with an atomic counter", async () => {
    const store = new MemoryStore();
    assert.equal(await store.consumeOrganizerBudget("2026-12-27", 1), true);
    assert.equal(await store.consumeOrganizerBudget("2026-12-27", 1), false);
    await store.close();
  });

  it("filters search pages by time range before pagination", async () => {
    const server: TestServer = await startTestServer();
    try {
      await callTool(server.url, server.token, "store_entities", {
        type: "people",
        records: [
          { id: "old", content: "range person old", observed_at: "2020-01-01T00:00:00.000Z" },
          { id: "new", content: "range person new", observed_at: "2026-01-01T00:00:00.000Z" },
        ],
      });
      const page = await callTool(server.url, server.token, "search_entities", {
        query: "range",
        type: "people",
        limit: 1,
        from: "2025-01-01T00:00:00.000Z",
      });
      const results = (page.parsed as { results: Array<{ id: string }> }).results;
      assert.equal(results.length, 1);
      assert.equal(results[0]?.id, "new");
    } finally {
      await server.close();
    }
  });

  it("restores pre-merge facts when a merge is reversed", async () => {
    const server = await startTestServer({ organizer: true });
    try {
      await callTool(server.url, server.token, "store_entities", {
        type: "people",
        records: [{ id: "keep", content: "Morgan Lee role: clerk", observed_at: "2020-01-01T00:00:00.000Z" }],
      });
      await callTool(server.url, server.token, "store_entities", {
        type: "people",
        records: [{ id: "dup", content: "Morgan Lee role: analyst", observed_at: "2026-01-01T00:00:00.000Z" }],
      });
      for (let i = 0; i < 40; i += 1) {
        const got = await callTool(server.url, server.token, "get_entity", { id: "dup" });
        const status = (got.parsed as { record?: { organization_status?: string } }).record?.organization_status;
        if (status === "organized" || status === "merged") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const before = await server.runtime.store.getEntity("keep");
      await callTool(server.url, server.token, "unmerge_entity", { id: "dup" });
      const keep = await server.runtime.store.getEntity("keep");
      const dup = await server.runtime.store.getEntity("dup");
      assert.equal(dup?.mergedInto ?? null, null);
      assert.equal(keep?.mergedFrom?.length ?? 0, 0);
      const keepRole = keep?.organized?.facts.find((fact) => fact.key === "role")?.value;
      assert.equal(keepRole, before?.preMerge?.organized?.facts.find((fact) => fact.key === "role")?.value ?? "clerk");
    } finally {
      await server.close();
    }
  });
});
