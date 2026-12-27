import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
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
