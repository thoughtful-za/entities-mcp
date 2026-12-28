import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { deterministicRenameCheck } from "../src/type-checks.ts";
import { MemoryStore } from "../src/store/memory.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { resetTypeReviewInvokeThrottle, setTypeReviewWorkerInvoker, TypeReviewService } from "../src/type-review.ts";
import type { TypeRequest } from "../src/types.ts";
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
    server = await startTestServer({ organizer: true, config: { typeReviewPeriodMs: 120 } });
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
    server = await startTestServer({ organizer: true, config: { typeReviewPeriodMs: 40 } });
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

  it("does not write to the store when review passes run without a model", async () => {
    const store = new MemoryStore();
    const config = loadConfig({ store: "memory", typeReviewPeriodMs: 20 });
    const review = new TypeReviewService(store, config);
    const request = await review.submitCreate({
      name: "vessel",
      description: "A ship or boat used on water",
      client: "tester",
    });
    await sleep(40);

    let writes = 0;
    const claim = store.claimTypeRequestFinalize.bind(store);
    const complete = store.completeTypeRequest.bind(store);
    const put = store.putTypeRequest.bind(store);
    store.claimTypeRequestFinalize = async (...args) => {
      writes += 1;
      return claim(...args);
    };
    store.completeTypeRequest = async (...args) => {
      writes += 1;
      return complete(...args);
    };
    store.putTypeRequest = async (...args) => {
      writes += 1;
      return put(...args);
    };

    await review.finalizeDue();
    await review.finalizeDue();
    await review.finalizeDue();
    await review.maybeFinalizeDue();
    assert.equal(writes, 0);
    const pending = await store.getTypeRequest(request.id);
    assert.equal(pending?.state, "pending");
    assert.equal(pending?.finalizeOwner, null);
    assert.equal(await store.getType("vessel"), null);

    const approved = await review.operatorApprove(request.id);
    assert.equal(approved.state, "approved");
    assert.ok(await store.getType("vessel"));
    await store.close();

    const rejectStore = new MemoryStore();
    const rejectReview = new TypeReviewService(rejectStore, config);
    const rejectRequest = await rejectReview.submitCreate({
      name: "harbor",
      description: "A sheltered port where vessels dock",
      client: "tester",
    });
    await sleep(40);
    await rejectReview.finalizeDue();
    const rejected = await rejectReview.operatorReject(rejectRequest.id, "Not a distinct type");
    assert.equal(rejected.state, "rejected");
    assert.equal(await rejectStore.getType("harbor"), null);
    await rejectStore.close();
  });

  it("does not approve a due create request without a model review", async () => {
    server = await startTestServer({ config: { typeReviewPeriodMs: 40 } });
    const created = await callTool(server.url, server.token, "create_type", {
      name: "vessel",
      description: "A ship or boat used on water",
    });
    const id = (created.parsed as { request: { id: string } }).request.id;
    await sleep(80);
    const review = new TypeReviewService(server.runtime.store, server.runtime.config);
    await review.finalizeDue();
    const got = await callTool(server.url, server.token, "get_type_request", { id });
    assert.equal((got.parsed as { request: { state: string } }).request.state, "pending");
    assert.equal(await server.runtime.store.getType("vessel"), null);

    const approved = await review.operatorApprove(id);
    assert.equal(approved.state, "approved");
    assert.ok(await server.runtime.store.getType("vessel"));
  });

  it("wakes the worker for due requests when listing type requests", async () => {
    const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
    const previousWorker = process.env.ORGANIZER_WORKER_FUNCTION;
    process.env.AWS_LAMBDA_FUNCTION_NAME = "entities-api";
    process.env.ORGANIZER_WORKER_FUNCTION = "entities-worker";
    const invokes: Array<{ name: string; kind: string }> = [];
    setTypeReviewWorkerInvoker(async (name, event) => {
      invokes.push({ name, kind: event.kind });
    });
    resetTypeReviewInvokeThrottle();
    try {
      server = await startTestServer({ config: { typeReviewPeriodMs: 40 } });
      const created = await api(server, "/v1/types", {
        method: "POST",
        token: server.token,
        body: { name: "vessel", description: "A ship or boat used on water" },
      });
      const id = (created.body as { request: { id: string } }).request.id;
      await sleep(80);

      const listed = await api(server, "/v1/type-requests?state=pending", { token: server.token });
      assert.equal(listed.status, 200);
      assert.equal(
        (listed.body as { requests: Array<{ id: string; state: string }> }).requests.find((request) => request.id === id)?.state,
        "pending",
      );
      assert.deepEqual(invokes, [{ name: "entities-worker", kind: "type-review" }]);

      const mcpListed = await callTool(server.url, server.token, "list_type_requests", { state: "pending" });
      assert.equal(
        (mcpListed.parsed as { requests: Array<{ id: string; state: string }> }).requests.find((request) => request.id === id)?.state,
        "pending",
      );
      assert.equal(invokes.length, 1);

      resetTypeReviewInvokeThrottle();
      await callTool(server.url, server.token, "list_type_requests", { state: "pending" });
      assert.equal(invokes.length, 2);
      assert.equal((await server.runtime.store.getTypeRequest(id))?.state, "pending");
      assert.equal(await server.runtime.store.getType("vessel"), null);
    } finally {
      setTypeReviewWorkerInvoker(null);
      resetTypeReviewInvokeThrottle();
      if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
      else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
      if (previousWorker === undefined) delete process.env.ORGANIZER_WORKER_FUNCTION;
      else process.env.ORGANIZER_WORKER_FUNCTION = previousWorker;
    }
  });

  it("lists type requests without finalizing a due request", async () => {
    server = await startTestServer({ config: { typeReviewPeriodMs: 40 } });
    const created = await api(server, "/v1/types", {
      method: "POST",
      token: server.token,
      body: { name: "vessel", description: "A ship or boat used on water" },
    });
    const id = (created.body as { request: { id: string } }).request.id;
    await sleep(80);
    const listed = await api(server, "/v1/type-requests?state=pending", { token: server.token });
    assert.equal(listed.status, 200);
    assert.equal(
      (listed.body as { requests: Array<{ id: string; state: string }> }).requests.find((request) => request.id === id)?.state,
      "pending",
    );
    const mcpListed = await callTool(server.url, server.token, "list_type_requests", { state: "pending" });
    assert.equal(
      (mcpListed.parsed as { requests: Array<{ id: string; state: string }> }).requests.find((request) => request.id === id)?.state,
      "pending",
    );
    assert.equal((await server.runtime.store.getTypeRequest(id))?.state, "pending");
    assert.equal(await server.runtime.store.getType("vessel"), null);
  });

  it("accepts a rename reason up to TYPE_REVIEW_MAX_DESCRIPTION and rejects a longer one", async () => {
    server = await startTestServer({ config: { typeReviewPeriodMs: 5000, typeReviewMaxDescription: 80 } });
    await server.runtime.store.createType({ name: "peple", description: "A misspelled person type" });
    const tooLong = await callTool(server.url, server.token, "rename_type", {
      from: "peple",
      to: "crew",
      reason: `${"The current name is misspelled and misleading. ".repeat(3)}`,
    });
    assert.equal(tooLong.result?.isError, true);
    assert.equal((tooLong.parsed as { code: string }).code, "invalid_description");

    const allowed = "The current stored name is a misspelling of the crew type";
    assert.ok(allowed.length <= 80);
    const pending = await callTool(server.url, server.token, "rename_type", {
      from: "peple",
      to: "crew",
      reason: allowed,
    });
    assert.equal((pending.parsed as { status: string }).status, "pending");
  });

  it("accepts a rename reason longer than 500 when TYPE_REVIEW_MAX_DESCRIPTION is higher", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "peple", description: "A misspelled person type" });
    const config = loadConfig({ store: "memory", typeReviewPeriodMs: 5000, typeReviewMaxDescription: 800 });
    const review = new TypeReviewService(store, config);
    const reason = `The current name is misspelled and misleading because ${"detail ".repeat(80)}`.trim();
    assert.ok(reason.length > 500);
    assert.ok(reason.length <= 800);
    const request = await review.submitRename({ from: "peple", to: "crew", reason, client: "tester" });
    assert.equal(request.state, "pending");
    assert.equal(request.reason, reason);
    await store.close();
  });
});

