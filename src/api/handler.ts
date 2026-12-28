import type { AppConfig } from "../config.js";
import { AppError } from "../errors.js";
import type { OrganizerEngine } from "../organizer/engine.js";
import { EntityService } from "../service.js";
import type { Store } from "../store/types.js";
import type { KeyRecord } from "../types.js";
import { renderDocsPage } from "./docs.js";
import { apiErrorBody, statusForAppError } from "./errors.js";
import { buildOpenApiSpec } from "./openapi.js";
import { allowedMethods, InvalidPathError, matchRoute } from "./routes.js";

function json(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function html(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function parseJson(body: string | undefined): unknown {
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new AppError("invalid_json", "Request body must be valid JSON");
  }
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError("invalid_json", "Request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function queryNumber(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return undefined;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) throw new AppError("invalid_limit", `${name} must be a positive integer`);
  return value;
}

export class EntitiesApi {
  private service: EntityService;

  constructor(
    store: Store,
    config: AppConfig,
    organizer: OrganizerEngine | null = null,
  ) {
    this.service = new EntityService(store, config, organizer);
  }

  async handle(request: Request, path: string, body: string | undefined, key: KeyRecord | null): Promise<Response> {
    try {
      const method = request.method === "HEAD" ? "GET" : request.method;
      const respond = (response: Response) => {
        if (request.method !== "HEAD") return response;
        return new Response(null, { status: response.status, headers: response.headers });
      };

      if (path === "/v1" && method === "GET") {
        return respond(json(200, {
          name: "entities",
          version: "v1",
          docs: "/v1/docs",
          openapi: "/v1/openapi.json",
        }));
      }
      if (path === "/v1/openapi.json" && method === "GET") {
        return respond(json(200, buildOpenApiSpec()));
      }
      if (path === "/v1/docs" && method === "GET") {
        return respond(html(200, renderDocsPage()));
      }

      const matched = matchRoute(request.method, path);
      if (!matched) {
        const allowed = allowedMethods(path);
        if (allowed.length > 0) {
          return json(405, apiErrorBody("method_not_allowed", "That method is not allowed on this path"), {
            allow: allowed.join(", "),
          });
        }
        return json(404, apiErrorBody("not_found", "Unknown path"));
      }
      if (!key) return json(401, apiErrorBody("unauthorized", "A valid bearer key is required"));

      const url = new URL(request.url);
      const client = key.name;

      if (path === "/v1/me") {
        return respond(json(200, this.service.describeClient({ name: key.name, noRateLimit: key.noRateLimit === true })));
      }
      if (path === "/v1/stats") {
        return respond(json(200, await this.service.getStats()));
      }
      if (path === "/v1/types" && method === "GET") {
        return respond(json(200, await this.service.listTypes()));
      }
      if (path === "/v1/types" && method === "POST") {
        const payload = asObject(parseJson(body));
        if (typeof payload.name !== "string") throw new AppError("invalid_type", "name is required");
        const created = await this.service.createType({
          name: payload.name,
          description: optionalString(payload.description),
          aliases: Array.isArray(payload.aliases) ? payload.aliases.filter((item): item is string => typeof item === "string") : undefined,
          client,
        });
        return json(202, created);
      }
      if (path === "/v1/type-requests" && method === "GET") {
        const state = url.searchParams.get("state");
        if (state && state !== "pending" && state !== "approved" && state !== "rejected") {
          throw new AppError("invalid_json", "state must be pending, approved, or rejected");
        }
        return respond(
          json(200, await this.service.listTypeRequests(state ? { state: state as "pending" | "approved" | "rejected" } : undefined)),
        );
      }
      if (matched.route.path === "/v1/type-requests/{id}" && method === "GET") {
        return respond(json(200, await this.service.getTypeRequest(matched.params.id!)));
      }
      if (matched.route.path === "/v1/types/{type}/rename") {
        const payload = asObject(parseJson(body));
        if (typeof payload.to !== "string") throw new AppError("invalid_type", "to is required");
        if (typeof payload.reason !== "string") throw new AppError("invalid_description", "reason is required");
        return json(202, await this.service.renameType({ from: matched.params.type!, to: payload.to, reason: payload.reason, client }));
      }
      if (matched.route.path === "/v1/types/{type}/aliases") {
        const payload = asObject(parseJson(body));
        if (typeof payload.alias !== "string") throw new AppError("invalid_type", "alias is required");
        return json(200, await this.service.addAlias({ type: matched.params.type!, alias: payload.alias }));
      }
      if (path === "/v1/records" && method === "POST") {
        const payload = asObject(parseJson(body));
        if (typeof payload.type !== "string") throw new AppError("invalid_type", "type is required");
        const records = Array.isArray(payload.records)
          ? payload.records.map((item) => {
              const record = asObject(item);
              return {
                id: optionalString(record.id),
                content: record.content,
                observedAt: optionalString(record.observed_at),
              };
            })
          : [{ id: optionalString(payload.id), content: payload.content, observedAt: optionalString(payload.observed_at) }];
        if (!Array.isArray(payload.records) && payload.content === undefined) {
          throw new AppError("empty_batch", "Provide content or records");
        }
        const stored = await this.service.storeEntities({
          type: payload.type,
          records,
          createType: optionalBoolean(payload.create_type),
          typeDescription: optionalString(payload.type_description),
          rememberAlias: optionalString(payload.remember_alias),
          client,
        });
        if (stored.status === "type_negotiation_required") {
          return json(409, apiErrorBody("type_negotiation_required", stored.message, false, stored));
        }
        if (stored.status === "type_pending") {
          return json(409, apiErrorBody("type_pending", stored.message, true, stored));
        }
        return json(201, stored);
      }
      if (path === "/v1/records" && method === "GET") {
        const type = url.searchParams.get("type");
        if (!type) throw new AppError("invalid_type", "type is required");
        const listed = await this.service.listEntities({
          type,
          limit: queryNumber(url, "limit"),
          cursor: url.searchParams.get("cursor") ?? undefined,
          from: url.searchParams.get("from") ?? undefined,
          to: url.searchParams.get("to") ?? undefined,
        });
        if (listed.status === "unknown_type") {
          return respond(json(404, apiErrorBody("unknown_type", listed.message, false, listed)));
        }
        return respond(json(200, listed));
      }
      if (path === "/v1/batch/records/get" && method === "POST") {
        const payload = asObject(parseJson(body));
        if (!Array.isArray(payload.ids) || payload.ids.some((id) => typeof id !== "string")) {
          throw new AppError("empty_batch", "ids must be an array of strings");
        }
        return json(200, await this.service.getEntities(payload.ids as string[]));
      }
      if (path === "/v1/batch/records/delete" && method === "POST") {
        const payload = asObject(parseJson(body));
        if (!Array.isArray(payload.ids) || payload.ids.some((id) => typeof id !== "string")) {
          throw new AppError("empty_batch", "ids must be an array of strings");
        }
        return json(200, await this.service.deleteEntities(payload.ids as string[]));
      }
      if (matched.route.path === "/v1/records/{id}" && method === "GET") {
        const got = await this.service.getEntity(matched.params.id!);
        if (got.status === "not_found") return respond(json(404, apiErrorBody("not_found", `Record "${matched.params.id}" was not found`, false, got)));
        return respond(json(200, got));
      }
      if (matched.route.path === "/v1/records/{id}" && method === "PATCH") {
        const payload = asObject(parseJson(body));
        const updated = await this.service.updateEntity({
          id: matched.params.id!,
          content: payload.content,
          type: optionalString(payload.type),
          observedAt: optionalString(payload.observed_at),
          client,
        });
        if (updated.status === "not_found") {
          return json(404, apiErrorBody("not_found", `Record "${matched.params.id}" was not found`, false, updated));
        }
        if (updated.status === "type_negotiation_required") {
          return json(409, apiErrorBody("type_negotiation_required", updated.message, false, updated));
        }
        return json(200, updated);
      }
      if (matched.route.path === "/v1/records/{id}" && request.method === "DELETE") {
        const deleted = await this.service.deleteEntity(matched.params.id!);
        if (deleted.status === "not_found") {
          return json(404, apiErrorBody("not_found", `Record "${matched.params.id}" was not found`, false, deleted));
        }
        return json(200, deleted);
      }
      if (matched.route.path === "/v1/records/{id}/related") {
        const related = await this.service.getRelated(matched.params.id!);
        if (related.status === "not_found") {
          return respond(json(404, apiErrorBody("not_found", `Record "${matched.params.id}" was not found`, false, related)));
        }
        return respond(json(200, related));
      }
      if (matched.route.path === "/v1/records/{id}/history") {
        const history = await this.service.getEntityHistory(matched.params.id!);
        if (history.status === "not_found") {
          return respond(json(404, apiErrorBody("not_found", `Record "${matched.params.id}" was not found`, false, history)));
        }
        return respond(json(200, history));
      }
      if (matched.route.path === "/v1/records/{id}/unmerge") {
        return json(200, await this.service.unmergeEntity(matched.params.id!));
      }
      if (path === "/v1/search") {
        const payload = method === "POST" ? asObject(parseJson(body)) : {};
        const query = method === "GET" ? url.searchParams.get("query") ?? "" : optionalString(payload.query) ?? "";
        const searched = await this.service.searchEntities({
          query,
          type: method === "GET" ? url.searchParams.get("type") ?? undefined : optionalString(payload.type),
          limit: method === "GET" ? queryNumber(url, "limit") : typeof payload.limit === "number" ? payload.limit : undefined,
          cursor: method === "GET" ? url.searchParams.get("cursor") ?? undefined : optionalString(payload.cursor),
          from: method === "GET" ? url.searchParams.get("from") ?? undefined : optionalString(payload.from),
          to: method === "GET" ? url.searchParams.get("to") ?? undefined : optionalString(payload.to),
        });
        return respond(json(200, searched));
      }
      if (path === "/v1/ask") {
        const payload = asObject(parseJson(body));
        if (typeof payload.question !== "string" || typeof payload.query !== "string") {
          throw new AppError("invalid_json", "question and query are required");
        }
        return json(200, await this.service.askEntities({
          question: payload.question,
          query: payload.query,
          type: optionalString(payload.type),
        }));
      }

      return json(404, apiErrorBody("not_found", "Unknown path"));
    } catch (error) {
      if (error instanceof InvalidPathError) {
        return json(400, apiErrorBody("invalid_path", "Path is malformed"));
      }
      if (error instanceof AppError) {
        return json(statusForAppError(error), apiErrorBody(error.code, error.message, error.retryable));
      }
      throw error;
    }
  }
}
