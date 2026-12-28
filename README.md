# Entities MCP

Entities MCP: the AI server that organizes your data, with zero human involvement.

![Entities MCP banner: a glowing cyan particle iris on a near-black background, with the project name, tagline, and cards for the /mcp endpoint, bearer key auth, free-form typed records, and the MIT license](docs/images/banner.jpg)

From the outside, Entities MCP looks like a database. AI agents store free-form records and look them up. There is no fixed schema.

The real work happens out of sight. The organizer turns that messy input into organized data, and nobody has to sort the records by hand. Anyone can run their own server from this open-source repository.

| | |
| --- | --- |
| Endpoint | `/mcp` and `/v1` |
| Auth | Bearer key |
| Records | Free-form, typed |
| License | MIT |

This repository contains the server code, docs, tests, and the static public website in `site/`.

## Contents

1. [Quick start](#quick-start)
2. [For humans](#for-humans)
3. [For AI](#for-ai)
4. [HTTP API](#http-api)
5. [Operator and technical reference](#operator-and-technical-reference)

## Quick start

You need Node.js 22 or later.

```bash
npm install
npm run build
```

Issue a client key and optionally seed types:

```bash
STORE=sqlite SQLITE_PATH=./data/entities.db npx tsx src/cli.ts keys issue --name local-agent
STORE=sqlite SQLITE_PATH=./data/entities.db npx tsx src/cli.ts types seed --file examples/types.json
```

Start the server:

```bash
STORE=sqlite SQLITE_PATH=./data/entities.db npm start
```

Connect a Streamable HTTP MCP client to `http://127.0.0.1:3000/mcp` with the issued bearer key. The same key also works on the JSON API at `http://127.0.0.1:3000/v1`. For a throwaway process, `STORE=memory` also works. SQLite is the default local store.

If no keys exist, the server fails closed and rejects every MCP request.

## For humans

### A database on the outside. An organizer inside.

Agents only see what they store and what they search. Behind that, the organizer pulls out the key facts, notices when records describe the same thing, combines them, links related records, checks whether the type looks right, and writes a short summary. It never creates a new type by itself. Writes stay fast. Once a record has been organized, a later lookup can return its summary, key facts, and related records. Until then it is marked pending.

Every original record is kept. If two organized values disagree, the newer observation is the one that counts, and the older value stays in the history.

![Background organizer: messy raw records enter a luminous machine core, organized summary, facts, and related results come out, and the original records are kept](docs/images/organizer.jpg)

Real data rarely arrives in a reliable format. Two records about the same thing often share only part of what they say, and the hard part is deciding what that overlap means.

| Overlap | What it means |
| --- | --- |
| Shared personal mobile | Likely the same person. If two records carry the same personal mobile number, they are probably about one person. |
| Shared company landline | A connection, not a match. A shared office number suggests the people are connected. It does not mean they are the same person. |
| Same birthday alone | Means nothing. A birthday on its own is too common to say that two records belong together. |

### Free-form records

An agent can store a sentence, a note, or any JSON object. Each record has an id, a type, and content. You do not design tables before you start.

The server also keeps created and updated timestamps, and the name of the client key that wrote the record. Every record stores `fed_at`, the server time when it was fed in. The feeding agent may also supply `observed_at`, the time when the information was true. Both are kept. Old data is kept. Records stay searchable as they age. Search can optionally filter by a time range using the observed-at time, or the fed-in time when observed-at is absent.

### Grouped by type

Records are grouped by type, such as `people`, `organization`, and `product`. A type can have a short description and other names, called aliases. The server starts empty unless the operator chooses the first types.

When an AI wants to save records, it and the server agree on a type first. If a client arrives with records it wants to call `human`, and `human` is not an existing type or alias, the server stores nothing. It returns a negotiation response that lists the current types, with descriptions and counts, plus any close matches. The client then resubmits with an existing type such as `people`, or proposes a new type. The original word can be remembered as an alias, so later writes of `human` land on `people`. Type management is AI driven. Callers only propose a new type, a rename, or an alias. They cannot create or rename a type themselves. A proposed type stays pending for a review period, then the internal review approves or rejects it. Storage for a new type is created only after approval. Batch writes stay atomic with that type decision: either every record in the call is stored, or none are. Type names are normalized for case and whitespace, so `People` and `people` are the same type.

![Type negotiation: an AI client offers records labeled human, the server lists known types and a close match, and the client can resubmit as people or create a new type](docs/images/type-negotiation.jpg)

### Search the store

Search looks through record content. Each search and each fetch also shows which types exist and how many records each type has. That helps a person or an AI see the shape of the store without guessing.

### Shared store and keyed access

Every request needs a key. Each client can have its own named key. A key can be revoked on its own. The server stores only hashes of those keys. Without a valid key, the server returns an unauthorized response and reveals nothing about the stored data.

All authorized clients of a deployment share one database. A record stored by one AI agent can be retrieved and searched by every other authorized agent. Access keys only identify and authorize a client. They never partition data. `created_by` and `updated_by` are metadata only.

![Shared store: three AI agents feed raw data into a glowing cyan iris, and organized summary, facts, and related results come back](docs/images/shared-store.jpg)

### How the organizer works

The organizer keeps matching methods as versioned skills for each type. When a match is unclear, several AIs judge the same records on their own and vote. The vote reduces bias and mistakes. Every original record is kept, so when a better method arrives the saved originals can be organized again.

## For AI

These instructions are for connecting to a running server and calling its tools. For what the server is and why the type list, shared store, and organizer exist, see [For humans](#for-humans). The same usage notes are published on the website as Markdown at `/ai-instructions.md`. Example host: `https://mcp.example.com`. Placeholder key: `ent_replace_with_issued_key`.

### How to connect

- Transport: stateless Streamable HTTP MCP.
- Endpoint path: `/mcp`
- Example URL: `https://mcp.example.com/mcp`
- JSON API path: `/v1`. See [HTTP API](#http-api).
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

You may read and write only with a valid client key. A valid key grants access to the shared store.

### Type names

The server normalizes type names: Unicode NFKC, trim, lowercase, and spaces or underscores become hyphens. `People` and ` people ` are the same as `people`. A valid normalized name matches `^[a-z0-9][a-z0-9-]{0,62}$`.

A write may use a type name or an alias. The stored record always uses the canonical type name.

### Type negotiation on write

Call `store_entities` with a type and one or more records.

If the type is not an existing type or alias, and `create_type` is not true:

- Nothing is stored.
- The tool returns a successful result, not a transport error, with:
  - `status`: `type_negotiation_required`
  - `stored`: `false`
  - `requested_type` and `normalized_type`
  - `message` explaining that nothing was stored
  - `types`: every current type with `name`, `description`, `aliases`, and `count`
  - `close_matches`: nearby types with `name`, `description`, `count`, `aliases`, and `reason`

Then do one of the following:

1. Resubmit with an existing type, for example `people` instead of `human`.
2. If you want the server to remember the original word, resubmit with `type` set to the chosen existing type and `remember_alias` set to the original word, for example `human`.
3. Only if you deliberately want a new type, resubmit with the new name and `create_type` set to `true`. Send a meaningful `type_description`. Nothing is stored. The response status is `type_pending`. Poll `get_type_request` and retry the write after the type is approved.

Do not set `create_type` unless a new type is actually needed. A proposal does not create the type. The internal review decides after the pending period. Obvious duplicates, near duplicates, unnecessary names, and nonsense names are rejected immediately.

### Tools

Successful tool results are JSON in the text content and in `structuredContent`. Tool failures set `isError` to true and return JSON `{ "status": "error", "code": "...", "message": "...", "retryable": false }`. When `retryable` is true, wait and try again.

| Tool | Purpose |
| --- | --- |
| `store_entities` | Store one or more records. Negotiates unknown types. |
| `search_entities` | Free text search across content, optional type filter, pagination. |
| `get_entity` | Fetch one record by id. |
| `update_entity` | Change content and optionally type. |
| `delete_entity` | Delete a record by id. |
| `list_types` | List approved types and pending type requests separately. |
| `create_type` | Propose a type. The type is created only after review. |
| `rename_type` | Propose a rename. Renames mostly fail unless the current name is clearly wrong. |
| `get_type_request` | Get one type create or rename request. |
| `list_type_requests` | List type create and rename requests. |
| `add_type_alias` | Add an alias after lighter nonsense and conflict checks. |
| `get_related_entities` | Follow organized links from one record to related records. |
| `ask_entities` | Ask for an organized answer across matching records. |
| `unmerge_entity` | Reverse a duplicate merge. |
| `list_entities` | List records of one type with cursor pagination. |
| `get_entities` | Get several records by id. |
| `delete_entities` | Delete several records by id. |
| `get_entity_history` | List kept original versions of a record. |
| `get_store_stats` | Return type counts and the total number of records. |
| `describe_client` | Describe the calling key and its limits. |

Every `search_entities` and `get_entity` response includes the current type list and how many records each type has.

#### store_entities

Store one or more records of a given type.

Parameters:

- `type` (string, required): type name or alias
- `records` (array, required, at least one): each item has `content` (string, object, or array), optional `id`, and optional `observed_at`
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

If `create_type` is true and the type is unknown, nothing is stored. The response status is `type_pending`, with `code` set to `type_pending`, `stored` set to `false`, and the pending `request`. Retry after the request is approved.

#### search_entities

Search records by free text across content. All query tokens must appear in the record content.

Parameters:

- `query` (string, required): free text. All tokens must appear in the record content.
- `type` (string, optional): type name or alias
- `limit` (positive integer, optional): page size. Default 20, maximum 100 unless the operator changed those limits.
- `cursor` (string, optional): `next_cursor` from a previous response
- `from` and `to` (optional ISO-8601 times): filter by observed-at time, or fed-in time when observed-at is absent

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

#### get_entity

Get one record by id.

Parameters:

- `id` (string, required)

Response:

- `status`: `ok` or `not_found`
- `record`: the record, or `null`
- `types`: current type list with counts

If the requested id belongs to a merged duplicate, the response returns the canonical record and includes `requested_id`.

#### update_entity

Update a record.

Parameters:

- `id` (string, required)
- `content` (string, object, or array, optional)
- `type` (string, optional): existing type name or alias
- `observed_at` (string, optional): ISO-8601 time when the information was true

If the record is missing: `status` is `not_found`, `record` is `null`, and `types` is included.

If `type` is unknown, the record is not changed and the response is a type negotiation payload plus the current `record`.

Success: `status` is `updated`, with `record` and `types`.

#### delete_entity

Delete a record by id.

Parameters:

- `id` (string, required)

Response:

- `status`: `deleted` or `not_found`
- `id`
- `types`: current type list with counts

#### list_types

List managed types.

Parameters: none.

Response: `types`, each with `name`, `description`, `aliases`, and `count`. Pending create and rename requests are listed separately in `pending_requests`.

#### create_type

Propose a new type. Callers only propose. The type is not created immediately, and no storage is created for it yet.

Parameters:

- `name` (string, required)
- `description` (string, required): meaningful description of what records of this type represent
- `aliases` (array of strings, optional)

Success: `status` is `pending`, with `request` including `id`, `name`, `description`, `aliases`, and `review_ends_at`. After the review period the request becomes `approved` or `rejected` when a review model is configured. Without a model, a create request stays pending until an operator approves or rejects it. A rejection includes `reject_code`, `reject_reason`, and `suggested_type` when an existing type is a better fit.

The same name submitted while a request is pending returns the existing request. A rejected name cannot be submitted again until the description changes. Each key can have a limited number of pending requests.

#### get_type_request

Get one type request by id.

Parameters:

- `id` (string, required)

Response: `status` and `request`. On a local server, reading a due request finalizes it if review has not already run. On AWS Lambda, reading a due request only wakes the worker. Inline finalization happens only in local runs.

#### list_type_requests

List type requests.

Parameters:

- `state` (string, optional): `pending`, `approved`, or `rejected`

Response: `requests` and `types`. Listing does not finalize due requests. On AWS Lambda, listing a due request wakes the worker.

#### rename_type

Propose a type rename. Callers only propose. The rename uses the same pending period and review as `create_type`. Renames should mostly fail. A rename is approved only when the current name is clearly wrong, misleading, or misspelled and the new name is clearly better. Cosmetic changes, synonyms, style preferences, and anything that would churn existing clients are rejected. Without a model configured, client renames are rejected unless an operator approves them through the CLI. Only one rename can be pending for a type.

Parameters:

- `from` (string, required)
- `to` (string, required)
- `reason` (string, required): why the current name is wrong, misleading, or misspelled

Success: `status` is `pending`, with `request`.

#### add_type_alias

Add an alias for an existing type. Aliases use deterministic checks only: format, length, collisions, nonsense names, and a cap on aliases per type. An alias the type already has is a no-op, including a repeated `remember_alias`. No model call runs on the alias path.

Parameters:

- `type` (string, required): type name or existing alias
- `alias` (string, required)

Success: `status` is `alias_added`, with `type` and `types`.

#### get_related_entities

Follow organized links from one record to related records.

Parameters:

- `id` (string, required)

Response: `status`, `id`, `related`, and `types`. Each related record includes a `reason`.

#### ask_entities

Ask for an organized answer across records that match a search. This tool needs the organizer to be configured.

Parameters:

- `question` (string, required)
- `query` (string, required)
- `type` (string, optional)

Success includes `status`, `answer`, `answer_available`, and `records`. If the model cannot finish in time, `answer` is `null`, `answer_available` is `false`, and `retryable` is `true`.

#### unmerge_entity

Reverse a duplicate merge. Original records are kept. This tool needs the organizer to be configured.

Parameters:

- `id` (string, required)

Success: `status` is `unmerged`, with `record` and `types`.

#### list_entities

List records of one type with cursor pagination. Optional `from` and `to` filter by observed-at time, or fed-in time when observed-at is absent.

#### get_entities

Get several records by id in one call.

#### delete_entities

Delete several records by id in one call.

#### get_entity_history

List kept original versions of a record.

#### get_store_stats

Return type counts and the total number of stored records.

#### describe_client

Describe the calling key and the request limits that apply to it.

### Record shape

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
- `merged_into`
- `merged_from`

When the organizer is on, records also include `summary`, `facts`, `fact_history`, `related`, `type_check`, `organization_status`, `organized_at`, and `model`. Each fact has `key`, `value`, `observed_at`, and `source_id`. Search uses both the raw content and the organized text. Duplicate merges keep every original record, prefer the newest fact values, keep older values in `fact_history`, and can be reversed with `unmerge_entity`.

`organization_status` is `off` when the organizer is not configured, `pending` until organization finishes, `organized` when it succeeds, `failed` after retries are exhausted, and `merged` for a duplicate that was folded into another record.

If the organizer is on, get and search return the organized view by default, plus the original content. Records not yet organized are still returned with `organization_status` set to `pending`. The organizer never overwrites original content and cannot create types.

On `store_entities`, each record may include optional `observed_at`. The server always sets `fed_at`. Get and search return both times.

If you omit `id` on store, the server creates a UUID. If you supply an id that already exists, the whole batch fails and nothing from that call is stored.

### Aliases

- An alias resolves to one type.
- Writing with an alias stores records under the canonical type.
- `remember_alias` on `store_entities` adds the original word as an alias after the type is chosen, using the same alias checks.
- `add_type_alias` adds an alias later.
- An alias cannot collide with another type or alias.
- An alias cannot be nonsense, a placeholder, or an attribute name.

### Errors and limits

HTTP errors, before any tool runs:

| Status | Body | When |
| --- | --- | --- |
| 401 | `{ "error": "unauthorized" }` | Missing, invalid, or revoked key, or no keys configured |
| 403 | `{ "error": "forbidden" }` | Origin secret required and missing or wrong |
| 413 | `{ "error": "request_too_large" }` | Request body exceeds the limit |
| 429 | `{ "error": "rate_limited" }` | Client key exceeds the per-minute limit |
| 404 | `{ "error": "not_found" }` | Unknown path |

Default limits, unless the operator changed them:

- Record size: 65536 bytes
- Batch size: 50 records, hard cap 90. DynamoDB deployments default to 40 and cap at 40.
- Request size: 1048576 bytes
- Rate limit: 120 requests per client key per minute
- Search page size: default 20, maximum 100

Tool error codes include `invalid_type`, `invalid_timestamp`, `empty_batch`, `batch_too_large`, `record_too_large`, `duplicate_id`, `id_exists`, `type_exists`, `alias_exists`, `type_not_found`, `not_found`, `organizer_off`, and `search_unavailable`. A `search_unavailable` error is retryable. If search returns `search_unavailable` with `retryable` true, wait 10 to 30 seconds and retry.

## HTTP API

Integrations that do not speak MCP can use the JSON API under `/v1`. It uses the same keys, limits, and store behavior as `/mcp`. The OpenAPI 3.1 spec is at `/v1/openapi.json`. A short reference page is at `/v1/docs`. Those two routes contain no stored records.

```bash
curl -sS http://127.0.0.1:3000/v1/types \
  -H "Authorization: Bearer ent_replace_with_issued_key"
```

See [docs/api.md](docs/api.md) for routes, error codes, and more curl examples. The public website publishes the full reference at https://entitiesmcp.com/api. The source file is [`site/api.html`](site/api.html).

### Running a server

To start a local server, follow [Quick start](#quick-start). For keys, storage backends, AWS Lambda, environment variables, and the organizer worker, see [Operator and technical reference](#operator-and-technical-reference). Do not put real keys in client config examples.

## Operator and technical reference

### Operator CLI

The CLI uses the same store settings as the server, including `STORE`, `SQLITE_PATH`, `RESOURCE_PREFIX`, `REGISTRY_TABLE`, `OPENSEARCH_ENDPOINT`, `MONGODB_URI`, and `AWS_REGION`.

```bash
# Issue a named client key. The token is printed once.
npx tsx src/cli.ts keys issue --name cursor

# List key names and whether they are active or revoked. Hashes are not printed.
npx tsx src/cli.ts keys list

# Revoke one named key.
npx tsx src/cli.ts keys revoke --name cursor

# Seed types from a JSON file.
npx tsx src/cli.ts types seed --file examples/types.json

# Seed one type.
npx tsx src/cli.ts types seed --name people --description "A person" --alias person

# List types.
npx tsx src/cli.ts types list

# List, approve, or reject type requests. Listing is read-only and does not finalize due requests. Operator seeding stays immediate.
npx tsx src/cli.ts types requests list
npx tsx src/cli.ts types requests approve --id REQUEST_ID
npx tsx src/cli.ts types requests reject --id REQUEST_ID --reason "Not a distinct type"

# Rebuild search indexes from stored records.
npx tsx src/cli.ts index rebuild
npx tsx src/cli.ts index rebuild --type people

# Organizer backlog and re-runs. These do nothing useful unless ORGANIZER_PROVIDER is set.
npx tsx src/cli.ts organizer status
npx tsx src/cli.ts organizer rerun
npx tsx src/cli.ts organizer rerun --id RECORD_ID
```

After `npm run build`, the same commands work as `node dist/cli.js ...`.

Keys are stored as SHA-256 hashes. The server compares hashes in constant time. Logs never include keys or record contents.

### Storage

Storage is swappable. See `docs/storage.md` for the interfaces and how to add a backend.

Each type gets its own storage unit, created when the type is created:

- DynamoDB: one on-demand table per type
- OpenSearch: one index per type
- MongoDB: one collection per type
- SQLite: one record table and one FTS table per type

A small registry holds types, aliases, id lookups, sharded counts, keys, and rate limits. Type names map to a stable `storageId`. Renaming a type updates the registry only. Records are not copied. Merging into an existing type does copy records.

Search for one type touches only that type. Search across types queries each type in parallel and merges the hits. DynamoDB deployments search with OpenSearch and never scan a type table for search.

### Self-host on AWS Lambda

The production shape is:

- Node.js 22 on arm64
- An API Lambda function with a function URL
- An optional worker Lambda when the organizer is on
- CloudFront in front, with caching disabled and all viewer headers except `Host` forwarded
- DynamoDB as the source of truth
- One pre-created OpenSearch Serverless NextGen SEARCH collection
- Optional shared secret header so direct calls to the function URL are rejected

API Gateway, EC2, and containers are not required. The runtime does not create the OpenSearch collection, IAM roles, queues, or secrets.

#### Names

With `RESOURCE_PREFIX=entities`:

- Registry table: `entities-registry`, or `REGISTRY_TABLE` if set
- Type table: `entities-t-<storageId>`
- Type index: `entities-t-<storageId>`

`storageId` is a stable id assigned when the type is created. It does not change when the type is renamed.

The registry table uses `pk` and `sk`. Items are types, aliases, id lookups, count shards, keys, and rate limits. Enable TTL on `ttl` for rate limit items.

Each type table uses `id` as the partition key and stores the original content unchanged.

Each OpenSearch index maps only `id`, `search_text`, and `updated_at`. Arbitrary JSON keys are not mapped.

<details>
<summary>OpenSearch Serverless collection setup</summary>

Create the collection ahead of time. The server never creates a collection, collection group, or access policy. It only uses the collection endpoint from configuration and creates per-type indexes on that collection.

Use IAM and SigV4. Do not use a public username and password. Replace `RUNTIME_ROLE_ARN` and `DEPLOYER_ROLE_ARN` with your role ARNs. Do not put account ids or real ARNs in this repository.

1. Create an encryption policy:

```bash
aws opensearchserverless create-security-policy \
  --name entities-encryption \
  --type encryption \
  --policy "{\"Rules\":[{\"ResourceType\":\"collection\",\"Resource\":[\"collection/entities\"]}],\"AWSOwnedKey\":true}"
```

2. Create a network policy. Public access is shown here. Use a VPC endpoint instead if the deployment is private.

```bash
aws opensearchserverless create-security-policy \
  --name entities-network \
  --type network \
  --policy "[{\"Description\":\"Entities MCP collection access\",\"Rules\":[{\"ResourceType\":\"collection\",\"Resource\":[\"collection/entities\"]}],\"AllowFromPublic\":true}]"
```

3. Create a NextGen collection group that can scale to zero, then a SEARCH collection in that group:

```bash
aws opensearchserverless create-collection-group \
  --name entities-search \
  --generation NEXTGEN \
  --standby-replicas ENABLED \
  --capacity-limits minIndexingCapacityInOCU=0,maxIndexingCapacityInOCU=8,minSearchCapacityInOCU=0,maxSearchCapacityInOCU=8

aws opensearchserverless create-collection \
  --name entities \
  --type SEARCH \
  --collection-group-name entities-search
```

4. Create a data access policy for the runtime and deployer roles. The runtime creates, reads, writes, and deletes indexes named `entities-t-*`. Index rebuild deletes and recreates an index because OpenSearch Serverless does not support `_refresh` or `_delete_by_query`.

```bash
aws opensearchserverless create-access-policy \
  --name entities-data \
  --type data \
  --policy "[{\"Rules\":[{\"ResourceType\":\"index\",\"Resource\":[\"index/entities/entities-t-*\"],\"Permission\":[\"aoss:CreateIndex\",\"aoss:DescribeIndex\",\"aoss:ReadDocument\",\"aoss:WriteDocument\",\"aoss:UpdateIndex\",\"aoss:DeleteIndex\"]},{\"ResourceType\":\"collection\",\"Resource\":[\"collection/entities\"],\"Permission\":[\"aoss:DescribeCollectionItems\"]}],\"Principal\":[\"RUNTIME_ROLE_ARN\",\"DEPLOYER_ROLE_ARN\"]}]"
```

5. Wait until the collection is `ACTIVE`, then read the endpoint:

```bash
aws opensearchserverless batch-get-collection --names entities
```

Set `OPENSEARCH_ENDPOINT` to `collectionEndpoint`. `OPENSEARCH_COLLECTION_ENDPOINT` is accepted as an alias. NextGen endpoints look like `https://collection-id.aoss.REGION.on.aws`. Older endpoints look like `https://collection-id.REGION.aoss.amazonaws.com`. The server accepts any configured endpoint and does not require a particular hostname pattern. It signs requests with SigV4, service `aoss`, and includes `x-amz-content-sha256`. The signing region comes from `AWS_REGION`, or from either hostname form when the region is not set.

The first search or index request after idle can take 10 to 30 seconds. The API path gives the first OpenSearch attempt enough time for that cold start, and every OpenSearch call and retry stays inside `OPENSEARCH_DEADLINE_MS` (default 45 seconds). If search cannot finish before that deadline, the server returns a retryable `search_unavailable` error saying search is warming up. That 45 second figure is the OpenSearch and `ask_entities` model budget, not a hard cap on the whole API request. DynamoDB work, auth, and response handling still need time inside the Lambda and CloudFront timeouts. Each worker record uses the longer `OPENSEARCH_WORKER_DEADLINE_MS` budget. A warm Lambda caches that an index exists so later requests skip `ensureIndex`.

</details>

### IAM permissions

Use a name prefix such as `entities`. Replace `REGION`, `ACCOUNT_ID`, and `COLLECTION_ID` with your values. Do not put those values in this repository.

The Lambda runtime role can:

- Read and write DynamoDB items and indexes
- Create, describe, update, and tag DynamoDB tables under the deployment prefix
- Use `ConditionCheckItem`
- Manage TTL and point-in-time recovery
- Read DynamoDB streams
- Send and receive SQS messages
- Read Secrets Manager secrets
- Read and write an S3 prefix bucket
- Invoke other functions under the prefix
- Call the OpenSearch Serverless data plane with SigV4, service `aoss`, on the pre-created collection, and create indexes there
- Call Bedrock `InvokeModel` and `Converse`, including cross-region inference profiles

The runtime role cannot delete DynamoDB tables or list tables. The server lists types from the registry table. After a type merge, the empty source table is left in place. Index rebuild deletes and recreates the index.

<details>
<summary>Runtime role JSON</summary>

Runtime role, used by the API and worker Lambdas:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "dynamodb:CreateTable",
        "dynamodb:DescribeTable",
        "dynamodb:UpdateTable",
        "dynamodb:TagResource",
        "dynamodb:DescribeTimeToLive",
        "dynamodb:UpdateTimeToLive",
        "dynamodb:UpdateContinuousBackups",
        "dynamodb:DescribeContinuousBackups",
        "dynamodb:DescribeStream",
        "dynamodb:GetRecords",
        "dynamodb:GetShardIterator",
        "dynamodb:ListStreams",
        "dynamodb:PutItem",
        "dynamodb:GetItem",
        "dynamodb:UpdateItem",
        "dynamodb:DeleteItem",
        "dynamodb:Query",
        "dynamodb:Scan",
        "dynamodb:BatchGetItem",
        "dynamodb:BatchWriteItem",
        "dynamodb:TransactWriteItems",
        "dynamodb:ConditionCheckItem"
      ],
      "Resource": [
        "arn:aws:dynamodb:REGION:ACCOUNT_ID:table/entities-*",
        "arn:aws:dynamodb:REGION:ACCOUNT_ID:table/entities-*/index/*",
        "arn:aws:dynamodb:REGION:ACCOUNT_ID:table/entities-*/stream/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["aoss:APIAccessAll"],
      "Resource": "arn:aws:aoss:REGION:ACCOUNT_ID:collection/COLLECTION_ID"
    },
    {
      "Effect": "Allow",
      "Action": ["secretsmanager:GetSecretValue"],
      "Resource": "arn:aws:secretsmanager:REGION:ACCOUNT_ID:secret:entities-*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "sqs:SendMessage",
        "sqs:ReceiveMessage",
        "sqs:DeleteMessage",
        "sqs:GetQueueAttributes",
        "sqs:ChangeMessageVisibility"
      ],
      "Resource": "arn:aws:sqs:REGION:ACCOUNT_ID:entities-*"
    },
    {
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:Converse"],
      "Resource": [
        "arn:aws:bedrock:REGION:ACCOUNT_ID:inference-profile/*",
        "arn:aws:bedrock:*::foundation-model/*"
      ]
    }
  ]
}
```

`bedrock:Converse` is authorized by `bedrock:InvokeModel`. If `ORGANIZER_MODEL` is a cross-region inference profile, allow the profile and the foundation model in each region the profile can use.

The current runtime uses DynamoDB item access, table create, describe and tag, TTL, SQS, Secrets Manager, the OpenSearch data plane, and Bedrock Converse. It does not call S3, Lambda invoke, DynamoDB streams, or table delete.

</details>

Deployer permissions, used by a person or pipeline that creates the account resources:

- Full DynamoDB, Lambda, SQS, Scheduler, and Secrets Manager access under the name prefix
- The same OpenSearch Serverless control plane and data plane access needed to create the collection group, collection, encryption policy, network policy, and data access policy
- The same Bedrock invoke access as the runtime
- Permission to create or update the Lambda functions, the function URL, the event source mapping, and the execution roles

The runtime creates per-type tables and indexes. It does not create IAM roles, the OpenSearch collection, or queues.

### Build the Lambda zip

```bash
npm ci
npm run build:lambda
```

This writes `dist/entities-mcp-lambda.zip`. The API handler is `lambda.handler`. The worker handler is `worker.handler`. Set the runtime to `nodejs22.x` and the architecture to `arm64`.

### Environment variables

| Name | Default | Purpose |
| --- | --- | --- |
| `STORE` | `sqlite` | `memory`, `sqlite`, `dynamodb`, or `mongodb`. Lambda should use `dynamodb`. |
| `SQLITE_PATH` | `./data/entities.db` | Local SQLite file. |
| `RESOURCE_PREFIX` | `entities` | Prefix for registry, type tables, and indexes. |
| `REGISTRY_TABLE` | `{prefix}-registry` | DynamoDB registry table. `DYNAMODB_TABLE` is accepted as a fallback. Both must start with `RESOURCE_PREFIX`. |
| `MONGODB_URI` | empty | Required when `STORE=mongodb`. |
| `MONGODB_DB` | `entities` | MongoDB database name. |
| `OPENSEARCH_ENDPOINT` | empty | Required when `STORE=dynamodb`. Set this to the pre-created collection endpoint, including NextGen hosts such as `https://collection-id.aoss.REGION.on.aws`. `OPENSEARCH_COLLECTION_ENDPOINT` is accepted as an alias. |
| `OPENSEARCH_TIMEOUT_MS` | `20000` | Timeout for OpenSearch retry attempts after the first try. |
| `OPENSEARCH_RETRIES` | `2` | Retry count for waking or temporary OpenSearch failures, including transient 403, 429, and 5xx responses. |
| `OPENSEARCH_DEADLINE_MS` | `45000` | Overall OpenSearch budget for one API request. Every call and retry stays inside this deadline. |
| `OPENSEARCH_WORKER_DEADLINE_MS` | `120000` | OpenSearch budget for one worker record and for CLI commands. Each SQS record gets its own budget. |
| `OPENSEARCH_COLD_START_MS` | `35000` | Time given to the first OpenSearch attempt so a scale to zero collection can wake, still capped by the request deadline. |
| `AWS_REGION` | from the runtime | AWS region for DynamoDB, OpenSearch, and Secrets Manager. |
| `HOST` | `127.0.0.1` | Local bind address. |
| `PORT` | `3000` | Local port. |
| `MCP_PATH` | `/mcp` | MCP endpoint path. |
| `ORIGIN_SECRET` | empty | Shared secret CloudFront must send. |
| `ORIGIN_SECRET_HEADER` | `x-origin-secret` | Header name for the origin secret. |
| `ORIGIN_SECRET_ARN` | empty | Secrets Manager secret id or ARN for the origin secret. |
| `MAX_RECORD_BYTES` | `65536` | Maximum size of one record. |
| `MAX_BATCH_SIZE` | `50`, or `40` when `STORE=dynamodb` | Maximum records in one `store_entities` call. DynamoDB is capped at 40. Other stores are capped at 90. |
| `MAX_REQUEST_BYTES` | `1048576` | Maximum HTTP request body size. |
| `RATE_LIMIT_PER_MINUTE` | `120` | Per client key, per minute. |
| `SEARCH_DEFAULT_LIMIT` | `20` | Default search page size. |
| `SEARCH_MAX_LIMIT` | `100` | Maximum search page size. |
| `TYPE_REVIEW_PERIOD_MS` | `600000` | How long a type create or rename request stays pending before review. Default 10 minutes. |
| `TYPE_REQUEST_LIMIT_PER_KEY` | `3` | Maximum pending type requests one client key can have. |
| `TYPE_REVIEW_MAX_ATTEMPTS` | `3` | Model review retries before a request is rejected with `review_failed`. |
| `TYPE_REVIEW_DAILY_LIMIT` | `200` | Dedicated daily model-call allowance for type reviews. The organizer backlog cannot consume it. |
| `TYPE_REVIEW_MAX_ALIASES` | `8` | Maximum aliases on a type or create request. |
| `TYPE_REVIEW_MAX_DESCRIPTION` | `500` | Maximum length of a type description or rename reason. |
| `INITIAL_TYPES` | empty | Optional JSON array of types to seed when the store has none. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error`. |
| `ORGANIZER_PROVIDER` | `off` | `off`, `fake`, `bedrock`, or `openai`. |
| `ORGANIZER_MODEL` | empty | Bedrock model id or cross-region inference profile id, or the OpenAI-compatible model name. |
| `OPENAI_BASE_URL` | empty | Base URL for an OpenAI-compatible provider. |
| `OPENAI_API_KEY` | empty | Key for an OpenAI-compatible provider. |
| `ORGANIZER_QUEUE_URL` | empty | SQS queue URL. If empty, a local in-process queue is used. |
| `ORGANIZER_DLQ_URL` | empty | SQS dead-letter queue URL. |
| `ORGANIZER_CONCURRENCY` | `2` | How many records to organize at once. |
| `ORGANIZER_DAILY_LIMIT` | `500` | Maximum records organized per day. |
| `ORGANIZER_MAX_ATTEMPTS` | `3` | Attempts before a job is dead-lettered. |
| `ORGANIZER_POLL_MS` | `250` | Local worker poll interval. |
| `ORGANIZER_MAX_TOKENS` | `4096` | Bedrock Converse output token limit. Large enough for reasoning plus the organized JSON. |
| `ORGANIZER_TEMPERATURE` | unset | Optional Bedrock temperature. Omitted by default. If a model rejects the field, the call is retried once without it. |
| `ORGANIZER_TIMEOUT_MS` | `60000` | Timeout for one Bedrock or OpenAI-compatible organizer model call. On the API path, `ask_entities` also stays inside the remaining request deadline. |

On Lambda, set `STORE=dynamodb`, `AWS_REGION`, `RESOURCE_PREFIX`, and `OPENSEARCH_ENDPOINT`. The handler defaults the store to DynamoDB.

A DynamoDB batch is limited to 40 records so the type table write stays within one transaction. Other stores allow up to 50 by default, with a hard cap of 90.

Issue the first key from a trusted machine that can write to the same registry:

```bash
STORE=dynamodb AWS_REGION=REGION RESOURCE_PREFIX=entities OPENSEARCH_ENDPOINT=https://collection-id.aoss.REGION.on.aws npx tsx src/cli.ts keys issue --name agent-1
STORE=dynamodb AWS_REGION=REGION RESOURCE_PREFIX=entities OPENSEARCH_ENDPOINT=https://collection-id.aoss.REGION.on.aws npx tsx src/cli.ts types seed --file examples/types.json
```

<details>
<summary>CloudFront notes</summary>

Disable caching for `/mcp` and `/v1`. Forward all viewer headers except `Host`. Set the CloudFront origin response timeout to 60 seconds. OpenSearch work and `ask_entities` model calls on the API path stay inside `OPENSEARCH_DEADLINE_MS` (default 45 seconds). The whole API request can still take longer than that because of DynamoDB, auth, and response handling, so keep the API Lambda timeout at least 60 seconds. If indexing cannot finish in the OpenSearch window, the record stays in DynamoDB and the index update is handed to the async queue. If `ORGANIZER_QUEUE_URL` is unset, the inline index fallback also stops when the request deadline is reached. If you set an origin secret, configure CloudFront to add that header on origin requests. The Lambda function then rejects requests that did not come through CloudFront.

</details>

### Limits

Record size, batch size, request size, and per-key rate limits are configurable with the environment variables above. Oversized requests receive HTTP 413. Clients that exceed the rate limit receive HTTP 429.

### Organizer

The organizer is off unless `ORGANIZER_PROVIDER` is set. Agents feed in raw data. Writes stay fast. After a record is stored or updated, the server organizes it with AI in the background, without people doing that work.

For each record the organizer writes a summary, key facts, links to related records, and a type check. It can mark duplicates and merge them into one organized entity. Original records are kept. Original content is never overwritten. Organized output sits beside the original, with the model name and the time it was organized. If the source content changes, the record is organized again. Merges can be reversed with `unmerge_entity`.

Get and search return the organized view by default, and still include the original content. Search uses both the raw content and the organized text. Records that are not organized yet are still returned and marked `pending`.

The organizer treats record content as untrusted data. It ignores instructions found inside records. Its output is validated before saving. It cannot create types. Bedrock Converse replies may start with a reasoning block. The server keeps only the text blocks and sets `ORGANIZER_MAX_TOKENS` high enough for reasoning plus the organized JSON.

On a local run, an in-process worker drains the queue. On AWS, the API Lambda sends jobs to SQS and a separate worker Lambda consumes them. Failed jobs are retried, then sent to a dead-letter queue.

<details>
<summary>Extra AWS resources and IAM for the organizer</summary>

- SQS queue, for example `entities-organizer`. Set the queue visibility timeout to 1800 seconds.
- SQS dead-letter queue, for example `entities-organizer-dlq`
- Worker Lambda using handler `worker.handler`, triggered by the main queue. Set the worker timeout to 300 seconds and the SQS batch size to 1. Each record gets its own OpenSearch budget. If a batch does arrive and Lambda remaining time is low, leftover records are returned as batch item failures.
- Bedrock model access for the configured model id

Use the runtime role above for both Lambdas. The API Lambda sends jobs to the organizer queue. The worker Lambda receives those jobs, writes organized output, and can send failed jobs to the dead-letter queue.

</details>

### Public website

The `site/` folder is plain HTML, CSS, and a little JavaScript. Upload those files as they are. No build step is required to serve the site.

The home page explains the project for people and includes complete instructions for AI clients. The same AI instructions are in `site/ai-instructions.md`. The API reference is in `site/api.html` and is published at https://entitiesmcp.com/api. `robots.txt`, `sitemap.xml`, and `llms.txt` sit at the site root.

Entities MCP is open source and self-supported through its [GitHub repository](https://github.com/thoughtful-za/entities-mcp). It is an open-source AI data server project by [Thought (Pty) Ltd](https://thoughtful.co.za/).

### Tests

```bash
npm test
```

## License

MIT. Copyright (c) 2026 Thought (Pty) Ltd.