describe("rename reason length", () => {
  it("uses the configured maximum instead of a hardcoded 500", () => {
    const types = [{ name: "peple", description: "A misspelled person type", aliases: [], count: 0 }];
    const longReason = `The current name is misspelled and misleading because ${"detail ".repeat(80)}`.trim();
    assert.ok(longReason.length > 500);
    assert.equal(
      deterministicRenameCheck({ from: "peple", to: "crew", reason: longReason, types, maxReason: 800 }),
      null,
    );
    assert.equal(
      deterministicRenameCheck({ from: "peple", to: "crew", reason: longReason, types, maxReason: 500 })?.code,
      "invalid_description",
    );
  });
});

function dueCreateRequest(id: string): TypeRequest {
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

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  const merged = { ...process.env, ...env };
  delete merged.ORGANIZER_PROVIDER;
  delete merged.AWS_LAMBDA_FUNCTION_NAME;
  delete merged.ORGANIZER_WORKER_FUNCTION;
  return spawnSync(join(fileURLToPath(new URL("..", import.meta.url)), "node_modules/.bin/tsx"), ["src/cli.ts", ...args], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: merged,
    encoding: "utf8",
  });
}

describe("operator CLI type request reads", () => {
  it("does not finalize a due create request when listing or using other read-only commands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "entities-mcp-type-cli-"));
    const sqlitePath = join(dir, "cli.db");
    const env = {
      STORE: "sqlite",
      SQLITE_PATH: sqlitePath,
      LOG_LEVEL: "error",
    };
    const store = new SqliteStore(sqlitePath);
    await store.putTypeRequest(dueCreateRequest("due-create-1"));
    await store.close();

    const listed = runCli(["types", "requests", "list"], env);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /due-create-1\tcreate\tpending\tvessel/);

    for (const args of [
      ["types", "list"],
      ["keys", "list"],
      ["organizer", "skills", "list"],
    ]) {
      const result = runCli(args, env);
      assert.equal(result.status, 0, `${args.join(" ")} failed: ${result.stderr}`);
    }

    const checked = new SqliteStore(sqlitePath);
    const request = await checked.getTypeRequest("due-create-1");
    assert.equal(request?.state, "pending");
    assert.equal(await checked.getType("vessel"), null);
    await checked.close();
  });
});
