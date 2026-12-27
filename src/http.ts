import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { EntitiesApi } from "./api/handler.js";
import { apiErrorBody, retryAfterSeconds } from "./api/errors.js";
import { isPublicApiPath } from "./api/routes.js";
import { extractBearer, hashKey, safeEqualHex, safeEqualText } from "./auth.js";
import type { AppConfig } from "./config.js";
import { log } from "./log.js";
import { createEntitiesMcpHandler } from "./mcp.js";
import type { OrganizerEngine } from "./organizer/engine.js";
import { runWithSearchDeadline } from "./store/opensearch-deadline.js";
import type { Store } from "./store/types.js";
import { keyHasNoRateLimit, type KeyRecord } from "./types.js";

export interface HttpApp {
  fetch: (request: Request) => Promise<Response>;
  close: () => Promise<void>;
}

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function unauthorized(): Response {
  return jsonResponse(401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
}

async function readBody(request: Request, maxBytes: number): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared && Number.parseInt(declared, 10) > maxBytes) {
    throw Object.assign(new Error("request_too_large"), { status: 413 });
  }
  const buffer = Buffer.from(await request.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    throw Object.assign(new Error("request_too_large"), { status: 413 });
  }
  return buffer.toString("utf8");
}

function withNormalizedAccept(request: Request, body: string | undefined): Request {
  const headers = new Headers(request.headers);
  const accept = headers.get("accept") ?? "";
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
    headers.set("accept", "application/json, text/event-stream");
  }
  return new Request(request.url, {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : body,
  });
}

export async function resolveOriginSecret(config: AppConfig): Promise<string | undefined> {
  if (config.originSecret) return config.originSecret;
  if (!config.originSecretArn) return undefined;
  const client = new SecretsManagerClient(config.awsRegion ? { region: config.awsRegion } : {});
  const result = await client.send(new GetSecretValueCommand({ SecretId: config.originSecretArn }));
  const value = result.SecretString?.trim();
  return value || undefined;
}

async function authenticate(
  store: Store,
  request: Request,
  path: string,
): Promise<KeyRecord | Response> {
  if (!(await store.hasActiveKeys())) {
    log.warn("auth_fail_closed", { reason: "no_keys" });
    return unauthorized();
  }
  const token = extractBearer(request.headers.get("authorization"));
  const incoming = token ? hashKey(token) : "";
  const found = token ? await store.findKeyByHash(incoming) : null;
  const key = found && !found.revokedAt && safeEqualHex(incoming, found.hash) ? found : null;
  if (!key) {
    log.info("auth_rejected", { path, method: request.method });
    return unauthorized();
  }
  return key;
}

