export function normalizeTypeName(input: string): string {
  return input
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function isValidTypeName(normalized: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(normalized);
}

export function contentToSearchText(content: string | unknown, kind: "text" | "json"): string {
  if (kind === "text" && typeof content === "string") {
    return content.toLowerCase();
  }
  try {
    return JSON.stringify(content).toLowerCase();
  } catch {
    return String(content).toLowerCase();
  }
}

export function tokenizeQuery(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

export function matchesQuery(searchText: string, query: string): boolean {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return true;
  return tokens.every((token) => searchText.includes(token));
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j];
  }
  return prev[b.length];
}

export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function decodeCursor<T>(cursor: string | undefined): T | undefined {
  if (!cursor) return undefined;
  try {
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as T;
  } catch {
    throw new Error("Invalid cursor");
  }
}

function invalidCursor(): never {
  throw new Error("Invalid cursor");
}

function decodeCursorValue(cursor: string | undefined): unknown {
  if (!cursor) return undefined;
  try {
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    invalidCursor();
  }
}

export function parseIdCursor(cursor: string | undefined): string | undefined {
  if (!cursor) return undefined;
  const value = decodeCursorValue(cursor);
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidCursor();
  const id = (value as { id?: unknown }).id;
  if (typeof id !== "string" || id.length === 0) invalidCursor();
  return id;
}

export function parseSearchCursor(cursor: string | undefined): { updatedAt: string; id: string } | undefined {
  if (!cursor) return undefined;
  const value = decodeCursorValue(cursor);
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidCursor();
  const updatedAt = (value as { updatedAt?: unknown }).updatedAt;
  const id = (value as { id?: unknown }).id;
  if (typeof updatedAt !== "string" || updatedAt.length === 0 || typeof id !== "string" || id.length === 0) invalidCursor();
  return { updatedAt, id };
}

export function parseSearchAfterCursor(cursor: string | undefined): Array<string | number> | undefined {
  if (!cursor) return undefined;
  const value = decodeCursorValue(cursor);
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidCursor();
  const searchAfter = (value as { searchAfter?: unknown }).searchAfter;
  if (!Array.isArray(searchAfter) || searchAfter.length === 0) invalidCursor();
  if (searchAfter.some((item) => typeof item !== "string" && typeof item !== "number")) invalidCursor();
  return searchAfter as Array<string | number>;
}

export function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function serializeContent(content: string | unknown): { kind: "text" | "json"; stored: string | unknown; bytes: number } {
  if (typeof content === "string") {
    return { kind: "text", stored: content, bytes: byteLength(content) };
  }
  const json = JSON.stringify(content);
  if (json === undefined) {
    throw new Error("Record content must be text or JSON");
  }
  return { kind: "json", stored: content, bytes: byteLength(json) };
}
