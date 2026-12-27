import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { hashKey } from "../src/auth.ts";
import { MemoryStore } from "../src/store/memory.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { initialize, mcpCall, startTestServer, type TestServer } from "./helpers.ts";

async function hit(url: string, token: string) {
  return initialize(url, token);
}

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(join(fileURLToPath(new URL("..", import.meta.url)), "node_modules/.bin/tsx"), ["src/cli.ts", ...args], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

describe("per-key rate limit exemption", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("still returns 429 for a normal key past RATE_LIMIT_PER_MINUTE", async () => {
    server = await startTestServer({ config: { rateLimitPerMinute: 2 } });
    assert.equal((await hit(server.url, server.token)).status, 200);
    assert.equal((await hit(server.url, server.token)).status, 200);
    const limited = await hit(server.url, server.token);
    assert.equal(limited.status, 429);
    assert.match(limited.text, /rate_limited/);
  });

  it("does not limit an exempt key past RATE_LIMIT_PER_MINUTE", async () => {
    server = await startTestServer({
      extraClients: ["vector"],
      config: { rateLimitPerMinute: 2 },
    });
    const updated = await server.runtime.store.setKeyNoRateLimit("vector", true);
    assert.equal(updated, true);
    const token = server.tokens.vector!;
    for (let i = 0; i < 5; i += 1) {
      const response = await hit(server.url, token);
      assert.equal(response.status, 200);
    }
    const listed = await server.runtime.store.listKeys();
    assert.equal(listed.find((key) => key.name === "vector")?.noRateLimit, true);
    assert.equal(listed.find((key) => key.name === "tester")?.noRateLimit, false);
  });

  it("does not write rate limit counters for an exempt key", async () => {
    server = await startTestServer({
      extraClients: ["vector"],
      config: { rateLimitPerMinute: 2 },
    });
    await server.runtime.store.setKeyNoRateLimit("vector", true);
    const token = server.tokens.vector!;
    for (let i = 0; i < 4; i += 1) {
      assert.equal((await hit(server.url, token)).status, 200);
    }
    const windowId = new Date().toISOString().slice(0, 16);
    assert.equal(await server.runtime.store.consumeRateLimit("vector", windowId, 1), true);
  });

  it("keeps existing keys on the default limit when the property is missing", async () => {
    const store = new MemoryStore();
    await store.putKey({
      name: "legacy",
      hash: hashKey("ent_legacy"),
      createdAt: new Date().toISOString(),
      revokedAt: null,
    });
    const found = await store.findKeyByHash(hashKey("ent_legacy"));
    assert.equal(found?.noRateLimit, false);
    await store.close();
  });

  it("stores and toggles the exemption on sqlite, including keys created before the column existed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "entities-mcp-keys-"));
    const path = join(dir, "legacy.db");
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE keys (
        name TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `);
    legacy
      .prepare("INSERT INTO keys (name, hash, created_at, revoked_at) VALUES (?, ?, ?, ?)")
      .run("legacy", hashKey("ent_legacy"), new Date().toISOString(), null);
    legacy.close();

    const store = new SqliteStore(path);
    const existing = await store.findKeyByHash(hashKey("ent_legacy"));
    assert.equal(existing?.noRateLimit, false);

    await store.putKey({
      name: "vector",
      hash: hashKey("ent_vector"),
      createdAt: new Date().toISOString(),
      revokedAt: null,
      noRateLimit: true,
    });
    assert.equal((await store.findKeyByHash(hashKey("ent_vector")))?.noRateLimit, true);
    assert.equal(await store.setKeyNoRateLimit("vector", false), true);
    assert.equal((await store.listKeys()).find((key) => key.name === "vector")?.noRateLimit, false);
    await store.close();
  });

  it("issues, lists, and toggles exemption from the operator CLI", () => {
    const dir = mkdtempSync(join(tmpdir(), "entities-mcp-cli-"));
    const env = {
      STORE: "sqlite",
      SQLITE_PATH: join(dir, "cli.db"),
      LOG_LEVEL: "error",
    };

    const issued = runCli(["keys", "issue", "--name", "vector", "--no-rate-limit"], env);
    assert.equal(issued.status, 0, issued.stderr);
    assert.match(issued.stdout, /Issued key for vector/);
    assert.match(issued.stdout, /Rate limit is off for this key/);

    const listedOff = runCli(["keys", "list"], env);
    assert.equal(listedOff.status, 0, listedOff.stderr);
    assert.match(listedOff.stdout, /vector\tactive\tcreated .*\trate-limit off/);

    const turnedOn = runCli(["keys", "rate-limit", "--name", "vector", "--on"], env);
    assert.equal(turnedOn.status, 0, turnedOn.stderr);
    assert.match(turnedOn.stdout, /Rate limit is on for key vector/);

    const listedOn = runCli(["keys", "list"], env);
    assert.equal(listedOn.status, 0, listedOn.stderr);
    assert.match(listedOn.stdout, /vector\tactive\tcreated .*\trate-limit on/);

    const turnedOff = runCli(["keys", "rate-limit", "--name", "vector", "--off"], env);
    assert.equal(turnedOff.status, 0, turnedOff.stderr);
    const listedAgain = runCli(["keys", "list"], env);
    assert.match(listedAgain.stdout, /rate-limit off/);
  });

  it("does not expose a key rate limit tool over MCP", async () => {
    server = await startTestServer();
    assert.equal((await initialize(server.url, server.token)).status, 200);
    await mcpCall(server.url, server.token, "notifications/initialized", {});
    const listed = await mcpCall(server.url, server.token, "tools/list", {});
    assert.equal(listed.status, 200);
    const tools = (listed.body as { result?: { tools?: Array<{ name: string }> } }).result?.tools ?? [];
    const names = tools.map((tool) => tool.name);
    assert.equal(names.some((name) => /key|rate.?limit/i.test(name)), false);
  });
});
