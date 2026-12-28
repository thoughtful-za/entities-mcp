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

const typeSummarySchema = {
  type: "object",
  required: ["name", "description", "aliases", "count"],
  properties: {
    name: { type: "string" },
    description: { type: "string" },
    aliases: { type: "array", items: { type: "string" } },
    count: { type: "integer" },
  },
};

const recordSchema = {
  type: "object",
  required: ["id", "type", "content", "content_kind", "created_at", "updated_at", "fed_at"],
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    content: {},
    original_content: {},
    content_kind: { type: "string", enum: ["text", "json"] },
    summary: { type: ["string", "null"] },
    facts: { type: "array", items: { type: "object" } },
    fact_history: { type: "array", items: { type: "object" } },
    related: { type: "array", items: { type: "object" } },
    type_check: {},
    organization_status: { type: "string" },
    organized_at: { type: ["string", "null"] },
    model: { type: ["string", "null"] },
    merged_into: { type: ["string", "null"] },
    merged_from: { type: "array", items: { type: "string" } },
    created_at: { type: "string" },
    updated_at: { type: "string" },
    fed_at: { type: "string" },
    observed_at: { type: ["string", "null"] },
    created_by: { type: "string" },
    updated_by: { type: "string" },
    requested_id: { type: "string" },
  },
};

const contentSchema = {
  description: "Plain text, or any JSON value including objects, arrays, numbers, booleans, and null",
};

const storeRecordSchema = {
  type: "object",
  required: ["content"],
  properties: {
    id: { type: "string" },
    content: contentSchema,
    observed_at: { type: "string", description: "ISO-8601 time when the information was true" },
  },
};

function jsonResponse(description: string, schema: unknown) {
  return {
    description,
    content: { "application/json": { schema } },
  };
}

function errorResponses(includeAuth: boolean) {
  const responses: Record<string, unknown> = {
    "400": jsonResponse("Invalid request, cursor, or path", { $ref: "#/components/schemas/Error" }),
    "404": jsonResponse("Not found", { $ref: "#/components/schemas/Error" }),
    "405": {
      description: "Method not allowed",
      headers: { Allow: { schema: { type: "string" } } },
      content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
    },
    "409": jsonResponse("Conflict or type negotiation required", { $ref: "#/components/schemas/Error" }),
    "413": jsonResponse("Request or record too large", { $ref: "#/components/schemas/Error" }),
    "503": jsonResponse("Search or organizer temporarily unavailable", { $ref: "#/components/schemas/Error" }),
  };
  if (includeAuth) {
    responses["401"] = jsonResponse("Missing or invalid key", { $ref: "#/components/schemas/Error" });
    responses["403"] = jsonResponse("Origin secret missing or wrong", { $ref: "#/components/schemas/Error" });
    responses["429"] = {
      description: "Rate limited",
      headers: { "Retry-After": { schema: { type: "integer" } } },
      content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
    };
  }
  return responses;
}

function pathParams(path: string) {
  return [...path.matchAll(/\{([^}]+)\}/g)].map((match) => ({
    name: match[1],
    in: "path",
    required: true,
    schema: { type: "string" },
  }));
}

const listQuery = [
  { name: "type", in: "query", required: true, schema: { type: "string" }, description: "Type name or alias" },
  { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1 } },
  { name: "cursor", in: "query", required: false, schema: { type: "string" }, description: "Opaque cursor from next_cursor" },
  { name: "from", in: "query", required: false, schema: { type: "string" }, description: "ISO-8601 start of observed or fed-in time" },
  { name: "to", in: "query", required: false, schema: { type: "string" }, description: "ISO-8601 end of observed or fed-in time" },
];

const searchQuery = [
  { name: "query", in: "query", required: false, schema: { type: "string" } },
  { name: "type", in: "query", required: false, schema: { type: "string" } },
  { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1 } },
  { name: "cursor", in: "query", required: false, schema: { type: "string" } },
  { name: "from", in: "query", required: false, schema: { type: "string" } },
  { name: "to", in: "query", required: false, schema: { type: "string" } },
];

