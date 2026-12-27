import { createHash, randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

export const DYNAMO_HASH_KEY_MAX = 2048;
export const DYNAMO_RANGE_KEY_MAX = 1024;
export const DYNAMO_ITEM_MAX = 400 * 1024;
export const DYNAMO_ITEM_SAFE = 380 * 1024;
export const DYNAMO_CHUNK_BYTES = 240 * 1024;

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

export function assertOrganizerItemFits(item: Record<string, unknown>): void {
  if (itemSizeBytes(item) > DYNAMO_ITEM_MAX) {
    throw new Error("Organizer item exceeds the DynamoDB 400KB limit and cannot be stored intact");
  }
}

export function chunkSortKey(baseSk: string, index: number): string {
  const padded = String(index).padStart(4, "0");
  if (baseSk === "META") return `CHUNK#${padded}`;
  return boundDynamoKey(`${baseSk}#CHUNK#${padded}`, DYNAMO_RANGE_KEY_MAX);
}

export function isChunkItem(item: Record<string, unknown>, baseSk?: string): boolean {
  if (item.chunk === true) return true;
  const sk = String(item.sk ?? "");
  if (baseSk === undefined) return sk.startsWith("CHUNK#") || sk.includes("#CHUNK#");
  if (baseSk === "META") return sk.startsWith("CHUNK#") || item.chunk === true;
  return sk.startsWith(`${baseSk}#CHUNK#`);
}

export function newOrganizerGeneration(): string {
  return randomUUID();
}

export function gzipOrganizerPayload(payload: Record<string, unknown>): { bytes: Buffer; sha256: string } {
  let json: string;
  try {
    json = JSON.stringify(payload);
  } catch (error) {
    throw new Error(`Organizer value cannot be stored intact: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (json === undefined) throw new Error("Organizer value cannot be stored intact");
  const bytes = gzipSync(Buffer.from(json, "utf8"));
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function gunzipOrganizerPayload(bytes: Buffer, sha256?: string): Record<string, unknown> {
  if (sha256 && createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error("Organizer value checksum mismatch; refusing to return a partial item");
  }
  try {
    const parsed = JSON.parse(gunzipSync(bytes).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("restored payload is not an object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Organizer value could not be restored intact: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function splitOrganizerChunks(bytes: Buffer): string[] {
  if (bytes.length === 0) return [""];
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += DYNAMO_CHUNK_BYTES) {
    chunks.push(bytes.subarray(offset, offset + DYNAMO_CHUNK_BYTES).toString("base64"));
  }
  return chunks;
}

export function joinOrganizerChunks(parts: string[]): Buffer {
  return Buffer.concat(parts.map((part) => Buffer.from(part, "base64")));
}
