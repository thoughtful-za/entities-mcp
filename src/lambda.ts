import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { generateAccessKey, hashKey } from "./auth.js";
import { createRuntime, type Runtime } from "./runtime.js";

let runtimePromise: Promise<Runtime> | undefined;

function getRuntime(): Promise<Runtime> {
  if (!runtimePromise) {
    runtimePromise = createRuntime({
      store: "dynamodb",
    });
  }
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
  const response = await runtime.app.fetch(request);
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

export async function smokeApi(): Promise<{ openapi: number; types: number; docs: number }> {
  const runtime = await createRuntime({
    store: "memory",
    logLevel: "error",
    organizerProvider: "off",
    initialTypes: [{ name: "people", description: "A person" }],
  });
  const token = generateAccessKey();
  await runtime.store.putKey({
    name: "smoke",
    hash: hashKey(token),
    createdAt: new Date().toISOString(),
    revokedAt: null,
  });
  const openapi = await runtime.app.fetch(new Request("https://lambda.local/v1/openapi.json"));
  const docs = await runtime.app.fetch(new Request("https://lambda.local/v1/docs"));
  const types = await runtime.app.fetch(
    new Request("https://lambda.local/v1/types", {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  const typesBody = (await types.json()) as { types?: Array<{ name: string }> };
  await runtime.app.close();
  await runtime.store.close();
  if (openapi.status !== 200 || docs.status !== 200 || types.status !== 200) {
    throw new Error(`API smoke failed: openapi=${openapi.status} docs=${docs.status} types=${types.status}`);
  }
  if (!typesBody.types?.some((type) => type.name === "people")) {
    throw new Error("API smoke did not return the seeded type");
  }
  return { openapi: openapi.status, types: types.status, docs: docs.status };
}
