import type { AppConfig } from "../config.js";
import { DynamoStore } from "./dynamodb.js";
import { MemoryStore } from "./memory.js";
import { SqliteStore } from "./sqlite.js";
import type { Store } from "./types.js";

export type { Store } from "./types.js";

export function createStore(config: AppConfig): Store {
  if (config.store === "memory") return new MemoryStore();
  if (config.store === "sqlite") return new SqliteStore(config.sqlitePath);
  return new DynamoStore(config.dynamodbTable, config.awsRegion);
}
