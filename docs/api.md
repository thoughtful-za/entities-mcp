# Entities API

The public reference is [`site/api.html`](../site/api.html). When the website is published, that page is https://entitiesmcp.com/api. This file matches that reference.

The server exposes a JSON API under `/v1` next to the MCP endpoint at `/mcp`. Both use the same bearer keys, origin secret, request size limits, record size limits, and per-key rate limits.

Keys stay on the operator CLI. There are no HTTP key-management routes.

Placeholder host: `https://mcp.example.com`. Placeholder key: `ent_replace_with_issued_key`.

Public routes, with no stored data:

- `GET /v1`
- `GET /v1/openapi.json`
- `GET /v1/docs`

Every other `/v1` route needs `Authorization: Bearer` and a valid key. Every GET route also accepts HEAD.

## Quick start

Issue a key with the operator CLI:

```bash
STORE=sqlite SQLITE_PATH=./data/entities.db npx tsx src/cli.ts keys issue --name docs-agent
```

Then call the API:

```bash
curl -sS https://mcp.example.com/v1/types \
  -H "Authorization: Bearer ent_replace_with_issued_key"
```

## Limits

Default limits, unless the operator changed them:

- Record size: 65536 bytes
- Batch size: 50 records, hard cap 90. DynamoDB deployments default to 40 and cap at 40.
- Request size: 1048576 bytes
- Rate limit: 120 requests per client key per minute
- Search and list page size: default 20, maximum 100

`GET /v1/me` returns the limits that apply to the calling key. A key issued with `--no-rate-limit` is not counted. HTTP 429 includes `Retry-After`.

## Errors

API errors use one JSON shape:

```json
{
  "error": {
    "code": "unauthorized",
    "message": "A valid bearer key is required",
    "retryable": false
  }
}
```

`details` is present when the server has extra payload, such as type negotiation or a not-found record result.

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_json` | Body is missing, not JSON, or not a JSON object |
| 400 | `invalid_limit` | `limit` is not a positive integer |
| 400 | `invalid_path` | A path segment is malformed |
| 400 | `invalid_type` | A type name is missing or invalid |
| 400 | `invalid_timestamp` | `observed_at`, `from`, or `to` is not ISO-8601 |
| 400 | `invalid_cursor` | The pagination cursor is invalid |
| 400 | `empty_batch` | A write or batch call has no records or ids |
| 400 | `batch_too_large` | A batch is larger than the configured batch size |
| 400 | `organizer_invalid` | Organizer output failed validation |
| 401 | `unauthorized` | Missing, invalid, or revoked key |
| 403 | `forbidden` | Origin secret required and missing or wrong |
| 404 | `not_found` | Unknown path or record |
| 404 | `type_not_found` | A named type does not exist |
| 404 | `unknown_type` | `GET /v1/records` named an unknown type |
| 405 | `method_not_allowed` | That method is not allowed on the path |
| 409 | `duplicate_id` | The same id appears twice in one batch |
| 409 | `id_exists` | A supplied record id is already stored |
| 409 | `type_exists` | The type or alias already exists |
| 409 | `alias_exists` | The alias already belongs to a type |
| 409 | `type_negotiation_required` | Unknown type on write. Nothing was stored |
| 413 | `request_too_large` | Body exceeds the request size limit |
| 413 | `record_too_large` | One record exceeds the record size limit |
| 429 | `rate_limited` | Key exceeded the per-minute limit |
| 500 | `internal_error` | The request failed unexpectedly |
| 502 | `search_failed` | Search indexing or an OpenSearch request failed |
| 502 | `organizer_provider` | The organizer model provider returned an error |
| 503 | `organizer_off` | Ask or unmerge needs the organizer |
| 503 | `organizer_timeout` | The organizer model call timed out |
| 503 | `list_unavailable` | Listing records is not available on this store |
| 503 | `search_unavailable` | Search is warming up. Retryable |

Search with an unknown type returns HTTP 200 with `status` set to `unknown_type`.

MCP tool failures set `isError` to true and return `{ "status": "error", "code": "...", "message": "...", "retryable": false }`.

## Pagination, negotiation, and timestamps

List and search return `next_cursor`. Pass it back as `cursor`. Stop when it is null. A time-filtered page can be short or empty while `next_cursor` is still present.

The server normalizes type names. A valid normalized name matches `^[a-z0-9][a-z0-9-]{0,62}$`. If a write uses an unknown type and `create_type` is not true, nothing is stored. The API returns HTTP 409 with `type_negotiation_required` and the current type list.

List responses include `type`, `records`, `next_cursor`, and `types`. The records are full record objects, not id lists.

The server always sets `fed_at`. Clients may send `observed_at`. Time filters use observed-at, or fed-in time when observed-at is absent.

## Routes

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v1` | API index |
| GET | `/v1/openapi.json` | OpenAPI 3.1 specification |
| GET | `/v1/docs` | Short HTML reference on the running server |
| GET | `/v1/me` | Calling key name and limits |
| GET | `/v1/stats` | Type counts and total records |
| GET | `/v1/types` | List types |
| POST | `/v1/types` | Create a type |
| POST | `/v1/types/{type}/rename` | Rename or merge a type |
| POST | `/v1/types/{type}/aliases` | Add an alias |
| POST | `/v1/records` | Store one record or a batch |
| GET | `/v1/records?type=` | List records of one type with an opaque cursor |
| POST | `/v1/batch/records/get` | Get several records by id |
| POST | `/v1/batch/records/delete` | Delete several records by id |
| GET | `/v1/records/{id}` | Get one record |
| PATCH | `/v1/records/{id}` | Update one record |
| DELETE | `/v1/records/{id}` | Delete one record |
| GET | `/v1/records/{id}/related` | Related records |
| GET | `/v1/records/{id}/history` | Kept original versions |
| POST | `/v1/records/{id}/unmerge` | Reverse a duplicate merge |
| GET | `/v1/search` | Search records |
| POST | `/v1/search` | Search records with a JSON body |
| POST | `/v1/ask` | Ask across matching records |

`POST /v1/records` accepts either a single record (`content`, optional `id` and `observed_at`) or `records` for a batch. Batch writes stay atomic with the type decision. The public page stores `mira-chen`, `jonas-pell`, `mira-chen-note`, `northwind-atelier`, and `harbor-lantern` before later examples read or delete those ids.

## MCP tools

Connect a Streamable HTTP client to `https://mcp.example.com/mcp` with the same bearer key.

| Tool | Purpose |
| --- | --- |
| `store_entities` | Store one or more records. Negotiates unknown types. |
| `search_entities` | Free text search, optional type filter, pagination. |
| `get_entity` | Fetch one record by id. |
| `update_entity` | Change content and optionally type. |
| `delete_entity` | Delete a record by id. |
| `list_types` | List types, descriptions, aliases, and counts. |
| `create_type` | Create a type on purpose. |
| `rename_type` | Rename a type, or merge it into an existing type. |
| `add_type_alias` | Add an alias for an existing type. |
| `get_related_entities` | Follow organized links from one record. |
| `ask_entities` | Ask for an organized answer. Needs the organizer. |
| `unmerge_entity` | Reverse a duplicate merge. Needs the organizer. |
| `list_entities` | List records of one type with cursor pagination. |
| `get_entities` | Get several records by id. |
| `delete_entities` | Delete several records by id. |
| `get_entity_history` | List kept original versions of a record. |
| `get_store_stats` | Return type counts and the total number of records. |
| `describe_client` | Describe the calling key and its limits. |

See [`site/api.html`](../site/api.html) for parameters, curl examples, and captured responses.