export function createHttpApp(store: Store, config: AppConfig, originSecret?: string, organizer: OrganizerEngine | null = null): HttpApp {
  const mcp = createEntitiesMcpHandler(store, config, organizer);
  const api = new EntitiesApi(store, config, organizer);

  const fetchHandler = async (request: Request): Promise<Response> => runWithSearchDeadline(config.opensearchDeadlineMs, async () => {
    const started = Date.now();
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const mcpPath = config.mcpPath.replace(/\/+$/, "") || "/mcp";
    const isApi = path === "/v1" || path.startsWith("/v1/");

    try {
      if (path === "/health" && (request.method === "GET" || request.method === "HEAD")) {
        const response = jsonResponse(200, { ok: true });
        return request.method === "HEAD" ? new Response(null, { status: 200, headers: response.headers }) : response;
      }

      if (isApi && isPublicApiPath(path) && (request.method === "GET" || request.method === "HEAD")) {
        if (originSecret) {
          const provided = request.headers.get(config.originSecretHeader) ?? "";
          if (!safeEqualText(provided, originSecret)) {
            log.warn("origin_rejected", { path, method: request.method });
            return jsonResponse(403, apiErrorBody("forbidden", "Origin secret is missing or wrong"));
          }
        }
        return api.handle(request, path, undefined, null);
      }

      if (path !== mcpPath && !isApi) {
        return jsonResponse(404, { error: "not_found" });
      }

      if (originSecret) {
        const provided = request.headers.get(config.originSecretHeader) ?? "";
        if (!safeEqualText(provided, originSecret)) {
          log.warn("origin_rejected", { path, method: request.method });
          return isApi
            ? jsonResponse(403, apiErrorBody("forbidden", "Origin secret is missing or wrong"))
            : jsonResponse(403, { error: "forbidden" });
        }
      }

      const auth = await authenticate(store, request, path);
      if (auth instanceof Response) {
        if (!isApi) return auth;
        return jsonResponse(401, apiErrorBody("unauthorized", "A valid bearer key is required"), { "www-authenticate": "Bearer" });
      }
      const key = auth;

      if (!keyHasNoRateLimit(key)) {
        const windowId = new Date().toISOString().slice(0, 16);
        const allowed = await store.consumeRateLimit(key.name, windowId, config.rateLimitPerMinute);
        if (!allowed) {
          log.info("rate_limited", { client: key.name });
          if (isApi) {
            return jsonResponse(429, apiErrorBody("rate_limited", "This key exceeded its request limit", true), {
              "retry-after": String(retryAfterSeconds()),
            });
          }
          return jsonResponse(429, { error: "rate_limited" });
        }
      }

      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await readBody(request, config.maxRequestBytes);
      if (isApi) {
        const response = await api.handle(request, path, body, key);
        log.info("api_request", {
          client: key.name,
          method: request.method,
          path,
          status: response.status,
          ms: Date.now() - started,
        });
        return response;
      }

      const normalized = withNormalizedAccept(request, body);
      const authInfo: AuthInfo = {
        token: "redacted",
        clientId: key.name,
        scopes: [],
      };
      const response = await mcp.fetch(normalized, { authInfo });
      log.info("mcp_request", {
        client: key.name,
        method: request.method,
        status: response.status,
        ms: Date.now() - started,
      });
      return response;
    } catch (error) {
      const status = typeof error === "object" && error && "status" in error ? Number((error as { status: number }).status) : 500;
      if (status === 413) {
        return isApi
          ? jsonResponse(413, apiErrorBody("request_too_large", "Request body exceeds the limit"))
          : jsonResponse(413, { error: "request_too_large" });
      }
      log.error("request_failed", { status, ms: Date.now() - started });
      return isApi
        ? jsonResponse(500, apiErrorBody("internal_error", "The request failed"))
        : jsonResponse(500, { error: "internal_error" });
    }
  });

  return {
    fetch: fetchHandler,
    close: async () => {
      await mcp.close();
    },
  };
}

function nodeHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  return headers;
}

async function readNodeBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > maxBytes) {
      throw Object.assign(new Error("request_too_large"), { status: 413 });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export function startHttpServer(app: HttpApp, config: AppConfig) {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const host = req.headers.host ?? `${config.host}:${config.port}`;
      const url = `http://${host}${req.url ?? "/"}`;
      const body =
        req.method === "GET" || req.method === "HEAD" ? undefined : await readNodeBody(req, config.maxRequestBytes);
      const request = new Request(url, {
        method: req.method,
        headers: nodeHeaders(req),
        body,
      });
      const response = await app.fetch(request);
      res.statusCode = response.status;
      response.headers.forEach((value, key) => res.setHeader(key, value));
      const buffer = Buffer.from(await response.arrayBuffer());
      res.end(buffer);
    } catch (error) {
      const status = typeof error === "object" && error && "status" in error ? Number((error as { status: number }).status) : 500;
      const path = (req.url ?? "/").split("?")[0]?.replace(/\/+$/, "") || "/";
      const isApi = path === "/v1" || path.startsWith("/v1/");
      res.statusCode = status === 413 ? 413 : 500;
      res.setHeader("content-type", "application/json");
      if (isApi) {
        res.end(JSON.stringify(apiErrorBody(status === 413 ? "request_too_large" : "internal_error", status === 413 ? "Request body exceeds the limit" : "The request failed")));
        return;
      }
      res.end(JSON.stringify({ error: status === 413 ? "request_too_large" : "internal_error" }));
    }
  });

  return new Promise<typeof server>((resolve) => {
    server.listen(config.port, config.host, () => resolve(server));
  });
}
