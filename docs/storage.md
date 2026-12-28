# Storage backends

Entities MCP separates three jobs:

1. A registry for types, aliases, type requests, id lookups, sharded counts, keys and rate limits.
2. Record storage, the source of truth for original content.
3. A search index used only for free-text search.

`src/store/interfaces.ts` defines `Registry`, `RecordStorage` and `SearchIndex`. `CompositeStore` joins them and implements the `Store` interface used by the MCP tools.

## Choose a backend

| `STORE` | Record storage | Search | Registry |
| --- | --- | --- | --- |
| `sqlite` | One SQLite table per type | SQLite FTS5 table per type | SQLite registry tables |
| `memory` | In-memory maps per type | In-memory maps per type | In-memory maps |
| `dynamodb` | One on-demand DynamoDB table per type | One OpenSearch index per type | One DynamoDB registry table |
| `mongodb` | One MongoDB collection per type | One MongoDB search collection per type | MongoDB registry collections |

## Names

Set `RESOURCE_PREFIX`, default `entities`.

When a type is created, the server assigns a stable `storageId`. A pending type request does not create that storage. Storage is created only after the request is approved. Renaming the type changes only the registry. Records stay in the same table, collection or index. Type requests are stored in the registry on every backend.

On DynamoDB, the runtime lists types from the registry. It never lists tables and never deletes tables. Merging a type leaves the empty source table in place.

- Registry table: `REGISTRY_TABLE`, default `{prefix}-registry`
- DynamoDB type table: `{prefix}-t-{storageId}`
- OpenSearch type index: `{prefix}-t-{storageId}`
- MongoDB type collection: `{prefix}_t_{storageId}`
- SQLite record table: `records_{storageId}`
- SQLite search table: `fts_{storageId}`

## Write a new backend

1. Implement `Registry`, `RecordStorage` and `SearchIndex` from `src/store/interfaces.ts`.
2. Create one storage unit and one search index when `ensureUnit` or `ensureIndex` is called.
3. Keep original content unchanged in record storage.
4. Index only `id`, flattened `search_text` and `updated_at`. Do not map every JSON key.
5. Use cursor pagination. Do not use numeric offsets for large stores. Listing one page must not load every record of that type.
6. Keep type counts in shards, not one contended counter.
7. Pass the shared suite in `test/conformance.ts`:

```ts
import { runStoreConformance } from "./conformance.ts";

const store = new YourStore();
await runStoreConformance(store);
await store.close();
```

8. Wire the backend in `createStore` in `src/store/index.ts` and document its environment variables.
