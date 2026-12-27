import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { KeyRecord } from "./types.js";

export function hashKey(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateAccessKey(): string {
  return `ent_${randomBytes(32).toString("base64url")}`;
}

export function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  if (left.length !== right.length) {
    const dummy = Buffer.alloc(left.length || 32);
    timingSafeEqual(dummy, dummy);
    return false;
  }
  return timingSafeEqual(left, right);
}

export function safeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) {
    const dummy = Buffer.alloc(Math.max(left.length, 1));
    timingSafeEqual(dummy, dummy);
    return false;
  }
  return timingSafeEqual(left, right);
}

export function extractBearer(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

export function verifyAccessKey(token: string, keys: KeyRecord[]): KeyRecord | null {
  const incoming = hashKey(token);
  let matched: KeyRecord | null = null;
  for (const key of keys) {
    const equal = safeEqualHex(incoming, key.hash);
    if (equal && !key.revokedAt) {
      matched = key;
    }
  }
  return matched;
}

export function activeKeyCount(keys: KeyRecord[]): number {
  return keys.filter((key) => !key.revokedAt).length;
}