function operationFor(route: (typeof API_ROUTES)[number]) {
  const successCode =
    route.method === "POST" && route.path === "/v1/records"
      ? "201"
      : route.method === "POST" && (route.path === "/v1/types" || route.path === "/v1/types/{type}/rename")
        ? "202"
        : "200";
  const operation: Record<string, unknown> = {
    summary: route.summary,
    operationId: `${route.method.toLowerCase()}_${route.path.replace(/[^a-zA-Z0-9]+/g, "_")}`,
    security: route.auth ? [{ bearerAuth: [] }] : [],
    parameters: pathParams(route.path),
    responses: {
      [successCode]: jsonResponse("Success", { type: "object" }),
      ...errorResponses(route.auth),
    },
  };

  if (route.method === "GET") {
    operation.responses = {
      ...(operation.responses as Record<string, unknown>),
    };
  }

  switch (`${route.method} ${route.path}`) {
    case "GET /v1":
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("API index", {
        type: "object",
        properties: { name: { type: "string" }, version: { type: "string" }, docs: { type: "string" }, openapi: { type: "string" } },
      });
      break;
    case "GET /v1/openapi.json":
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("OpenAPI document", { type: "object" });
      break;
    case "GET /v1/docs":
      (operation.responses as Record<string, unknown>)["200"] = {
        description: "HTML reference",
        content: { "text/html": { schema: { type: "string" } } },
      };
      break;
    case "GET /v1/me":
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Calling key and limits", { $ref: "#/components/schemas/ClientInfo" });
      break;
    case "GET /v1/stats":
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Store counts", { $ref: "#/components/schemas/Stats" });
      break;
    case "GET /v1/types":
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Type list", {
        type: "object",
        properties: {
          types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
          pending_requests: { type: "array", items: { $ref: "#/components/schemas/TypeRequest" } },
        },
      });
      break;
    case "POST /v1/types":
      operation.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["name", "description"],
              properties: {
                name: { type: "string" },
                description: { type: "string" },
                aliases: { type: "array", items: { type: "string" } },
              },
            },
          },
        },
      };
      (operation.responses as Record<string, unknown>)["202"] = jsonResponse("Type request pending review", { $ref: "#/components/schemas/TypeRequestResult" });
      break;
    case "GET /v1/type-requests":
      operation.parameters = [
        ...pathParams(route.path),
        { name: "state", in: "query", required: false, schema: { type: "string", enum: ["pending", "approved", "rejected"] } },
      ];
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Type requests", {
        type: "object",
        properties: {
          requests: { type: "array", items: { $ref: "#/components/schemas/TypeRequest" } },
          types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
        },
      });
      break;
    case "GET /v1/type-requests/{id}":
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("One type request", { $ref: "#/components/schemas/TypeRequestResult" });
      break;
    case "POST /v1/types/{type}/rename":
      operation.requestBody = {
        required: true,
        content: { "application/json": { schema: { type: "object", required: ["to", "reason"], properties: { to: { type: "string" }, reason: { type: "string" } } } } },
      };
      (operation.responses as Record<string, unknown>)["202"] = jsonResponse("Rename request pending review", { $ref: "#/components/schemas/TypeRequestResult" });
      break;
    case "POST /v1/types/{type}/aliases":
      operation.requestBody = {
        required: true,
        content: { "application/json": { schema: { type: "object", required: ["alias"], properties: { alias: { type: "string" } } } } },
      };
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Alias added", { $ref: "#/components/schemas/TypeMutationResult" });
      break;
    case "POST /v1/records":
      operation.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["type"],
              properties: {
                type: { type: "string" },
                content: contentSchema,
                id: { type: "string" },
                observed_at: { type: "string" },
                records: { type: "array", minItems: 1, items: storeRecordSchema },
                create_type: { type: "boolean" },
                type_description: { type: "string" },
                remember_alias: { type: "string" },
              },
            },
          },
        },
      };
      (operation.responses as Record<string, unknown>)["201"] = jsonResponse("Records stored", { $ref: "#/components/schemas/StoreResult" });
      break;
    case "GET /v1/records":
      operation.parameters = [...pathParams(route.path), ...listQuery];
      operation.description =
        "Lists records of one type. A time-filtered page can be short or empty while next_cursor is still present. Keep paging until next_cursor is null.";
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Record page", { $ref: "#/components/schemas/ListResult" });
      break;
    case "POST /v1/batch/records/get":
      operation.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: { type: "object", required: ["ids"], properties: { ids: { type: "array", minItems: 1, items: { type: "string" } } } },
          },
        },
      };
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Batch get results", { $ref: "#/components/schemas/BatchGetResult" });
      break;
    case "POST /v1/batch/records/delete":
      operation.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: { type: "object", required: ["ids"], properties: { ids: { type: "array", minItems: 1, items: { type: "string" } } } },
          },
        },
      };
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Batch delete results", { $ref: "#/components/schemas/BatchDeleteResult" });
      break;
    case "GET /v1/records/{id}":
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("One record", { $ref: "#/components/schemas/RecordResult" });
      break;
    case "PATCH /v1/records/{id}":
      operation.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: { content: contentSchema, type: { type: "string" }, observed_at: { type: "string" } },
            },
          },
        },
      };
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Updated record", { $ref: "#/components/schemas/RecordResult" });
      break;
    case "DELETE /v1/records/{id}":
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Deleted record", { $ref: "#/components/schemas/DeleteResult" });
      break;
    case "GET /v1/records/{id}/related":
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Related records", { $ref: "#/components/schemas/RelatedResult" });
      break;
    case "GET /v1/records/{id}/history":
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Record history", { $ref: "#/components/schemas/HistoryResult" });
      break;
    case "POST /v1/records/{id}/unmerge":
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Unmerged record", { $ref: "#/components/schemas/RecordResult" });
      break;
    case "GET /v1/search":
      operation.parameters = [...pathParams(route.path), ...searchQuery];
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Search results", { $ref: "#/components/schemas/SearchResult" });
      break;
    case "POST /v1/search":
      operation.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                query: { type: "string" },
                type: { type: "string" },
                limit: { type: "integer" },
                cursor: { type: "string" },
                from: { type: "string" },
                to: { type: "string" },
              },
            },
          },
        },
      };
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Search results", { $ref: "#/components/schemas/SearchResult" });
      break;
    case "POST /v1/ask":
      operation.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["question", "query"],
              properties: { question: { type: "string" }, query: { type: "string" }, type: { type: "string" } },
            },
          },
        },
      };
      (operation.responses as Record<string, unknown>)["200"] = jsonResponse("Answer", { $ref: "#/components/schemas/AskResult" });
      break;
    default:
      break;
  }

  return operation;
}

