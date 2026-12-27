# Entities MCP

Entities MCP is a small database of things that AI clients write and search over the Model Context Protocol (MCP). Each record is an entity: it has an id, a type, and free-form content. Content can be plain text or any JSON value. The server also keeps created and updated timestamps, and the name of the client key that wrote the record.

Types are a managed list, such as `people`, `organization`, and `product`. A type can have a short description and optional aliases. The server starts empty unless the operator seeds initial types.

This repository contains the server code, docs, tests, and the static public website in `site/`.

## Why type negotiation exists

An AI client may arrive with 20 records it wants to call `human`. If `human` is not an existing type or alias, the server stores nothing. It returns a negotiation response that lists the current types, with descriptions and counts, plus any close matches.

The client then does one of two things:

1. Resubmits with an existing type, for example `people`.
2. Explicitly asks to create a new type.

Creating a type is a deliberate choice. The client can also ask the server to remember the original word as an alias of the chosen type, so later writes of `human` land on `people`.

Batch writes are atomic with respect to that type decision. Either every record in the call is stored, or none are.

Type names are normalized for case and whitespace, so `People` and `people` are the same type.

## Tools

| Tool | Purpose |
| --- | --- |
| `store_entities` | Store one or more records. Negotiates unknown types. |
| `search_entities` | Free text search across content, optional type filter, pagination. |
| `get_entity` | Fetch one record by id. |
| `update_entity` | Change content and optionally type. |
| `delete_entity` | Delete a record by id. |
| `list_types` | List types, descriptions, aliases, and counts. |
| `create_type` | Create a type on purpose. |
| `rename_type` | Rename a type, or merge it into an existing type. |
| `add_type_alias` | Add an alias for an existing type. |

Every `search_entities` and `get_entity` response includes the current type list and how many records each type has.

The MCP endpoint path is `/mcp`.

## Connect a client

Every MCP request needs a bearer token:

```
Authorization: Bearer <client-key>
```

Point a Streamable HTTP MCP client at:

```
http://127.0.0.1:3000/mcp
```

Example client config:

```json
{
  "mcpServers": {
    "entities": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer ent_replace_with_issued_key"
      }
    }
  }
}
```

Unauthenticated requests receive HTTP 401 and learn nothing about the stored data.

## Run locally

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

For a throwaway process, `STORE=memory` also works. SQLite is the default local store.

If no keys exist, the server fails closed and rejects every MCP request.

## Operator CLI

The CLI uses the same `STORE`, `SQLITE_PATH`, `DYNAMODB_TABLE`, and `AWS_REGION` settings as the server.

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
```

After `npm run build`, the same commands work as `node dist/cli.js ...`.

Keys are stored as SHA-256 hashes. The server compares hashes in constant time. Logs never include keys or record contents.

## Self-host on AWS Lambda

The production shape is:

- Node.js 22 on arm64
- One Lambda function
- A Lambda function URL
- CloudFront in front, with caching disabled and all viewer headers except `Host` forwarded
- One DynamoDB table
- Optional shared secret header so direct calls to the function URL are rejected

The Lambda execution role needs read and write access to the DynamoDB table, and read access to a Secrets Manager secret if you store the origin secret there. It does not need permission to create IAM resources. API Gateway, EC2, and containers are not required.

### DynamoDB table

Create one table with:

| Attribute | Role |
| --- | --- |
| `pk` (string) | Partition key |
| `sk` (string) | Sort key, always `META` |
| `gsi1pk` (string) | GSI partition key |
| `gsi1sk` (string) | GSI sort key |

Add a global secondary index named `gsi1` with partition key `gsi1pk` and sort key `gsi1sk`. Enable TTL on the `ttl` attribute so rate limit items expire.

Item layout:

| Item | `pk` | `sk` | Notes |
| --- | --- | --- | --- |
| Type | `TYPE#<name>` | `META` | `kind=type`, description, aliases, count |
| Alias | `ALIAS#<alias>` | `META` | `kind=alias`, points at a type name |
| Entity | `ENTITY#<id>` | `META` | `kind=entity`, content, timestamps, client names. `gsi1pk=TYPE#<name>`, `gsi1sk=ENTITY#<id>` |
| Client key | `KEY#<name>` | `META` | `kind=key`, SHA-256 hash, created and revoked timestamps |
| Rate limit | `RATE#<client>#<minute>` | `META` | `kind=rate`, counter, `ttl` |

