import type { AppConfig } from "../config.js";
import { CompositeStore } from "./facade.js";
import { createDynamoClients, DynamoRecords, DynamoRegistry, ensureRegistryTable } from "./dynamodb.js";
import { DynamoOrganizerStorage, ensureOrganizerTable, organizerTableName } from "./organizer-dynamodb.js";
import { MemoryStore } from "./memory.js";
import { OpenSearchIndex } from "./opensearch.js";
import { SqliteStore } from "./sqlite.js";
import type { Store } from "./types.js";

export type { Store } from "./types.js";
export type { RecordStorage, Registry, SearchIndex } from "./interfaces.js";

export async function createStore(config: AppConfig): Promise<Store> {
  if (config.store === "memory") return new MemoryStore();
  if (config.store === "sqlite") return new SqliteStore(config.sqlitePath);
  if (config.store === "mongodb") {
    if (!config.mongodbUri) throw new Error("MONGODB_URI is required when STORE=mongodb");
    const { MongoStore } = await import("./mongodb.js");
    return MongoStore.connect(config.mongodbUri, config.mongodbDb, config.resourcePrefix);
  }
  if (config.store === "dynamodb") {
    if (!config.opensearchEndpoint) {
      throw new Error("OPENSEARCH_ENDPOINT is required when STORE=dynamodb. Set it to the pre-created OpenSearch Serverless collection endpoint.");
    }
    const region = config.awsRegion;
    if (!region) throw new Error("AWS_REGION is required when STORE=dynamodb");
    const { client, doc } = createDynamoClients(region);
    await ensureRegistryTable(client, config.registryTable, config.resourcePrefix);
    const organizerTable = organizerTableName(config.resourcePrefix);
    await ensureOrganizerTable(client, organizerTable, config.resourcePrefix);
    const store = new CompositeStore(
      new DynamoRegistry(doc, config.registryTable),
      new DynamoRecords(client, doc, config.resourcePrefix),
      new OpenSearchIndex({
        endpoint: config.opensearchEndpoint,
        region,
        prefix: config.resourcePrefix,
        timeoutMs: config.opensearchTimeoutMs,
        retries: config.opensearchRetries,
        deadlineMs: config.opensearchDeadlineMs,
        coldStartMs: config.opensearchColdStartMs,
      }),
    );
    store.organizerStore = new DynamoOrganizerStorage(doc, organizerTable);
    return store;
  }
  throw new Error("STORE must be memory, sqlite, dynamodb, or mongodb");
}
