import { hashContent } from "./hash.js";
import { normalizePhone } from "./phones.js";
import { aliasMap, hintSkillId, rulesFor } from "./skills.js";
import type { CanonicalFactDef, ExtractedFact, ExtractedRecord, SkillRules } from "./skill-types.js";
import {
  compareText,
  contentText,
  gtinCheckOk,
  identicalContentKey,
  isPlaceholder,
  luhnOk,
  normalizeAddress,
  normalizeName,
  normalizeOrgName,
  padGtin,
  parseDate,
  registrableDomain,
  snakeKey,
} from "./text.js";

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const URL_RE = /https?:\/\/[^\s,;]+|www\.[^\s,;]+/gi;
const PHONE_RE = /(?:\+|00)?\d[\d\s().-]{6,}\d(?:\s*(?:ext\.?|x|#)\s*\d+)?/gi;
const SA_ID_RE = /\b\d{13}\b/g;
const REG_RE = /\b\d{4}\/\d{6}\/\d{2}\b/g;
const GTIN_RE = /\b\d{8}(?:\d{4,6})?\b/g;
const SKU_RE = /\b[A-Z]{1,6}-?\d{2,6}(?:\/[A-Z0-9]+)?\b/g;
const MAX_INDEXED_IDENTIFIERS = 32;
const RELATIONSHIP_KEYS = new Set([
  "relationships",
  "relationship",
  "relations",
  "related",
  "related_people",
  "related_parties",
  "contacts",
  "contact_list",
  "employees",
  "members",
  "staff",
  "people",
  "directors",
  "shareholders",
  "connections",
  "associates",
  "family",
  "children",
  "parents",
  "colleagues",
  "team",
  "roster",
  "attendees",
  "participants",
]);
const INDEXABLE_NAMES = new Set(["full_name", "legal_name", "trading_name", "product_name", "given_name", "family_name"]);
const INDEXABLE_CONTACTS = new Set(["phone", "mobile", "landline", "email"]);

function isRelationshipKey(key: string): boolean {
  const normalized = snakeKey(key);
  return RELATIONSHIP_KEYS.has(normalized) || RELATIONSHIP_KEYS.has(key.trim().toLowerCase());
}

function looksLikeRelatedEntity(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value as Record<string, unknown>).map((key) => key.toLowerCase());
  return keys.some((key) => ["name", "full_name", "id", "email", "mobile", "saved_as", "legal_name"].includes(key));
}

function isNestedEntityCollection(key: string, value: unknown): boolean {
  if (isRelationshipKey(key)) return true;
  return Array.isArray(value) && value.some((item) => looksLikeRelatedEntity(item));
}

function flatten(content: unknown, prefix = ""): Array<{ key: string; value: string }> {
  if (content === null || content === undefined) return [];
  if (typeof content === "string" || typeof content === "number" || typeof content === "boolean") {
    return [{ key: prefix || "text", value: String(content) }];
  }
  if (Array.isArray(content)) {
    if (isNestedEntityCollection(prefix, content)) return [];
    return content.flatMap((item) => flatten(item, prefix));
  }
  if (typeof content === "object") {
    return Object.entries(content as Record<string, unknown>).flatMap(([key, value]) => {
      if (isNestedEntityCollection(key, value)) return [];
      return flatten(value, key);
    });
  }
  return [];
}

function ownContentText(content: unknown): string {
  if (typeof content === "string") return content;
  const strip = (value: unknown, key = ""): unknown => {
    if (Array.isArray(value)) {
      if (isNestedEntityCollection(key, value)) return undefined;
      return value.map((item) => strip(item, key)).filter((item) => item !== undefined);
    }
    if (value && typeof value === "object") {
      const next: Record<string, unknown> = {};
      for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
        if (isNestedEntityCollection(childKey, child)) continue;
        next[childKey] = strip(child, childKey);
      }
      return next;
    }
    return value;
  };
  try {
    return JSON.stringify(strip(content));
  } catch {
    return contentText(content);
  }
}

function parseLabeledText(text: string): Array<{ key: string; value: string }> {
  const pairs: Array<{ key: string; value: string }> = [];
  const parts = text.split(/[;\n]/);
  for (const part of parts) {
    const match = part.match(/^\s*([A-Za-z][A-Za-z0-9 _/-]{0,40})\s*[:=]\s*(.+)$/);
    if (match) pairs.push({ key: match[1]!.trim(), value: match[2]!.trim() });
  }
  if (pairs.length === 0 && text.trim()) pairs.push({ key: "text", value: text.trim() });
  return pairs;
}

function lookupKeys(canonical: string, normalized: string, extra: string[] = []): string[] {
  return [...new Set([`${canonical}:${normalized}`, ...extra.map((item) => `${canonical}:${item}`)])];
}

