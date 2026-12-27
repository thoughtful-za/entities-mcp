import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { loadConfig } from "./config.js";
import { createHttpApp, resolveOriginSecret } from "./http.js";
import { setLogLevel, log } from "./log.js";
import { isValidTypeName, normalizeTypeName } from "./normalize.js";
import { DynamoStore } from "./store/dynamodb.js";

let runtimePromise:
  | Promise<{
      fetch: (request: Request) => Promise<Response>;
    }>
  | undefined;

async function getApp() {
  const config = loadConfig({ store: "dynamodb" });
  setLogLevel(config.logLevel);
  const store = new DynamoStore(config.dynamodbTable, config.awsRegion);
  if (config.initialTypes.length > 0) {
    await store.seedTypes(
      config.initialTypes.map((type) => {
        const name = normalizeTypeName(type.name);
        if (!isValidTypeName(name)) {
          throw new Error(`Invalid initial type name: ${type.name}`);
        }
        return {
          name,
          description: type.description,
          aliases: (type.aliases ?? []).map((alias) => normalizeTypeName(alias)).filter(Boolean),
        };
      }),
    );
  }
  const originSecret = await resolveOriginSecret(config);
  const app = createHttpApp(store, config, originSecret);
  log.info("runtime_ready", { store: "dynamodb", mcpPath: config.mcpPath });
  return app;
}

function getRuntime() {
  if (!runtimePromise) runtimePromise = getApp();
  return runtimePromise;
}

function headerMap(event: APIGatewayProxyEventV2): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers.set(key, value);
  }
  return headers;
}

function eventToRequest(event: APIGatewayProxyEventV2): Request {
  const host = event.headers?.host ?? event.requestContext.domainName ?? "localhost";
  const query = event.rawQueryString ? `?${event.rawQueryString}` : "";
  const url = `https://${host}${event.rawPath || "/"}${query}`;
  const method = event.requestContext.http.method;
  const body =
    method === "GET" || method === "HEAD"
      ? undefined
      : event.body
        ? event.isBase64Encoded
          ? Buffer.from(event.body, "base64").toString("utf8")
          : event.body
        : undefined;
  return new Request(url, {
    method,
    headers: headerMap(event),
    body,
  });
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const runtime = await getRuntime();
  const request = eventToRequest(event);
  const response = await runtime.fetch(request);
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return {
    statusCode: response.status,
    headers,
    body: await response.text(),
  };
}