Search reads entities from the table, or from `gsi1` when a type filter is set, then matches free text in the application.

Example table creation with generic names:

```bash
aws dynamodb create-table \
  --table-name entities-mcp \
  --billing-mode PAY_PER_REQUEST \
  --attribute-definitions \
    AttributeName=pk,AttributeType=S \
    AttributeName=sk,AttributeType=S \
    AttributeName=gsi1pk,AttributeType=S \
    AttributeName=gsi1sk,AttributeType=S \
  --key-schema \
    AttributeName=pk,KeyType=HASH \
    AttributeName=sk,KeyType=RANGE \
  --global-secondary-indexes \
    'IndexName=gsi1,KeySchema=[{AttributeName=gsi1pk,KeyType=HASH},{AttributeName=gsi1sk,KeyType=RANGE}],Projection={ProjectionType=ALL}'

aws dynamodb update-time-to-live \
  --table-name entities-mcp \
  --time-to-live-specification Enabled=true,AttributeName=ttl
```

### Build the Lambda zip

```bash
npm ci
npm run build:lambda
```

This writes `dist/entities-mcp-lambda.zip`. The handler is `lambda.handler`. Set the runtime to `nodejs22.x` and the architecture to `arm64`.

### Environment variables

| Name | Default | Purpose |
| --- | --- | --- |
| `STORE` | `sqlite` | `memory`, `sqlite`, or `dynamodb`. Lambda should use `dynamodb`. |
| `SQLITE_PATH` | `./data/entities.db` | Local SQLite file. |
| `DYNAMODB_TABLE` | empty | DynamoDB table name. Required when `STORE=dynamodb`. |
| `AWS_REGION` | from the runtime | AWS region for DynamoDB and Secrets Manager. |
| `HOST` | `127.0.0.1` | Local bind address. |
| `PORT` | `3000` | Local port. |
| `MCP_PATH` | `/mcp` | MCP endpoint path. |
| `ORIGIN_SECRET` | empty | Shared secret CloudFront must send. |
| `ORIGIN_SECRET_HEADER` | `x-origin-secret` | Header name for the origin secret. |
| `ORIGIN_SECRET_ARN` | empty | Secrets Manager secret id or ARN for the origin secret. |
| `MAX_RECORD_BYTES` | `65536` | Maximum size of one record. |
| `MAX_BATCH_SIZE` | `50` | Maximum records in one `store_entities` call. Capped at 90. |
| `MAX_REQUEST_BYTES` | `1048576` | Maximum HTTP request body size. |
| `RATE_LIMIT_PER_MINUTE` | `120` | Per client key, per minute. |
| `SEARCH_DEFAULT_LIMIT` | `20` | Default search page size. |
| `SEARCH_MAX_LIMIT` | `100` | Maximum search page size. |
| `INITIAL_TYPES` | empty | Optional JSON array of types to seed when the store has none. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error`. |

On Lambda, set `STORE=dynamodb` and `DYNAMODB_TABLE`. The handler also defaults the store to DynamoDB.

Issue the first key from a trusted machine that can write to the same table:

```bash
STORE=dynamodb DYNAMODB_TABLE=entities-mcp npx tsx src/cli.ts keys issue --name agent-1
STORE=dynamodb DYNAMODB_TABLE=entities-mcp npx tsx src/cli.ts types seed --file examples/types.json
```

### CloudFront notes

Disable caching for the MCP path. Forward all viewer headers except `Host`. If you set an origin secret, configure CloudFront to add that header on origin requests. The Lambda function then rejects requests that did not come through CloudFront.

## Limits

Record size, batch size, request size, and per-key rate limits are configurable with the environment variables above. Oversized requests receive HTTP 413. Clients that exceed the rate limit receive HTTP 429.

## Public website

The `site/` folder is plain HTML, CSS, and a little JavaScript. Upload those files as they are. No build step is required to serve the site.

The home page explains the project for people and includes complete instructions for AI clients. The same AI instructions are in `site/ai-instructions.md`. `robots.txt`, `sitemap.xml`, and `llms.txt` sit at the site root.

## Tests

```bash
npm test
```

## License

MIT. Copyright (c) 2026 Thought (Pty) Ltd.
