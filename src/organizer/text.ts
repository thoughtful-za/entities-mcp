import { createHash } from "node:crypto";

const PLACEHOLDERS = new Set([
  "n/a",
  "na",
  "none",
  "null",
  "unknown",
  "undefined",
  "-",
  "--",
  "test",
  "test@test.com",
  "0000000000",
  "0123456789",
]);

export function nfkc(value: string): string {
  return value.normalize("NFKC");
}

export function collapseSpace(value: string): string {
  return nfkc(value).trim().replace(/\s+/g, " ");
}

export function compareText(value: string): string {
  return collapseSpace(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s@.+]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function snakeKey(value: string): string {
  return compareText(value).replace(/\s+/g, "_");
}

export function isPlaceholder(value: string): boolean {
  const trimmed = compareText(value);
  if (!trimmed) return true;
  if (PLACEHOLDERS.has(trimmed) || PLACEHOLDERS.has(value.trim().toLowerCase())) return true;
  const digits = value.replace(/\D/g, "");
  if (digits.length >= 7 && /^(\d)\1+$/.test(digits)) return true;
  return false;
}

export function sortedJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => sortedJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${sortedJson(item)}`).join(",")}}`;
}

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

export function identicalContentKey(content: unknown): string {
  const normalized = typeof content === "string" ? `t:${compareText(content)}` : `j:${sortedJson(content).toLowerCase()}`;
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

const TITLES = new Set(["mr", "mrs", "ms", "miss", "dr", "prof"]);

export function nameParts(value: string): string[] {
  return compareText(value)
    .split(" ")
    .map((part) => part.replace(/\./g, ""))
    .filter((part) => part && !TITLES.has(part));
}

export function normalizeName(value: string): string {
  return nameParts(value).join(" ");
}

const ORG_SUFFIXES = [
  "pty ltd",
  "(pty) ltd",
  "ltd",
  "limited",
  "inc",
  "cc",
  "npc",
  "plc",
  "gmbh",
];

export function normalizeOrgName(value: string): string {
  let text = compareText(value.replace(/[()]/g, " "));
  for (const suffix of ORG_SUFFIXES) {
    const clean = suffix.replace(/[()]/g, "");
    if (text.endsWith(` ${clean}`)) text = text.slice(0, -(clean.length + 1)).trim();
  }
  return text;
}

export function normalizeAddress(value: string): string {
  return compareText(value)
    .replace(/\bstreet\b/g, "st")
    .replace(/\broad\b/g, "rd")
    .replace(/\bavenue\b/g, "ave");
}

export function parseDate(value: string): string | null {
  const trimmed = value.trim();
  const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = trimmed.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2]!.padStart(2, "0")}-${dmy[1]!.padStart(2, "0")}`;
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime()) && /\d{4}/.test(trimmed)) return parsed.toISOString().slice(0, 10);
  return null;
}

export function oneDigitApart(a: string, b: string): boolean {
  const da = a.replace(/\D/g, "");
  const db = b.replace(/\D/g, "");
  if (da.length !== db.length || da.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < da.length; i += 1) if (da[i] !== db[i]) diff += 1;
  return diff === 1;
}

export function luhnOk(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export function gtinCheckOk(digits: string): boolean {
  if (![8, 12, 13, 14].includes(digits.length)) return false;
  const body = digits.slice(0, -1);
  let sum = 0;
  const rev = body.split("").reverse();
  for (let i = 0; i < rev.length; i += 1) sum += Number(rev[i]) * (i % 2 === 0 ? 3 : 1);
  const check = (10 - (sum % 10)) % 10;
  return check === Number(digits[digits.length - 1]);
}

export function padGtin(digits: string): string {
  return digits.padStart(14, "0");
}

export function registrableDomain(host: string): string {
  const clean = host.toLowerCase().replace(/^www\./, "");
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return clean;
  const last = parts[parts.length - 1]!;
  const second = parts[parts.length - 2]!;
  if (last.length === 2 && ["co", "org", "ac", "gov", "net"].includes(second)) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

const PLATFORM_DOMAINS = new Set(["facebook.com", "linkedin.com", "instagram.com", "x.com", "twitter.com", "example-marketplace.com"]);

export function isPlatformDomain(domain: string): boolean {
  return PLATFORM_DOMAINS.has(domain);
}

export function roleEmail(email: string): boolean {
  const local = email.split("@")[0] ?? "";
  return ["info", "sales", "admin", "accounts", "support", "events", "contact", "office"].includes(local);
}
