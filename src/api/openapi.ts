import { API_ROUTES } from "./routes.js";

const errorSchema = {
  type: "object",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message", "retryable"],
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        retryable: { type: "boolean" },
        details: {},
      },
    },
  },
};

function jsonResponse(description: string, schema: unknown = { type: "object" }) {
  return {
    description,
    content: { "application/json": { schema } },
  };
}

function errorResponses() {
  return {
    "400": jsonResponse("Invalid request", errorSchema),
    "401": jsonResponse("Missing or invalid key", errorSchema),
    "403": jsonResponse("Origin secret missing or wrong", errorSchema),
    "404": jsonResponse("Not found", errorSchema),
    "409": jsonResponse("Conflict or type negotiation required", errorSchema),
    "413": jsonResponse("Request or record too large", errorSchema),
    "429": {
      description: "Rate limited",
      headers: { "Retry-After": { schema: { type: "integer" } } },
      content: { "application/json": { schema: errorSchema } },
    },
  };
}

const recordSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    content: {},
    original_content: {},
    content_kind: { type: "string" },
    created_at: { type: "string" },
    updated_at: { type: "string" },
    fed_at: { type: "string" },
    observed_at: { type: ["string", "null"] },
    created_by: { type: "string" },
    updated_by: { type: "string" },
  },
};

export function buildOpenApiSpec() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of API_ROUTES) {
    const pathItem = paths[route.path] ?? {};
    pathItem[route.method.toLowerCase()] = {
      summary: route.summary,
      operationId: `${route.method.toLowerCase()}_${route.path.replace(/[^a-zA-Z0-9]+/g, "_")}`,
      security: route.auth ? [{ bearerAuth: [] }] : [],
      responses: route.auth
        ? { "200": jsonResponse("Success"), ...errorResponses() }
        : { "200": jsonResponse("Success") },
    };
    paths[route.path] = pathItem;
  }

  const store = paths["/v1/records"]?.post as Record<string, unknown> | undefined;
  if (store) {
    store.requestBody = {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["type"],
            properties: {
              type: { type: "string" },
              content: {},
              id: { type: "string" },
              observed_at: { type: "string" },
              records: { type: "array", items: { type: "object" } },
              create_type: { type: "boolean" },
              type_description: { type: "string" },
              remember_alias: { type: "string" },
            },
          },
        },
      },
    };
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "Entities API",
      version: "1.0.0",
      description:
        "JSON API for the Entities store. Use the same bearer keys as the MCP endpoint. This specification contains no stored records.",
    },
    servers: [{ url: "/", description: "This deployment" }],
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer" },
      },
      schemas: {
        Error: errorSchema,
        Record: recordSchema,
      },
    },
  };
}
