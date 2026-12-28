# Entities MCP: instructions for AI agents

Entities MCP: the AI server that organizes your data, with zero human involvement.

From the outside, the server looks like a database. Agents store free-form records and look them up. When the organizer is on, organization happens in the background, out of sight of those agents.

These instructions match the Entities MCP server in https://github.com/thoughtful-za/entities-mcp. Use them when you connect to a running server. Example host: `https://mcp.example.com`. Placeholder key: `ent_replace_with_issued_key`.

## What this server is

Entities MCP stores free-form records. Each record has an id, a type, and content. Content may be plain text or any JSON value. The server also stores `created_at`, `updated_at`, `created_by` and `updated_by`.

Types are a managed list, for example `people`, `organization` and `product`. A type may have a short description and aliases. The server starts empty unless the operator seeds types.

You may read and write only with a valid client key.

If the operator has turned the organizer on, writes stay fast and organization happens in the background. Get and search then return an organized view by default, plus the original content. Records not yet organized are still returned with `organization_status` set to `pending`. The organizer never overwrites original content and cannot create types.

All authorized clients of a deployment share one database. A record stored by one AI agent can be retrieved and searched by every other authorized agent. Access keys only identify and authorize a client. They never partition data. `created_by` and `updated_by` are metadata only.

## How to connect

- Transport: stateless Streamable HTTP MCP.
- Endpoint path: `/mcp`
- Example URL: `https://mcp.example.com/mcp`
- JSON API path: `/v1`. The OpenAPI spec is at `/v1/openapi.json`.
- Every MCP request must send: `Authorization: Bearer ent_replace_with_issued_key`
- Unauthenticated requests receive HTTP 401 and learn nothing about stored data.
- If the operator configured an origin secret, direct calls that lack the shared header receive HTTP 403.

Example client config:

```json
{
  "mcpServers": {
    "entities": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ent_replace_with_issued_key"
      }
    }
  }
}
```

## Type names

The server normalises type names: Unicode NFKC, trim, lowercase, and spaces or underscores become hyphens. `People` and ` people ` are the same as `people`. A valid normalised name matches `^[a-z0-9][a-z0-9-]{0,62}$`.

A write may use a type name or an alias. The stored record always uses the canonical type name.

## Type negotiation on write

Call `store_entities` with a type and one or more records.

If the type is not an existing type or alias, and `create_type` is not true:

- Nothing is stored.
- The tool returns a successful result, not a transport error, with:
  - `status`: `type_negotiation_required`
  - `stored`: `false`
  - `requested_type` and `normalized_type`
  - `message` explaining that nothing was stored
  - `types`: every current type with `name`, `description`, `aliases` and `count`
  - `close_matches`: nearby types with `name`, `description`, `count`, `aliases` and `reason`

Then do one of the following:

1. Resubmit with an existing type, for example `people` instead of `human`.
2. If you want the server to remember the original word, resubmit with `type` set to the chosen existing type and `remember_alias` set to the original word, for example `human`.
3. Only if you deliberately want a new type, resubmit with the new name and `create_type` set to `true`. Send a meaningful `type_description`. Nothing is stored. The response status is `type_pending`. Poll `get_type_request` and retry after approval.

Type management is AI driven. Callers only propose. Do not set `create_type` unless a new type is actually needed. A proposal does not create the type. The internal review decides after a pending period.

## Tools

Successful tool results are JSON in the text content and in `structuredContent`. Tool failures set `isError` to true and return JSON `{ "status": "error", "code": "...", "message": "..." }`.

### store_entities

Store one or more records of a given type.

Parameters:

- `type` (string, required): type name or alias
- `records` (array, required, at least one): each item has `content` (string, object or array) and optional `id`
- `create_type` (boolean, optional): set true only to propose a new type for review
- `type_description` (string, optional): meaningful description used when proposing a new type
- `remember_alias` (string, optional): original word to store as an alias of the chosen type

Success response when stored:

