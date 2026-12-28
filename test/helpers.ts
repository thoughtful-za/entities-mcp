import { generateAccessKey, hashKey } from "../src/auth.ts";
import type { AppConfig } from "../src/config.ts";
import { startHttpServer } from "../src/http.ts";
import { createRuntime, type Runtime } from "../src/runtime.ts";

export interface TestServer {
  runtime: Runtime;
  port: number;
  token: string;
  tokens: Record<string, string>;
  url: string;
  close: () => Promise<void>;
}

export async function startTestServer(options: {
  withKey?: boolean;
  originSecret?: string;
  seedTypes?: boolean;
  extraClients?: string[];
  organizer?: boolean;
  config?: Partial<AppConfig>;
} = {}): Promise<TestServer> {
  const overrides: Partial<AppConfig> = {
    store: "memory",
    host: "127.0.0.1",
    port: 0,
    logLevel: "error",
    initialTypes: options.seedTypes === false ? [] : [
      { name: "people", description: "A person", aliases: ["person"] },
      { name: "organization", description: "A company or group" },
      { name: "product", description: "A product or offering" },
    ],
    originSecret: options.originSecret,
    rateLimitPerMinute: 1000,
    organizerProvider: options.organizer ? "fake" : "off",
    organizerPollMs: 50,
    typeReviewPeriodMs: 80,
    ...options.config,
  };
  const runtime = await createRuntime(overrides);
  const token = generateAccessKey();
  const tokens: Record<string, string> = { tester: token };
  if (options.withKey !== false) {
    await runtime.store.putKey({
      name: "tester",
      hash: hashKey(token),
      createdAt: new Date().toISOString(),
      revokedAt: null,
    });
    for (const name of options.extraClients ?? []) {
      const extra = generateAccessKey();
      tokens[name] = extra;
      await runtime.store.putKey({
        name,
        hash: hashKey(extra),
        createdAt: new Date().toISOString(),
        revokedAt: null,
      });
    }
  }
  const server = await startHttpServer(runtime.app, runtime.config);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    runtime,
    port,
    token,
    tokens,
    url: `http://127.0.0.1:${port}/mcp`,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      runtime.stopOrganizer?.();
      await runtime.app.close();
      await runtime.store.close();
    },
  };
}

function parseMcpBody(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const dataLine = trimmed
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.startsWith("data:"));
    if (!dataLine) return text;
    return JSON.parse(dataLine.slice(5).trim());
  }
}

export async function mcpCall(url: string, token: string | null, method: string, params: unknown, id = 1) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-11-25",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await response.text();
  return { status: response.status, body: parseMcpBody(text), text };
}

export async function initialize(url: string, token: string) {
  return mcpCall(url, token, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "entities-mcp-test", version: "0.0.1" },
  });
}

export async function callTool(url: string, token: string, name: string, args: Record<string, unknown>) {
  await initialize(url, token);
  await mcpCall(url, token, "notifications/initialized", {});
  const response = await mcpCall(url, token, "tools/call", { name, arguments: args });
  const body = response.body as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean; structuredContent?: unknown };
    error?: unknown;
  };
  const text = body.result?.content?.[0]?.text;
  let parsed: unknown = body.result?.structuredContent ?? null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { ...response, result: body.result, parsed, rpcError: body.error };
}
