import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { callTool, startTestServer, type TestServer } from "./helpers.ts";

describe("entities", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("negotiates an unknown type and stores nothing", async () => {
    server = await startTestServer();
    const response = await callTool(server.url, server.token, "store_entities", {
      type: "human",
      records: [{ content: "Ada Lovelace" }, { content: "Alan Turing" }],
    });
    assert.equal(response.status, 200);
    const parsed = response.parsed as {
      status: string;
      stored: boolean;
      types: Array<{ name: string; count: number }>;
      close_matches: Array<{ name: string }>;
    };
    assert.equal(parsed.status, "type_negotiation_required");
    assert.equal(parsed.stored, false);
    assert.ok(parsed.types.some((type) => type.name === "people"));
    assert.ok(parsed.types.every((type) => typeof type.count === "number"));
    const search = await callTool(server.url, server.token, "search_entities", { query: "Ada" });
    assert.equal((search.parsed as { results: unknown[] }).results.length, 0);
  });

  it("stores a batch after the client picks an existing type and remembers an alias", async () => {
    server = await startTestServer();
    const stored = await callTool(server.url, server.token, "store_entities", {
      type: "people",
      remember_alias: "human",
      records: [
        { id: "ada", content: "Ada Lovelace, mathematician" },
        { id: "alan", content: { name: "Alan Turing", field: "computing" } },
      ],
    });
    const parsed = stored.parsed as { status: string; count: number; type: string };
    assert.equal(parsed.status, "stored");
    assert.equal(parsed.count, 2);
    assert.equal(parsed.type, "people");

    const viaAlias = await callTool(server.url, server.token, "store_entities", {
      type: "Human",
      records: [{ id: "grace", content: "Grace Hopper" }],
    });
    assert.equal((viaAlias.parsed as { status: string }).status, "stored");

    const search = await callTool(server.url, server.token, "search_entities", { query: "turing", type: "human" });
    const searchParsed = search.parsed as {
      results: Array<{ id: string }>;
      types: Array<{ name: string; count: number; aliases: string[] }>;
    };
    assert.equal(searchParsed.results[0]?.id, "alan");
    const people = searchParsed.types.find((type) => type.name === "people");
    assert.equal(people?.count, 3);
    assert.ok(people?.aliases.includes("human"));
  });

  it("creates a new type only when asked deliberately", async () => {
    server = await startTestServer();
    const created = await callTool(server.url, server.token, "store_entities", {
      type: "vessel",
      create_type: true,
      type_description: "A ship or boat used on water",
      records: [{ content: "The Beagle" }],
    });
    const parsed = created.parsed as { status: string; stored: boolean; code: string };
    assert.equal(parsed.status, "type_pending");
    assert.equal(parsed.stored, false);
    assert.equal(parsed.code, "type_pending");
    const types = await callTool(server.url, server.token, "list_types", {});
    const listed = types.parsed as { types: Array<{ name: string }>; pending_requests: Array<{ name: string }> };
    assert.equal(listed.types.some((type) => type.name === "vessel"), false);
    assert.ok(listed.pending_requests.some((request) => request.name === "vessel"));
  });

  it("keeps a batch atomic when one record is invalid", async () => {
    server = await startTestServer();
    const tooBig = "x".repeat(70000);
    const response = await callTool(server.url, server.token, "store_entities", {
      type: "people",
      records: [{ id: "ok", content: "fine" }, { id: "big", content: tooBig }],
    });
    assert.equal(response.result?.isError, true);
    const got = await callTool(server.url, server.token, "get_entity", { id: "ok" });
    assert.equal((got.parsed as { status: string }).status, "not_found");
  });

  it("returns the type list on get and search", async () => {
    server = await startTestServer();
    await callTool(server.url, server.token, "store_entities", {
      type: "product",
      records: [{ id: "widget", content: "A brass widget" }],
    });
    const got = await callTool(server.url, server.token, "get_entity", { id: "widget" });
    const gotParsed = got.parsed as { record: { id: string }; types: Array<{ name: string; count: number }> };
    assert.equal(gotParsed.record.id, "widget");
    assert.ok(gotParsed.types.some((type) => type.name === "product" && type.count === 1));

    const search = await callTool(server.url, server.token, "search_entities", { query: "brass" });
    const searchParsed = search.parsed as { results: unknown[]; types: unknown[] };
    assert.equal(searchParsed.results.length, 1);
    assert.ok(Array.isArray(searchParsed.types) && searchParsed.types.length > 0);
  });

  it("normalizes type names so duplicates are not created by accident", async () => {
    server = await startTestServer();
    const duplicate = await callTool(server.url, server.token, "create_type", {
      name: " People ",
      description: "A person already stored as people",
    });
    assert.equal(duplicate.result?.isError, true);
    const stored = await callTool(server.url, server.token, "store_entities", {
      type: "PEOPLE",
      records: [{ content: "Normalized write" }],
    });
    assert.equal((stored.parsed as { type: string }).type, "people");
  });

  it("works with an MCP client that sends Authorization Bearer", async () => {
    server = await startTestServer();
    const client = new Client({ name: "bearer-client", version: "0.0.1" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      authProvider: { token: async () => server!.token },
    });
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "add_type_alias",
      "ask_entities",
      "create_type",
      "delete_entities",
      "delete_entity",
      "describe_client",
      "get_entities",
      "get_entity",
      "get_entity_history",
      "get_related_entities",
      "get_store_stats",
      "get_type_request",
      "list_entities",
      "list_type_requests",
      "list_types",
      "rename_type",
      "search_entities",
      "store_entities",
      "unmerge_entity",
      "update_entity",
    ]);
    const result = await client.callTool({
      name: "store_entities",
      arguments: { type: "organization", records: [{ content: "Analytical Engine Co" }] },
    });
    const text = Array.isArray(result.content) ? result.content[0] : undefined;
    assert.ok(text && "text" in text && String(text.text).includes("stored"));
    await client.close();
  });

  it("shares one database across authorized clients", async () => {
    server = await startTestServer({ extraClients: ["agent-a", "agent-b"] });
    const stored = await callTool(server.url, server.tokens["agent-a"]!, "store_entities", {
      type: "people",
      records: [{ id: "shared-ada", content: "Ada Lovelace wrote notes for the Analytical Engine" }],
    });
    const storedParsed = stored.parsed as { status: string; records: Array<{ created_by: string }> };
    assert.equal(storedParsed.status, "stored");
    assert.equal(storedParsed.records[0]?.created_by, "agent-a");

    const got = await callTool(server.url, server.tokens["agent-b"]!, "get_entity", { id: "shared-ada" });
    const gotParsed = got.parsed as { status: string; record: { id: string; created_by: string; content: string } };
    assert.equal(gotParsed.status, "ok");
    assert.equal(gotParsed.record.id, "shared-ada");
    assert.equal(gotParsed.record.created_by, "agent-a");
    assert.match(gotParsed.record.content, /Analytical Engine/);

    const search = await callTool(server.url, server.tokens["agent-b"]!, "search_entities", {
      query: "Analytical Engine",
      type: "people",
    });
    const searchParsed = search.parsed as { results: Array<{ id: string }> };
    assert.equal(searchParsed.results[0]?.id, "shared-ada");
  });
});