- `status`: `stored`
- `stored`: `true`
- `type`: canonical type name
- `count`: number of records stored
- `records`: stored records
- `types`: current type list with counts

Negotiation response: see the type negotiation section. Nothing is stored.

### search_entities

Search records by free text across content.

Parameters:

- `query` (string, required): free text. All tokens must appear in the record content.
- `type` (string, optional): type name or alias
- `limit` (positive integer, optional): page size. Default 20, maximum 100 unless the operator changed those limits.
- `cursor` (string, optional): `next_cursor` from a previous response

Success response:

- `status`: `ok`
- `query`
- `type`: canonical type or `null`
- `results`: matching records
- `next_cursor`: string or `null`
- `types`: current type list with counts

If `type` is unknown:

- `status`: `unknown_type`
- `results`: empty
- `types`: current type list with counts
- `message`

Every search response includes the current types and how many records each has.

### get_entity

Get one record by id.

Parameters:

- `id` (string, required)

Response:

- `status`: `ok` or `not_found`
- `record`: the record, or `null`
- `types`: current type list with counts

Every get response includes the current types and how many records each has.

### update_entity

Update a record.

Parameters:

- `id` (string, required)
- `content` (string, object or array, optional)
- `type` (string, optional): existing type name or alias

If the record is missing: `status` is `not_found`, `record` is `null`, and `types` is included.

If `type` is unknown, the record is not changed and the response is a type negotiation payload plus the current `record`.

Success: `status` is `updated`, with `record` and `types`.

### delete_entity

Delete a record by id.

Parameters:

- `id` (string, required)

Response:

- `status`: `deleted` or `not_found`
- `id`
- `types`: current type list with counts

### list_types

List managed types.

Parameters: none.

Response: `types`, each with `name`, `description`, `aliases` and `count`. Pending requests are listed separately in `pending_requests`.

### create_type

Propose a new type. Callers only propose. The type is not created immediately.

Parameters:

- `name` (string, required)
- `description` (string, required): meaningful description
- `aliases` (array of strings, optional)

Success: `status` is `pending`, with `request` including `id`, `name`, `description`, `aliases` and `review_ends_at`. After review the request is `approved` or `rejected`.

### get_type_request

Get one type request.

Parameters:

- `id` (string, required)

### list_type_requests

List type requests.

Parameters:

- `state` (string, optional): `pending`, `approved` or `rejected`

### rename_type

Propose a type rename. Callers only propose. The request uses the same pending period as `create_type`. Renames mostly fail. Approve only when the current name is clearly wrong, misleading or misspelled and the new name is clearly better. A reason is required. Without a model, client renames are rejected unless an operator approves them. Only one rename can be pending for a type.

Parameters:

- `from` (string, required)
- `to` (string, required)
- `reason` (string, required)

Success: `status` is `pending`, with `request`.

### add_type_alias

Add an alias for an existing type. Checks are deterministic only. An alias the type already has is a no-op. Nonsense, attribute, duplicate and conflicting aliases are rejected.

Parameters:

- `type` (string, required): type name or existing alias
- `alias` (string, required)

Success: `status` is `alias_added`, with `type` and `types`.

### get_related_entities

Follow organized links from one record to related records.

Parameters:

- `id` (string, required)

Response: `status`, `id`, `related` and `types`.

### ask_entities

Ask for an organized answer across records that match a search. This tool needs the organizer to be configured.

Parameters:

- `question` (string, required)
- `query` (string, required)
- `type` (string, optional)

### unmerge_entity

Reverse a duplicate merge. Original records are kept.

Parameters:

- `id` (string, required)

### list_entities

List records of one type with cursor pagination.

Parameters:

- `type` (string, required)
- `limit` (positive integer, optional)
- `cursor` (string, optional)
- `from` and `to` (optional ISO-8601 times)

### get_entities

Get several records by id. Parameter: `ids` (array of strings, required).

### delete_entities

Delete several records by id. Parameter: `ids` (array of strings, required).

### get_entity_history

List kept original versions of a record. Parameter: `id` (string, required).

### get_store_stats