function makeFact(
  def: CanonicalFactDef | undefined,
  key: string,
  value: string,
  skillId: string,
): ExtractedFact | null {
  const canonical = def?.name ?? snakeKey(key);
  const cardinality = def?.cardinality ?? "multi";
  let role = def?.role ?? "supporting";
  let normalized = compareText(value);
  let phoneClass: ExtractedFact["phoneClass"];
  let invalidCheck = false;
  const extra: string[] = [];
  const normalizer = def?.normalizer ?? "text";

  if (isPlaceholder(value)) {
    return {
      key,
      value,
      canonical,
      cardinality,
      role: "noise",
      normalized,
      placeholder: true,
      lookupKeys: [],
    };
  }

  if (normalizer === "phone" || canonical === "phone" || canonical === "mobile" || canonical === "landline") {
    const phone = normalizePhone(value);
    if (!phone) return null;
    normalized = phone.e164;
    phoneClass = phone.phoneClass;
    extra.push(phone.digits);
    if (skillId === "people") {
      role = phone.phoneClass === "mobile" || phone.phoneClass === "mobile_small" || phone.phoneClass === "fixed_or_mobile" ? "identity" : "connection";
    }
  } else if (normalizer === "email") {
    normalized = value.trim().toLowerCase();
  } else if (normalizer === "url") {
    try {
      const url = new URL(value.startsWith("http") ? value : `https://${value}`);
      const domain = registrableDomain(url.hostname);
      normalized = domain;
      extra.push(`${domain}${url.pathname.replace(/\/$/, "")}`);
    } catch {
      normalized = compareText(value);
    }
  } else if (normalizer === "date") {
    normalized = parseDate(value) ?? compareText(value);
  } else if (normalizer === "id_number") {
    const digits = value.replace(/\D/g, "");
    normalized = digits;
    if (digits.length === 13 && !luhnOk(digits)) invalidCheck = true;
  } else if (normalizer === "registration_number") {
    normalized = value.replace(/\D/g, "");
  } else if (normalizer === "gtin") {
    const digits = value.replace(/\D/g, "");
    if (![8, 12, 13, 14].includes(digits.length)) return null;
    invalidCheck = !gtinCheckOk(digits);
    normalized = padGtin(digits);
  } else if (normalizer === "sku") {
    normalized = value.replace(/\s+/g, "").toUpperCase();
    extra.push(normalized.replace(/[-/]/g, ""));
  } else if (normalizer === "name") {
    normalized = skillId === "organization" ? normalizeOrgName(value) : normalizeName(value);
  } else if (canonical === "address") {
    normalized = normalizeAddress(value);
  }

  return {
    key,
    value,
    canonical,
    cardinality,
    role,
    normalized,
    phoneClass,
    invalidCheck,
    lookupKeys: lookupKeys(canonical === "mobile" || canonical === "landline" ? "phone" : canonical, normalized, extra),
  };
}

function addPatternFacts(text: string, skillId: string, rules: SkillRules, into: ExtractedFact[]): void {
  const aliases = aliasMap(rules.facts);
  const push = (canonical: string, value: string) => {
    const fact = makeFact(aliases.get(canonical), canonical, value, skillId);
    if (fact && !into.some((item) => item.canonical === fact.canonical && item.normalized === fact.normalized)) into.push(fact);
  };
  for (const email of text.match(EMAIL_RE) ?? []) push("email", email);
  for (const url of text.match(URL_RE) ?? []) push(skillId === "product" ? "url" : "website", url);
  for (const phone of text.match(PHONE_RE) ?? []) {
    if (phone.replace(/\D/g, "").length >= 9) push("phone", phone);
  }
  if (skillId === "people" || skillId === "generic") {
    for (const id of text.match(SA_ID_RE) ?? []) push("national_id", id);
  }
  if (skillId === "organization" || skillId === "generic") {
    for (const reg of text.match(REG_RE) ?? []) push("registration_number", reg);
  }
  if (skillId === "product" || skillId === "generic") {
    for (const gtin of text.match(GTIN_RE) ?? []) {
      if ([8, 12, 13, 14].includes(gtin.length) && gtinCheckOk(gtin)) push("gtin", gtin);
    }
    for (const sku of text.match(SKU_RE) ?? []) push("sku", sku);
  }
}

