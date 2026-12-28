import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { API_ROUTES, matchRoute } from "../src/api/routes.ts";
import { buildOpenApiSpec } from "../src/api/openapi.ts";
import { callTool, startTestServer, type TestServer } from "./helpers.ts";

async function api(
  server: TestServer,
  path: string,
  options: { method?: string; token?: string | null; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed, text, headers: response.headers };
}

describe("entities api", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("serves a public OpenAPI spec and docs page with no stored data", async () => {
    server = await startTestServer();
    await api(server, "/v1/records", {
      method: "POST",
      token: server.token,
      body: { type: "people", id: "secret-record", content: "Hidden Person" },
    });
    const spec = await api(server, "/v1/openapi.json");
    const docs = await api(server, "/v1/docs");
    const index = await api(server, "/v1");
    assert.equal(spec.status, 200);
    assert.equal(docs.status, 200);
    assert.equal(index.status, 200);
    assert.equal((spec.body as { openapi: string }).openapi, "3.1.0");
    assert.equal(spec.text.includes("Hidden Person"), false);
    assert.equal(docs.text.includes("Hidden Person"), false);
    assert.equal(spec.text.includes("secret-record"), false);
    assert.match(docs.text, /Entities API/);
  });

  it("lists every implemented route in the OpenAPI spec", () => {
    const spec = buildOpenApiSpec();
    for (const route of API_ROUTES) {
      const pathItem = spec.paths[route.path] as Record<string, unknown> | undefined;
      assert.ok(pathItem, `${route.path} is missing from the spec`);
      const operation = pathItem[route.method.toLowerCase()] as Record<string, unknown> | undefined;
      assert.ok(operation, `${route.method} ${route.path} is missing from the spec`);
      assert.ok(operation.responses, `${route.method} ${route.path} is missing responses`);
      assert.ok(matchRoute(route.method, route.path.replace("{id}", "abc").replace("{type}", "people")));
    }
    const store = (spec.paths["/v1/records"] as Record<string, { responses?: Record<string, unknown>; requestBody?: unknown }>).post;
    assert.ok(store?.requestBody);
    assert.ok(store?.responses?.["201"]);
    const propose = (spec.paths["/v1/types"] as Record<string, { responses?: Record<string, unknown> }>).post;
    assert.ok(propose?.responses?.["202"]);
    const list = (spec.paths["/v1/records"] as Record<string, { parameters?: Array<{ name: string }> }>).get;
    const names = (list?.parameters ?? []).map((item) => item.name);
    for (const name of ["type", "limit", "cursor", "from", "to"]) {
      assert.ok(names.includes(name), `${name} is missing from GET /v1/records`);
    }
  });

  it("rejects unauthenticated API requests and keeps MCP error bodies unchanged", async () => {
    server = await startTestServer();
    const denied = await api(server, "/v1/types");
    assert.equal(denied.status, 401);
    assert.equal((denied.body as { error: { code: string } }).error.code, "unauthorized");
    const mcp = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(mcp.status, 401);
    assert.deepEqual(await mcp.json(), { error: "unauthorized" });
  });

  it("applies origin secret, request size, and rate limits", async () => {
    server = await startTestServer({ originSecret: "shared-origin", config: { rateLimitPerMinute: 2, maxRequestBytes: 64 } });
    const missingOrigin = await api(server, "/v1/types", { token: server.token });
    assert.equal(missingOrigin.status, 403);

    const headers = { "x-origin-secret": "shared-origin" };
    const first = await api(server, "/v1/me", { token: server.token, headers });
    const second = await api(server, "/v1/me", { token: server.token, headers });
    const limited = await api(server, "/v1/me", { token: server.token, headers });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get("retry-after"));

    server.close();
    server = await startTestServer({ config: { maxRequestBytes: 32 } });
    const tooLarge = await fetch(`http://127.0.0.1:${server.port}/v1/records`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${server.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "people", content: "x".repeat(200) }),
    });
    assert.equal(tooLarge.status, 413);
    const body = (await tooLarge.json()) as { error: { code: string } };
    assert.equal(body.error.code, "request_too_large");
  });

  it("stores, lists, searches, updates, and deletes records", async () => {
    server = await startTestServer();
    const stored = await api(server, "/v1/records", {
      method: "POST",
      token: server.token,
      body: {
        type: "people",
        records: [
          { id: "ada", content: "Ada Lovelace", observed_at: "2020-01-01T00:00:00.000Z" },
          { id: "alan", content: "Alan Turing", observed_at: "2024-01-01T00:00:00.000Z" },
        ],
      },
    });
    assert.equal(stored.status, 201);
    assert.equal((stored.body as { status: string }).status, "stored");

    const listed = await api(server, "/v1/records?type=people&limit=1", { token: server.token });
    assert.equal(listed.status, 200);
    const listBody = listed.body as { records: Array<{ id: string }>; next_cursor: string | null };
    assert.equal(listBody.records.length, 1);
    assert.ok(listBody.next_cursor);
    const page2 = await api(server, `/v1/records?type=people&limit=1&cursor=${encodeURIComponent(listBody.next_cursor!)}`, {
      token: server.token,
    });
    assert.equal((page2.body as { records: Array<{ id: string }> }).records.length, 1);
    assert.notEqual(listBody.records[0]?.id, (page2.body as { records: Array<{ id: string }> }).records[0]?.id);

    const timed = await api(server, "/v1/records?type=people&from=2023-01-01T00:00:00.000Z", { token: server.token });
    assert.deepEqual(
      (timed.body as { records: Array<{ id: string }> }).records.map((record) => record.id),
      ["alan"],
    );

    const searched = await api(server, "/v1/search?query=turing&type=people", { token: server.token });
    assert.equal((searched.body as { results: Array<{ id: string }> }).results[0]?.id, "alan");

    const got = await api(server, "/v1/records/ada", { token: server.token });
    assert.equal(got.status, 200);
    assert.equal((got.body as { record: { id: string } }).record.id, "ada");

    const updated = await api(server, "/v1/records/ada", {
      method: "PATCH",
      token: server.token,
      body: { content: "Ada Lovelace, mathematician" },
    });
    assert.equal(updated.status, 200);

    const history = await api(server, "/v1/records/ada/history", { token: server.token });
    assert.equal(history.status, 200);
    assert.ok(((history.body as { versions: unknown[] }).versions.length) >= 1);

    const missing = await api(server, "/v1/records/missing", { token: server.token });
    assert.equal(missing.status, 404);

    const deleted = await api(server, "/v1/records/alan", { method: "DELETE", token: server.token });
    assert.equal(deleted.status, 200);
  });

  it("negotiates unknown types and reports conflicts", async () => {
    server = await startTestServer();
    const negotiated = await api(server, "/v1/records", {
      method: "POST",
      token: server.token,
      body: { type: "human", content: "Ada Lovelace" },
    });
    assert.equal(negotiated.status, 409);
    assert.equal((negotiated.body as { error: { code: string } }).error.code, "type_negotiation_required");

    await api(server, "/v1/records", {
      method: "POST",
      token: server.token,
      body: { type: "people", id: "ada", content: "Ada Lovelace" },
    });
    const conflict = await api(server, "/v1/records", {
      method: "POST",
      token: server.token,
      body: { type: "people", id: "ada", content: "Again" },
    });
    assert.equal(conflict.status, 409);
    assert.equal((conflict.body as { error: { code: string } }).error.code, "id_exists");
  });

  it("covers batch get, batch delete, types, stats, related, ask, unmerge, and me", async () => {
    server = await startTestServer({ organizer: true });
    await api(server, "/v1/records", {
      method: "POST",
      token: server.token,
      body: { type: "people", id: "ada", content: { name: "Ada Lovelace", mobile: "082 555 0101" } },
    });
    await api(server, "/v1/records", {
      method: "POST",
      token: server.token,
      body: { type: "people", id: "ada-2", content: { name: "Ada Lovelace", mobile: "082 555 0101" } },
    });

    const batchGet = await api(server, "/v1/batch/records/get", {
      method: "POST",
      token: server.token,
      body: { ids: ["ada", "missing"] },
    });
    assert.equal(batchGet.status, 200);
    const got = batchGet.body as { records: Array<{ id: string; status: string }> };
    assert.equal(got.records[0]?.status, "ok");
    assert.equal(got.records[1]?.status, "not_found");

    const types = await api(server, "/v1/types", { token: server.token });
    assert.ok(((types.body as { types: unknown[] }).types.length) >= 1);

    const created = await api(server, "/v1/types", {
      method: "POST",
      token: server.token,
      body: { name: "vessel", description: "A ship or boat used on water" },
    });
    assert.equal(created.status, 202);
    assert.equal((created.body as { status: string }).status, "pending");

    const renamed = await api(server, "/v1/types/people/rename", {
      method: "POST",
      token: server.token,
      body: { to: "persons", reason: "Prefer a different plural spelling" },
    });
    assert.equal(renamed.status, 400);

    const aliased = await api(server, "/v1/types/people/aliases", {
      method: "POST",
      token: server.token,
      body: { alias: "human" },
    });
    assert.equal(aliased.status, 200);

    const stats = await api(server, "/v1/stats", { token: server.token });
    assert.equal(stats.status, 200);
    assert.equal(typeof (stats.body as { record_count: number }).record_count, "number");

    const me = await api(server, "/v1/me", { token: server.token });
    assert.equal((me.body as { key: { name: string } }).key.name, "tester");

    const related = await api(server, "/v1/records/ada/related", { token: server.token });
    assert.equal(related.status, 200);

    const ask = await api(server, "/v1/ask", {
      method: "POST",
      token: server.token,
      body: { question: "Who is Ada?", query: "Ada" },
    });
    assert.equal(ask.status, 200);

    const unmerge = await api(server, "/v1/records/ada/unmerge", { method: "POST", token: server.token });
    assert.ok([200, 400, 404].includes(unmerge.status));

    const batchDelete = await api(server, "/v1/batch/records/delete", {
      method: "POST",
      token: server.token,
      body: { ids: ["ada-2"] },
    });
    assert.equal(batchDelete.status, 200);
  });

  it("exposes the new list, batch, history, stats, and client tools over MCP", async () => {
    server = await startTestServer();
    await callTool(server.url, server.token, "store_entities", {
      type: "people",
      records: [
        { id: "ada", content: "Ada Lovelace" },
        { id: "alan", content: "Alan Turing" },
      ],
    });
    const listed = await callTool(server.url, server.token, "list_entities", { type: "people", limit: 1 });
    assert.equal((listed.parsed as { records: unknown[] }).records.length, 1);
    const batch = await callTool(server.url, server.token, "get_entities", { ids: ["ada", "alan"] });
    assert.equal((batch.parsed as { records: unknown[] }).records.length, 2);
    const stats = await callTool(server.url, server.token, "get_store_stats", {});
    assert.equal((stats.parsed as { record_count: number }).record_count, 2);
    const me = await callTool(server.url, server.token, "describe_client", {});
    assert.equal((me.parsed as { key: { name: string } }).key.name, "tester");
    await callTool(server.url, server.token, "update_entity", { id: "ada", content: "Ada Lovelace, mathematician" });
    const history = await callTool(server.url, server.token, "get_entity_history", { id: "ada" });
    assert.ok(((history.parsed as { versions: unknown[] }).versions.length) >= 1);
    const deleted = await callTool(server.url, server.token, "delete_entities", { ids: ["alan"] });
    assert.equal((deleted.parsed as { results: Array<{ status: string }> }).results[0]?.status, "deleted");
    const badCursor = Buffer.from("{}", "utf8").toString("base64url");
    const listedBad = await callTool(server.url, server.token, "list_entities", { type: "people", cursor: badCursor });
    assert.equal(listedBad.result?.isError, true);
    assert.equal((listedBad.parsed as { code: string }).code, "invalid_cursor");
  });

  it("rejects invalid cursors, malformed paths, and wrong methods", async () => {
    server = await startTestServer();
    await api(server, "/v1/records", {
      method: "POST",
      token: server.token,
      body: { type: "people", id: "ada", content: "Ada Lovelace" },
    });

    for (const cursor of ["{}", "[]", "\"abc\"", "null", "{\"offset\":1}", "{\"id\":5}"]) {
      const encoded = Buffer.from(cursor, "utf8").toString("base64url");
      const listed = await api(server, `/v1/records?type=people&cursor=${encoded}`, { token: server.token });
      assert.equal(listed.status, 400, cursor);
      assert.equal((listed.body as { error: { code: string } }).error.code, "invalid_cursor");
    }

    const malformed = await api(server, "/v1/records/%E0%A4%A", { token: server.token });
    assert.equal(malformed.status, 400);
    assert.equal((malformed.body as { error: { code: string } }).error.code, "invalid_path");

    const wrong = await api(server, "/v1/me", { method: "POST", token: server.token, body: {} });
    assert.equal(wrong.status, 405);
    assert.match(wrong.headers.get("allow") ?? "", /GET/);
    assert.match(wrong.headers.get("allow") ?? "", /HEAD/);
  });

  it("reads, updates, and deletes records whose ids are get or delete", async () => {
    server = await startTestServer();
    for (const id of ["get", "delete"]) {
      const stored = await api(server, "/v1/records", {
        method: "POST",
        token: server.token,
        body: { type: "people", id, content: `Record ${id}` },
      });
      assert.equal(stored.status, 201);
      const got = await api(server, `/v1/records/${id}`, { token: server.token });
      assert.equal(got.status, 200);
      assert.equal((got.body as { record: { id: string } }).record.id, id);
      const updated = await api(server, `/v1/records/${id}`, {
        method: "PATCH",
        token: server.token,
        body: { content: `Updated ${id}` },
      });
      assert.equal(updated.status, 200);
      const deleted = await api(server, `/v1/records/${id}`, { method: "DELETE", token: server.token });
      assert.equal(deleted.status, 200);
    }
  });

  it("supports HEAD on public and authenticated GET routes", async () => {
    server = await startTestServer();
    const docs = await fetch(`http://127.0.0.1:${server.port}/v1/docs`, { method: "HEAD" });
    const spec = await fetch(`http://127.0.0.1:${server.port}/v1/openapi.json`, { method: "HEAD" });
    const me = await fetch(`http://127.0.0.1:${server.port}/v1/me`, {
      method: "HEAD",
      headers: { authorization: `Bearer ${server.token}` },
    });
    assert.equal(docs.status, 200);
    assert.equal(spec.status, 200);
    assert.equal(me.status, 200);
    assert.equal(await docs.text(), "");
    assert.equal(await me.text(), "");
  });
});
