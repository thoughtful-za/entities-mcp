import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { hashKey } from "../src/auth.ts";
import { initialize, startTestServer, type TestServer } from "./helpers.ts";

describe("auth", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("rejects unauthenticated MCP requests with 401 and no data", async () => {
    server = await startTestServer();
    const response = await initialize(server.url, "");
    const unauth = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(unauth.status, 401);
    const body = await unauth.text();
    assert.equal(body.includes("people"), false);
    assert.equal(body.includes("organization"), false);
    assert.match(body, /unauthorized/);
    assert.equal(response.status, 401);
  });

  it("fails closed when no keys are configured", async () => {
    server = await startTestServer({ withKey: false });
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        authorization: "Bearer anything",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 401);
  });

  it("rejects a revoked key", async () => {
    server = await startTestServer();
    const ok = await initialize(server.url, server.token);
    assert.equal(ok.status, 200);
    await server.runtime.store.revokeKey("tester");
    const revoked = await initialize(server.url, server.token);
    assert.equal(revoked.status, 401);
  });

  it("rejects a request that lacks the origin secret when one is configured", async () => {
    server = await startTestServer({ originSecret: "shared-origin" });
    const denied = await fetch(server.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${server.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(denied.status, 403);

    const allowed = await fetch(server.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${server.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-origin-secret": "shared-origin",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "0" },
        },
      }),
    });
    assert.equal(allowed.status, 200);
  });

  it("stores only a hash of an issued key", async () => {
    server = await startTestServer();
    const keys = await server.runtime.store.listKeys();
    assert.equal(keys.length, 1);
    assert.equal(keys[0]?.hash, hashKey(server.token));
    assert.equal(keys[0]?.hash.includes(server.token), false);
  });
});