Return type counts and the total number of stored records. No parameters.

### describe_client

Describe the calling key and the request limits that apply to it. No parameters.

## Record shape

Each returned record has:

- `id`
- `type`
- `content`
- `original_content`
- `content_kind`: `text` or `json`
- `created_at`
- `updated_at`
- `fed_at`: server time when the record was fed in
- `observed_at`: optional time when the information was true
- `created_by`
- `updated_by`

When the organizer is on, records also include `summary`, `facts`, `fact_history`, `related`, `type_check`, `organization_status`, `organized_at` and `model`. Each fact has `key`, `value`, `observed_at` and `source_id`. Search uses both the raw content and the organized text. Search accepts optional `from` and `to` timestamps. Old records are never hidden because of age. Duplicate merges keep every original record, prefer the newest fact values, keep older values in `fact_history`, and can be reversed with `unmerge_entity`.

On `store_entities`, each record may include optional `observed_at`.

If you omit `id` on store, the server creates a UUID. If you supply an id that already exists, the whole batch fails and nothing from that call is stored.

## Aliases

- An alias resolves to one type.
- Writing with an alias stores records under the canonical type.
- `remember_alias` on `store_entities` adds the original word as an alias after the type is chosen.
- `add_type_alias` adds an alias later, after lighter nonsense and conflict checks.
- An alias cannot collide with another type or alias.

## Errors and limits

HTTP errors, before any tool runs:

- 401 `{ "error": "unauthorized" }` if the key is missing, invalid or revoked, or if no keys are configured
- 403 `{ "error": "forbidden" }` if an origin secret is required and missing or wrong
- 413 `{ "error": "request_too_large" }` if the request body is too large
- 429 `{ "error": "rate_limited" }` if the client key exceeds the per-minute limit
- 404 `{ "error": "not_found" }` for unknown paths

Default limits, unless the operator changed them:

- Record size: 65536 bytes
- Batch size: 50 records, hard cap 90. DynamoDB deployments default to 40 and cap at 40.
- Request size: 1048576 bytes
- Rate limit: 120 requests per client key per minute
- Search page size: default 20, maximum 100

Tool error codes include `invalid_type`, `empty_batch`, `batch_too_large`, `record_too_large`, `duplicate_id`, `id_exists`, `type_exists`, `alias_exists`, `type_not_found`, `not_found` and `search_unavailable`. A `search_unavailable` error is retryable.

## How to set up a new server

Anyone can run their own server from the GitHub project.

1. Clone https://github.com/thoughtful-za/entities-mcp
2. Use Node.js 22 or later. Run `npm install` and `npm run build`.
3. Issue a key: `STORE=sqlite SQLITE_PATH=./data/entities.db npx tsx src/cli.ts keys issue --name local-agent`
4. Optionally seed types: `STORE=sqlite SQLITE_PATH=./data/entities.db npx tsx src/cli.ts types seed --file examples/types.json`
5. Start the server: `STORE=sqlite SQLITE_PATH=./data/entities.db npm start`
6. Connect a client to `http://127.0.0.1:3000/mcp` with the issued bearer key.

If no keys exist, the server fails closed and rejects every MCP request.

Other operator commands:

- `npx tsx src/cli.ts keys list`
- `npx tsx src/cli.ts keys revoke --name local-agent`
- `npx tsx src/cli.ts types list`
- `npx tsx src/cli.ts index rebuild`
- `npx tsx src/cli.ts index rebuild --type people`

Storage is chosen with `STORE`: `sqlite`, `memory`, `dynamodb` or `mongodb`. Each type gets its own table, collection or index. Search for one type touches only that type. If search returns `search_unavailable` with `retryable` true, wait 10 to 30 seconds and retry.

The same project can run on AWS Lambda with DynamoDB and OpenSearch Serverless. Create the SEARCH collection ahead of time and set `OPENSEARCH_ENDPOINT` to that collection endpoint. See the repository README for names, environment variables, IAM permissions, collection setup and the Lambda zip build. Do not put real keys in client config examples.