export function buildOpenApiSpec() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of API_ROUTES) {
    const pathItem = paths[route.path] ?? {};
    pathItem[route.method.toLowerCase()] = operationFor(route);
    if (route.method === "GET") {
      pathItem.head = {
        ...operationFor(route),
        operationId: `head_${route.path.replace(/[^a-zA-Z0-9]+/g, "_")}`,
        summary: `${route.summary} (headers only)`,
      };
    }
    paths[route.path] = pathItem;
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
        TypeSummary: typeSummarySchema,
        ClientInfo: {
          type: "object",
          properties: {
            status: { type: "string" },
            key: { type: "object", properties: { name: { type: "string" }, rate_limited: { type: "boolean" } } },
            limits: { type: "object" },
          },
        },
        Stats: {
          type: "object",
          properties: {
            status: { type: "string" },
            type_count: { type: "integer" },
            record_count: { type: "integer" },
            types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
          },
        },
        StoreResult: {
          type: "object",
          properties: {
            status: { type: "string" },
            stored: { type: "boolean" },
            type: { type: "string" },
            count: { type: "integer" },
            records: { type: "array", items: { $ref: "#/components/schemas/Record" } },
            types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
          },
        },
        ListResult: {
          type: "object",
          properties: {
            status: { type: "string" },
            type: { type: ["string", "null"] },
            records: { type: "array", items: { $ref: "#/components/schemas/Record" } },
            next_cursor: { type: ["string", "null"] },
            types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
          },
        },
        SearchResult: {
          type: "object",
          properties: {
            status: { type: "string" },
            query: { type: "string" },
            type: { type: ["string", "null"] },
            results: { type: "array", items: { $ref: "#/components/schemas/Record" } },
            next_cursor: { type: ["string", "null"] },
            types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
          },
        },
        RecordResult: {
          type: "object",
          properties: {
            status: { type: "string" },
            record: { anyOf: [{ $ref: "#/components/schemas/Record" }, { type: "null" }] },
            types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
          },
        },
        DeleteResult: {
          type: "object",
          properties: {
            status: { type: "string" },
            id: { type: "string" },
            types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
          },
        },
        TypeMutationResult: {
          type: "object",
          properties: {
            status: { type: "string" },
            type: { $ref: "#/components/schemas/TypeSummary" },
            types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
          },
        },
        TypeRequest: {
          type: "object",
          properties: {
            id: { type: "string" },
            kind: { type: "string", enum: ["create", "rename"] },
            state: { type: "string", enum: ["pending", "approved", "rejected"] },
            name: { type: "string" },
            description: { type: "string" },
            aliases: { type: "array", items: { type: "string" } },
            review_ends_at: { type: "string" },
            created_at: { type: "string" },
            from: { type: ["string", "null"] },
            reason: { type: ["string", "null"] },
            reject_code: { type: ["string", "null"] },
            reject_reason: { type: ["string", "null"] },
            suggested_type: { type: ["string", "null"] },
            finalized_at: { type: ["string", "null"] },
          },
        },
        TypeRequestResult: {
          type: "object",
          properties: {
            status: { type: "string" },
            request: { $ref: "#/components/schemas/TypeRequest" },
            types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
            pending_requests: { type: "array", items: { $ref: "#/components/schemas/TypeRequest" } },
          },
        },
        BatchGetResult: {
          type: "object",
          properties: {
            status: { type: "string" },
            records: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  status: { type: "string" },
                  record: { anyOf: [{ $ref: "#/components/schemas/Record" }, { type: "null" }] },
                },
              },
            },
            types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
          },
        },
        BatchDeleteResult: {
          type: "object",
          properties: {
            status: { type: "string" },
            results: {
              type: "array",
              items: {
                type: "object",
                properties: { id: { type: "string" }, status: { type: "string" } },
              },
            },
            types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
          },
        },
        RelatedResult: {
          type: "object",
          properties: {
            status: { type: "string" },
            id: { type: "string" },
            related: { type: "array", items: { $ref: "#/components/schemas/Record" } },
            types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
          },
        },
        HistoryResult: {
          type: "object",
          properties: {
            status: { type: "string" },
            id: { type: "string" },
            current: { $ref: "#/components/schemas/Record" },
            versions: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  version_at: { type: "string" },
                  type: { type: "string" },
                  content: {},
                  content_kind: { type: "string" },
                  fed_at: { type: "string" },
                  observed_at: { type: ["string", "null"] },
                  updated_by: { type: "string" },
                },
              },
            },
            truncated: { type: "boolean" },
            types: { type: "array", items: { $ref: "#/components/schemas/TypeSummary" } },
          },
        },
        AskResult: {
          type: "object",
          properties: {
            status: { type: "string" },
            answer: { type: ["string", "null"] },
            answer_available: { type: "boolean" },
            retryable: { type: "boolean" },
            records: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
  };
}
