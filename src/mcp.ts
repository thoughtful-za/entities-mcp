import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { AppConfig } from "./config.js";
import { AppError } from "./errors.js";
import type { OrganizerEngine } from "./organizer/engine.js";
import { EntityService } from "./service.js";
import type { Store } from "./store/types.js";

const contentSchema = z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]);

function toolResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload as Record<string, unknown>,
  };
}

function toolError(error: unknown) {
  const message = error instanceof Error ? error.message : "Request failed";
  const code = error instanceof AppError ? error.code : "error";
  const retryable = error instanceof AppError ? error.retryable : false;
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ status: "error", code, message, retryable }) }],
  };
}

export function createEntitiesMcpHandler(store: Store, config: AppConfig, organizer: OrganizerEngine | null = null) {
  const service = new EntityService(store, config, organizer);

  return createMcpHandler(
    ({ authInfo }) => {
      const client = authInfo?.clientId ?? "unknown";
      const server = new McpServer({
        name: "entities-mcp",
        version: "0.1.0",
      });

      server.registerTool(
        "store_entities",
        {
          description:
            "Store one or more free-form records of a given type. If the type is unknown, nothing is stored and the response lists existing types so you can resubmit with an existing type or propose a new type with create_type true. A proposed type is not created immediately. The internal review decides after a pending period. If the type is pending, nothing is stored and the response status is type_pending.",
          inputSchema: z.object({
            type: z.string().describe("Type name or alias, for example people or human"),
            records: z
              .array(
                z.object({
                  id: z.string().optional().describe("Optional stable id. A UUID is created when omitted."),
                  content: contentSchema.describe("Plain text or arbitrary JSON"),
                  observed_at: z.string().optional().describe("Optional ISO-8601 time when the information was true."),
                }),
              )
              .min(1)
              .describe("Records to store together. The batch is atomic with the type decision."),
            create_type: z
              .boolean()
              .optional()
              .describe("Set true only when you deliberately want to propose a new type for review."),
            type_description: z.string().optional().describe("Meaningful description used when proposing a new type."),
            remember_alias: z
              .string()
              .optional()
              .describe("Original word to remember as an alias of the chosen type, for example human."),
          }),
        },
        async (args) => {
          try {
            return toolResult(
              await service.storeEntities({
                type: args.type,
                records: args.records.map((record) => ({
                  id: record.id,
                  content: record.content,
                  observedAt: record.observed_at,
                })),
                createType: args.create_type,
                typeDescription: args.type_description,
                rememberAlias: args.remember_alias,
                client,
              }),
            );
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "search_entities",
        {
          description:
            "Search records by free text across their content. Optionally filter by type. Every response includes the current type list and counts.",
          inputSchema: z.object({
            query: z.string().describe("Free text to match against record content"),
            type: z.string().optional().describe("Optional type name or alias"),
            limit: z.number().int().positive().optional(),
            cursor: z.string().optional().describe("Pagination cursor from a previous response"),
            from: z.string().optional().describe("Optional ISO-8601 start of the observed or fed-in time range."),
            to: z.string().optional().describe("Optional ISO-8601 end of the observed or fed-in time range."),
          }),
        },
        async (args) => {
          try {
            return toolResult(
              await service.searchEntities({
                query: args.query,
                type: args.type,
                limit: args.limit,
                cursor: args.cursor,
                from: args.from,
                to: args.to,
              }),
            );
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "get_entity",
        {
          description: "Get one record by id. The response includes the current type list and counts.",
          inputSchema: z.object({
            id: z.string(),
          }),
        },
        async ({ id }) => {
          try {
            return toolResult(await service.getEntity(id));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "update_entity",
        {
          description: "Update a record's content and optionally its type. Unknown types are not applied.",
          inputSchema: z.object({
            id: z.string(),
            content: contentSchema.optional(),
            type: z.string().optional(),
            observed_at: z.string().optional(),
          }),
        },
        async (args) => {
          try {
            return toolResult(await service.updateEntity({ id: args.id, content: args.content, type: args.type, observedAt: args.observed_at, client }));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "delete_entity",
        {
          description: "Delete a record by id.",
          inputSchema: z.object({
            id: z.string(),
          }),
        },
        async ({ id }) => {
          try {
            return toolResult(await service.deleteEntity(id));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "list_types",
        {
          description: "List managed types with descriptions, aliases, and record counts. Pending type requests are listed separately.",
          inputSchema: z.object({}),
        },
        async () => {
          try {
            return toolResult(await service.listTypes());
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "create_type",
        {
          description:
            "Propose a new type. Callers only propose. The type is not created immediately. The request stays pending for a review period, then the internal review approves or rejects it. A meaningful description is required.",
          inputSchema: z.object({
            name: z.string(),
            description: z.string().describe("Meaningful description of what records of this type represent."),
            aliases: z.array(z.string()).optional(),
          }),
        },
        async (args) => {
          try {
            return toolResult(await service.createType({ ...args, client }));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "rename_type",
        {
          description:
            "Propose a type rename. Callers only propose. Renames mostly fail. A rename is approved only when the current name is clearly wrong, misleading, or misspelled and the new name is clearly better. A reason is required.",
          inputSchema: z.object({
            from: z.string(),
            to: z.string(),
            reason: z.string().describe("Why the current name is wrong, misleading, or misspelled."),
          }),
        },
        async (args) => {
          try {
            return toolResult(await service.renameType({ ...args, client }));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "get_type_request",
        {
          description: "Get one type create or rename request by id, including pending, approved, and rejected states.",
          inputSchema: z.object({
            id: z.string(),
          }),
        },
        async ({ id }) => {
          try {
            return toolResult(await service.getTypeRequest(id));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "list_type_requests",
        {
          description: "List type create and rename requests. Optionally filter by state: pending, approved, or rejected.",
          inputSchema: z.object({
            state: z.enum(["pending", "approved", "rejected"]).optional(),
          }),
        },
        async (args) => {
          try {
            return toolResult(await service.listTypeRequests({ state: args.state }));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "add_type_alias",
        {
          description: "Add an alias for an existing type. Nonsense, attribute, duplicate, and conflicting aliases are rejected.",
          inputSchema: z.object({
            type: z.string(),
            alias: z.string(),
          }),
        },
        async (args) => {
          try {
            return toolResult(await service.addAlias(args));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "get_related_entities",
        {
          description: "Follow organized links from one record to related records.",
          inputSchema: z.object({
            id: z.string(),
          }),
        },
        async ({ id }) => {
          try {
            return toolResult(await service.getRelated(id));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "ask_entities",
        {
          description: "Ask for an organized answer across records that match a search.",
          inputSchema: z.object({
            question: z.string(),
            query: z.string(),
            type: z.string().optional(),
          }),
        },
        async (args) => {
          try {
            return toolResult(await service.askEntities(args));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "unmerge_entity",
        {
          description: "Reverse a duplicate merge and restore the original records as separate entities.",
          inputSchema: z.object({
            id: z.string(),
          }),
        },
        async ({ id }) => {
          try {
            return toolResult(await service.unmergeEntity(id));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "list_entities",
        {
          description: "List records of one type with cursor pagination. Optional time range uses observed-at, or fed-in time when observed-at is absent.",
          inputSchema: z.object({
            type: z.string().describe("Type name or alias"),
            limit: z.number().int().positive().optional(),
            cursor: z.string().optional(),
            from: z.string().optional(),
            to: z.string().optional(),
          }),
        },
        async (args) => {
          try {
            return toolResult(await service.listEntities(args));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "get_entities",
        {
          description: "Get several records by id in one call.",
          inputSchema: z.object({
            ids: z.array(z.string()).min(1),
          }),
        },
        async ({ ids }) => {
          try {
            return toolResult(await service.getEntities(ids));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "delete_entities",
        {
          description: "Delete several records by id in one call.",
          inputSchema: z.object({
            ids: z.array(z.string()).min(1),
          }),
        },
        async ({ ids }) => {
          try {
            return toolResult(await service.deleteEntities(ids));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "get_entity_history",
        {
          description: "List kept original versions of a record. The current record is included separately.",
          inputSchema: z.object({
            id: z.string(),
          }),
        },
        async ({ id }) => {
          try {
            return toolResult(await service.getEntityHistory(id));
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "get_store_stats",
        {
          description: "Return type counts and the total number of stored records.",
          inputSchema: z.object({}),
        },
        async () => {
          try {
            return toolResult(await service.getStats());
          } catch (error) {
            return toolError(error);
          }
        },
      );

      server.registerTool(
        "describe_client",
        {
          description: "Describe the calling key and the request limits that apply to it.",
          inputSchema: z.object({}),
        },
        async () => {
          try {
            const keys = await store.listKeys();
            const key = keys.find((item) => item.name === client);
            return toolResult(
              service.describeClient({
                name: client,
                noRateLimit: key?.noRateLimit === true,
              }),
            );
          } catch (error) {
            return toolError(error);
          }
        },
      );

      return server;
    },
    { responseMode: "json" },
  );
}
