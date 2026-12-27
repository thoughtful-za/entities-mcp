# Entities API

The server exposes a JSON API under `/v1` next to the MCP endpoint at `/mcp`. Both use the same bearer keys, origin secret, request size limits, record size limits, and per-key rate limits.

Keys stay on the operator CLI. There are no HTTP key-management routes.

Public routes, with no stored data:

- `GET /v1`
- `GET /v1/openapi.json`
- `GET /v1/docs`

Every other `/v1` route needs `Authorization: Bearer` and a valid key.

## Errors

API errors use one JSON shape:

```json
{
  "error": {
    "code": "not_found",
    "message": "Record \"ada\" was not found",
    "retryable": false
  }
}
```

| Status | Code | When |
| --- | --- | --- |
| 401 | `unauthorized` | Missing, invalid, or revoked key |
| 403 | `forbidden` | Origin secret required and missing or wrong |
| 404 | `not_found` | Unknown path, record, or type |
| 409 | `id_exists`, `type_exists`, `alias_exists`, `type_negotiation_required` | Conflict or unknown type on write |
| 413 | `request_too_large`, `record_too_large` | Body or record exceeds the limit |
| 429 | `rate_limited` | Key exceeded the per-minute limit. The response includes `Retry-After`. |

If a write uses an unknown type and `create_type` is not true, nothing is stored. The API returns HTTP 409 with `type_negotiation_required` and the current type list.

## Examples

Placeholder host: `https://mcp.example.com`. Placeholder key: `ent_replace_with_issued_key`.

```bash
curl -sS https://mcp.example.com/v1/me \
  -H "Authorization: Bearer ent_replace_with_issued_key"
```

```bash
curl -sS https://mcp.example.com/v1/records \
  -H "Authorization: Bearer ent_replace_with_issued_key" \
  -H "content-type: application/json" \
  -d '{"type":"people","content":"Ada Lovelace"}'
```

```bash
curl -sS "https://mcp.example.com/v1/records?type=people&limit=20" \
  -H "Authorization: Bearer ent_replace_with_issued_key"
```

```bash
curl -sS "https://mcp.example.com/v1/search?query=lovelace&type=people" \
  -H "Authorization: Bearer ent_replace_with_issued_key"
```

## Routes

| Method | Path | Purpose |
| --- | --- | --- |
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
| GET or POST | `/v1/search` | Search records |
| POST | `/v1/ask` | Ask across matching records |

Listing requires `type`. Optional query fields are `limit`, `cursor`, `from`, and `to`. Time filters use observed-at, or fed-in time when observed-at is absent. Each list request reads one page. It does not load the whole store.

A time-filtered page can be short or empty while `next_cursor` is still present. Keep requesting the next cursor until it is `null`. An invalid cursor returns HTTP 400 with code `invalid_cursor`.

`POST /v1/records` accepts either a single record (`content`, optional `id` and `observed_at`) or `records` for a batch. Batch writes stay atomic with the type decision.

The same operations are available as MCP tools, including `list_entities`, `get_entities`, `delete_entities`, `get_entity_history`, `get_store_stats`, and `describe_client`.
