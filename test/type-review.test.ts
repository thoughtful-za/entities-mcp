import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { TypeReviewService } from "../src/type-review.ts";
import { callTool, startTestServer, type TestServer } from "./helpers.ts";

async function api(
  server: TestServer,
  path: string,
  options: { method?: string; token?: string | null; body?: unknown } = {},
) {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("type request review", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("keeps a proposed type pending and creates no storage until approval", async () => {
    server = await startTestServer({ config: { typeReviewPeriodMs: 120 } });
    const created = await callTool(server.url, server.token, "create_type", {
      name: "vessel",
      description: "A ship or boat used on water",
    });
    const parsed = created.parsed as { status: string; request: { id: string; state: string; review_ends_at: string } };
    assert.equal(parsed.status, "pending");
    assert.equal(parsed.request.state, "pending");
    assert.ok(parsed.request.review_ends_at);
    assert.equal(await server.runtime.store.getType("vessel"), null);

    const listed = await callTool(server.url, server.token, "list_types", {});
    const types = listed.parsed as { types: Array<{ name: string }>; pending_requests: Array<{ name: string }> };
    assert.equal(types.types.some((type) => type.name === "vessel"), false);
    assert.ok(types.pending_requests.some((request) => request.name === "vessel"));

    await sleep(180);
    const got = await callTool(server.url, server.token, "get_type_request", { id: parsed.request.id });
    assert.equal((got.parsed as { request: { state: string } }).request.state, "approved");
    assert.ok(await server.runtime.store.getType("vessel"));
  });

  it("rejects duplicate, near-duplicate, unnecessary, and nonsense names immediately", async () => {
    server = await startTestServer();
    const duplicate = await callTool(server.url, server.token, "create_type", {
      name: "people",
      description: "A person already stored as people",
    });
    assert.equal(duplicate.result?.isError, true);
    assert.equal((duplicate.parsed as { code: string }).code, "duplicate");

    const near = await callTool(server.url, server.token, "create_type", {
      name: "peoples",
      description: "A plural spelling of the people type",
    });
    assert.equal((near.parsed as { code: string }).code, "near_duplicate");

    const unnecessary = await callTool(server.url, server.token, "create_type", {
      name: "people-email",
      description: "Email addresses that belong to people",
    });
    assert.equal((unnecessary.parsed as { code: string }).code, "unnecessary");

    const nonsense = await callTool(server.url, server.token, "create_type", {
      name: "asdfgh",
      description: "A random placeholder name for testing",
    });
    assert.equal((nonsense.parsed as { code: string }).code, "nonsense");

    const description = await callTool(server.url, server.token, "create_type", {
      name: "vessel",
      description: "ship",
    });
    assert.equal((description.parsed as { code: string }).code, "invalid_description");
  });

  it("returns the existing pending request for the same name and enforces the per-key limit", async () => {
    server = await startTestServer({ extraClients: ["other"], config: { typeRequestLimitPerKey: 2, typeReviewPeriodMs: 5000 } });
    const first = await callTool(server.url, server.token, "create_type", {
      name: "vessel",
      description: "A ship or boat used on water",
    });
    const again = await callTool(server.url, server.token, "create_type", {
      name: "vessel",
      description: "A ship or boat used on water",
    });
    assert.equal(
      (first.parsed as { request: { id: string } }).request.id,
      (again.parsed as { request: { id: string } }).request.id,
    );

    await callTool(server.url, server.token, "create_type", {
      name: "harbor",
      description: "A sheltered port where vessels dock",
    });
    const limited = await callTool(server.url, server.token, "create_type", {
      name: "lighthouse",
      description: "A tower with a light that guides vessels",
    });
    assert.equal(limited.result?.isError, true);
    assert.equal((limited.parsed as { code: string }).code, "type_request_limit");
  });

  it("does not store records when create_type is used on a write", async () => {
    server = await startTestServer();
    const stored = await api(server, "/v1/records", {
      method: "POST",
      token: server.token,
      body: {
        type: "vessel",
        create_type: true,
        type_description: "A ship or boat used on water",
        content: "The Beagle",
        id: "beagle",
      },
    });
    assert.equal(stored.status, 409);
    assert.equal((stored.body as { error: { code: string } }).error.code, "type_pending");
    const got = await callTool(server.url, server.token, "get_entity", { id: "beagle" });
    assert.equal((got.parsed as { status: string }).status, "not_found");
  });

  it("finalizes a due request only once under concurrency", async () => {
    server = await startTestServer({ config: { typeReviewPeriodMs: 40 } });
    const created = await callTool(server.url, server.token, "create_type", {
      name: "vessel",
      description: "A ship or boat used on water",
    });
    const id = (created.parsed as { request: { id: string } }).request.id;
    await sleep(80);
    const review = new TypeReviewService(server.runtime.store, server.runtime.config);
    await Promise.all([review.finalizeDue(), review.finalizeDue(), review.getRequest(id)]);
    const request = await server.runtime.store.getTypeRequest(id);
    assert.equal(request?.state, "approved");
    const types = await server.runtime.store.listTypes();
    assert.equal(types.filter((type) => type.name === "vessel").length, 1);
  });

  it("rejects a rename of a correct name and requires a reason", async () => {
    server = await startTestServer();
    const missing = await api(server, "/v1/types/people/rename", {
      method: "POST",
      token: server.token,
      body: { to: "persons" },
    });
    assert.equal(missing.status, 400);

    const cosmetic = await callTool(server.url, server.token, "rename_type", {
      from: "people",
      to: "persons",
      reason: "Prefer the plural persons instead of people",
    });
    assert.equal(cosmetic.result?.isError, true);
    assert.equal((cosmetic.parsed as { code: string }).code, "rename_rejected");
  });

  it("rejects client renames without a model unless an operator approves", async () => {
    server = await startTestServer({ config: { typeReviewPeriodMs: 50 } });
    await server.runtime.store.createType({ name: "peple", description: "A misspelled person type" });
    const proposed = await callTool(server.url, server.token, "rename_type", {
      from: "peple",
      to: "crew",
      reason: "The current name is misspelled and misleading",
    });
    assert.equal((proposed.parsed as { status: string }).status, "pending");
    await sleep(120);
    const got = await callTool(server.url, server.token, "get_type_request", {
      id: (proposed.parsed as { request: { id: string } }).request.id,
    });
    const request = (got.parsed as { request: { state: string; reject_code: string } }).request;
    assert.equal(request.state, "rejected");
    assert.equal(request.reject_code, "rename_requires_review");
    assert.ok(await server.runtime.store.getType("peple"));

    const again = await callTool(server.url, server.token, "rename_type", {
      from: "peple",
      to: "crew",
      reason: "The current name is misspelled and misleading",
    });
    assert.equal((again.parsed as { code: string }).code, "type_rejected");

    const pending = await callTool(server.url, server.token, "rename_type", {
      from: "peple",
      to: "crew",
      reason: "The stored name is a typo for the crew type",
    });
    const review = new TypeReviewService(server.runtime.store, server.runtime.config);
    const approved = await review.operatorApprove((pending.parsed as { request: { id: string } }).request.id);
    assert.equal(approved.state, "approved");
    assert.equal(await server.runtime.store.getType("peple"), null);
    assert.ok(await server.runtime.store.getType("crew"));
  });

  it("allows only one pending rename per type", async () => {
    server = await startTestServer({ config: { typeReviewPeriodMs: 5000 } });
    await server.runtime.store.createType({ name: "peple", description: "A misspelled person type" });
    const first = await callTool(server.url, server.token, "rename_type", {
      from: "peple",
      to: "crew",
      reason: "The current name is misspelled and misleading",
    });
    assert.equal((first.parsed as { status: string }).status, "pending");
    const second = await callTool(server.url, server.token, "rename_type", {
      from: "peple",
      to: "sailor",
      reason: "The current name is misspelled and misleading",
    });
    assert.equal(second.result?.isError, true);
    assert.equal((second.parsed as { code: string }).code, "rename_pending");
  });

  it("approves a clearly misspelled rename when a model is configured", async () => {
    server = await startTestServer({ organizer: true, config: { typeReviewPeriodMs: 50 } });
    await server.runtime.store.createType({ name: "peple", description: "A misspelled person type" });
    const proposed = await callTool(server.url, server.token, "rename_type", {
      from: "peple",
      to: "sailor",
      reason: "The current name is misspelled and should be corrected",
    });
    await sleep(150);
    const got = await callTool(server.url, server.token, "get_type_request", {
      id: (proposed.parsed as { request: { id: string } }).request.id,
    });
    assert.equal((got.parsed as { request: { state: string } }).request.state, "approved");
    assert.equal(await server.runtime.store.getType("peple"), null);
    assert.ok(await server.runtime.store.resolveType("sailor"));
  });

  it("rejects nonsense and conflicting aliases", async () => {
    server = await startTestServer();
    const nonsense = await callTool(server.url, server.token, "add_type_alias", { type: "people", alias: "asdfgh" });
    assert.equal(nonsense.result?.isError, true);
    assert.equal((nonsense.parsed as { code: string }).code, "nonsense");

    const conflict = await callTool(server.url, server.token, "add_type_alias", { type: "people", alias: "product" });
    assert.equal(conflict.result?.isError, true);
    assert.ok(["duplicate", "near_duplicate"].includes((conflict.parsed as { code: string }).code));
  });

  it("lists type requests over REST", async () => {
    server = await startTestServer({ config: { typeReviewPeriodMs: 5000 } });
    const created = await api(server, "/v1/types", {
      method: "POST",
      token: server.token,
      body: { name: "vessel", description: "A ship or boat used on water" },
    });
    assert.equal(created.status, 202);
    const id = (created.body as { request: { id: string } }).request.id;
    const listed = await api(server, "/v1/type-requests?state=pending", { token: server.token });
    assert.equal(listed.status, 200);
    assert.ok((listed.body as { requests: Array<{ id: string }> }).requests.some((request) => request.id === id));
    const got = await api(server, `/v1/type-requests/${id}`, { token: server.token });
    assert.equal(got.status, 200);
    assert.equal((got.body as { request: { name: string } }).request.name, "vessel");
  });
});
