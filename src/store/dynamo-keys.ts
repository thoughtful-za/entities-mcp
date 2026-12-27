import { createHash } from "node:crypto";

export const DYNAMO_HASH_KEY_MAX = 2048;
export const DYNAMO_RANGE_KEY_MAX = 1024;
export const DYNAMO_ITEM_MAX = 400 * 1024;

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function hashKeyPart(value: string): string {
  return `h#${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

export function boundDynamoKey(value: string, maxBytes: number): string {
  return utf8Bytes(value) <= maxBytes ? value : hashKeyPart(value);
}

export function organizerPk(prefix: string, ...parts: string[]): string {
  return boundDynamoKey([prefix, ...parts].join("#"), DYNAMO_HASH_KEY_MAX);
}

export function organizerSk(...parts: string[]): string {
  return boundDynamoKey(parts.join("#"), DYNAMO_RANGE_KEY_MAX);
}

export function itemSizeBytes(item: unknown): number {
  return utf8Bytes(JSON.stringify(item) ?? "");
}

export function compactOrganizerItem<T extends Record<string, unknown>>(item: T): T {
  if (itemSizeBytes(item) <= DYNAMO_ITEM_MAX) return item;
  const compact: Record<string, unknown> = { ...item, truncated: true };
  if ("payload" in compact) compact.payload = { truncated: true };
  if ("value" in compact && itemSizeBytes(compact) > DYNAMO_ITEM_MAX) {
    compact.value = { truncated: true };
  }
  if ("content" in compact && itemSizeBytes(compact) > DYNAMO_ITEM_MAX) {
    compact.content = "[truncated]";
  }
  if ("markdown" in compact && typeof compact.markdown === "string" && itemSizeBytes(compact) > DYNAMO_ITEM_MAX) {
    compact.markdown = compact.markdown.slice(0, 1000);
  }
  if (itemSizeBytes(compact) > DYNAMO_ITEM_MAX) {
    throw new Error("Organizer item exceeds the DynamoDB 400KB limit");
  }
  return compact as T;
}
