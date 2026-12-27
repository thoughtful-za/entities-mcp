import { randomBytes } from "node:crypto";

const SAFE_PREFIX = /^[a-z][a-z0-9-]{1,30}$/;
const SAFE_STORAGE_ID = /^[a-z0-9]{8,24}$/;

export function assertPrefix(prefix: string): string {
  const value = prefix.trim().toLowerCase();
  if (!SAFE_PREFIX.test(value)) {
    throw new Error("RESOURCE_PREFIX must start with a letter and use lowercase letters, numbers, or hyphens");
  }
  return value;
}

export function newStorageId(): string {
  return randomBytes(8).toString("hex");
}

export function assertStorageId(storageId: string): string {
  if (!SAFE_STORAGE_ID.test(storageId)) {
    throw new Error(`Invalid storage id: ${storageId}`);
  }
  return storageId;
}

export function registryTableName(prefix: string, override?: string): string {
  return override?.trim() || `${assertPrefix(prefix)}-registry`;
}

export function typeTableName(prefix: string, storageId: string): string {
  return `${assertPrefix(prefix)}-t-${assertStorageId(storageId)}`;
}

export function typeIndexName(prefix: string, storageId: string): string {
  return `${assertPrefix(prefix)}-t-${assertStorageId(storageId)}`;
}

export function typeCollectionName(prefix: string, storageId: string): string {
  return `${assertPrefix(prefix)}_t_${assertStorageId(storageId)}`;
}

export function sqliteRecordTable(storageId: string): string {
  return `records_${assertStorageId(storageId)}`;
}

export function sqliteFtsTable(storageId: string): string {
  return `fts_${assertStorageId(storageId)}`;
}

export const COUNT_SHARDS = 16;

export function countShard(): number {
  return randomBytes(1)[0] % COUNT_SHARDS;
}