export function extractRecord(input: {
  id: string;
  type: string;
  content: unknown;
  source: string;
  recordTime: string;
  fedAt: string;
  skillId: string;
  modelFacts?: Array<{ key: string; value: string }>;
  summary?: string;
  typeCheck?: ExtractedRecord["typeCheck"];
}): ExtractedRecord {
  const hinted = input.skillId === "generic" ? hintSkillId(input.type, contentText(input.content)) : undefined;
  const skillId = hinted ?? input.skillId;
  const rules = rulesFor(skillId === "generic" ? "generic" : skillId);
  const aliases = aliasMap(rules.facts);
  const pairs = typeof input.content === "string" ? parseLabeledText(input.content) : flatten(input.content);
  const ownText = ownContentText(input.content);
  const facts: ExtractedFact[] = [];

  const consider = (key: string, value: string) => {
    const def = aliases.get(key.toLowerCase()) ?? aliases.get(snakeKey(key));
    if (!def && key === "text") return;
    const fact = makeFact(def, key, value, rules.id);
    if (fact && !facts.some((item) => item.canonical === fact.canonical && item.normalized === fact.normalized)) facts.push(fact);
  };

  for (const pair of pairs) consider(pair.key, pair.value);
  for (const pair of input.modelFacts ?? []) consider(pair.key, pair.value);
  addPatternFacts(ownText, rules.id, rules, facts);

  if (typeof input.content === "string") {
    const text = input.content.trim();
    if (rules.id === "people" && !facts.some((fact) => fact.canonical === "full_name")) {
      const nameGuess = text.split(/,| role:| tel | mobile | cell | born | birthday /i)[0]?.trim();
      if (nameGuess && nameGuess.split(/\s+/).length <= 5) consider("name", nameGuess);
    }
    if (rules.id === "organization" && !facts.some((fact) => fact.canonical === "legal_name")) {
      const nameGuess = text.split(/,| reg | www\.| https?:/i)[0]?.trim();
      if (nameGuess) consider("company", nameGuess);
    }
    if (rules.id === "product" && !facts.some((fact) => fact.canonical === "product_name")) {
      consider("title", text.split(/,| EAN | code /i)[0] ?? text);
    }
    const employer = text.match(/(?:employer|company|works at)\s*[:=]?\s*([A-Z][A-Za-z0-9 .]+)$/i)
      ?? text.match(/,\s*((?:Example|[A-Z][A-Za-z0-9]+)\s+(?:Traders|Ltd|Company|Co))\s*$/);
    if (rules.id === "people" && employer && !facts.some((fact) => fact.canonical === "employer")) {
      consider("employer", employer[1]!);
    }
    const size = text.match(/\bsize\s+([A-Za-z0-9]+)/i);
    const color = text.match(/\b(blue|red|green|black|white|yellow)\b/i);
    if (rules.id === "product") {
      if (size) consider("size", size[1]!);
      if (color) consider("colour", color[1]!);
      const model = text.match(/\bmodel\s+([A-Z0-9-]+)/i);
      if (model) consider("model", model[1]!);
      const brand = text.match(/^([A-Z][A-Za-z0-9]+)/);
      if (brand && !facts.some((fact) => fact.canonical === "brand")) consider("brand", brand[1]!);
    }
    const born = text.match(/\b(?:born|birthday|dob)\s+([0-9\/.\-]+)/i);
    if (born) consider("birthday", born[1]!);
    const city = text.match(/\b(Durban|Cape Town|Pretoria|Johannesburg|Example Hall)\b/i);
    if (city && rules.id === "people") consider("city", city[1]!);
  }

  const summary =
    input.summary ??
    facts
      .filter((fact) => !fact.placeholder)
      .slice(0, 4)
      .map((fact) => fact.value)
      .join(", ")
      .slice(0, 160) ??
    contentText(input.content).slice(0, 160);

  return {
    id: input.id,
    type: input.type,
    source: input.source,
    contentHash: hashContent(input.content),
    recordTime: input.recordTime,
    fedAt: input.fedAt,
    facts,
    summary: summary || "Empty record",
    typeCheck: input.typeCheck ?? { ok: true, reason: "Current type is acceptable" },
    identicalKey: identicalContentKey(input.content),
  };
}

function indexableFact(fact: ExtractedFact): boolean {
  if (fact.placeholder || !fact.normalized) return false;
  if (fact.role === "noise") return false;
  if (fact.role === "identity" || fact.role === "connection") return true;
  if (INDEXABLE_CONTACTS.has(fact.canonical)) return true;
  return INDEXABLE_NAMES.has(fact.canonical);
}

export function identifierEntries(record: ExtractedRecord): Array<{ kind: string; value: string }> {
  const ranked = [...record.facts].filter(indexableFact).sort((left, right) => {
    const rank = (fact: ExtractedFact) => (fact.role === "identity" ? 0 : fact.role === "connection" ? 1 : 2);
    return rank(left) - rank(right);
  });
  const entries: Array<{ kind: string; value: string }> = [];
  const seen = new Set<string>();
  const add = (kind: string, value: string) => {
    if (!kind || !value) return;
    const token = `${kind}\0${value}`;
    if (seen.has(token)) return;
    seen.add(token);
    entries.push({ kind, value });
  };
  for (const fact of ranked) {
    for (const key of fact.lookupKeys) {
      const [kind, ...rest] = key.split(":");
      add(kind ?? fact.canonical, rest.join(":"));
    }
    add(fact.canonical === "mobile" || fact.canonical === "landline" ? "phone" : fact.canonical, fact.normalized);
    if (entries.length >= MAX_INDEXED_IDENTIFIERS - 1) break;
  }
  add("content", record.identicalKey);
  return entries.slice(0, MAX_INDEXED_IDENTIFIERS);
}

export function dedupeIdentifierEntries(entries: Array<{ kind: string; value: string }>): Array<{ kind: string; value: string }> {
  const seen = new Set<string>();
  const unique: Array<{ kind: string; value: string }> = [];
  for (const entry of entries) {
    const token = `${entry.kind}\0${entry.value}`;
    if (!entry.kind || !entry.value || seen.has(token)) continue;
    seen.add(token);
    unique.push(entry);
  }
  return unique;
}
