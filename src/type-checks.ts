import { levenshtein, normalizeTypeName } from "./normalize.js";
import type { TypeSummary } from "./types.js";

export type TypeCheckCode =
  | "duplicate"
  | "near_duplicate"
  | "unnecessary"
  | "nonsense"
  | "invalid_description"
  | "rename_rejected"
  | "alias_limit"
  | "alias_exists";

export const FIXED_REVIEW_CODES = new Set([
  "duplicate",
  "near_duplicate",
  "unnecessary",
  "nonsense",
  "invalid_description",
  "rename_rejected",
  "approved",
  "review_failed",
  "rename_requires_review",
  "alias_limit",
  "alias_exists",
  "operator_rejected",
]);

export function fixedReviewCode(code: string | undefined, fallback: string): string {
  if (code && FIXED_REVIEW_CODES.has(code)) return code;
  return fallback;
}

export interface TypeCheckFailure {
  code: TypeCheckCode;
  reason: string;
  suggestedType?: string;
}

const PLACEHOLDER_NAMES = new Set([
  "test",
  "testing",
  "foo",
  "bar",
  "baz",
  "tmp",
  "temp",
  "asdf",
  "qwerty",
  "placeholder",
  "example",
  "sample",
  "xxx",
  "abc",
  "todo",
  "none",
  "null",
  "undefined",
  "unknown",
  "other",
  "misc",
  "stuff",
  "thing",
  "things",
  "data",
  "record",
  "records",
  "item",
  "items",
  "object",
  "objects",
  "untitled",
  "new",
  "newtype",
  "type",
  "types",
  "default",
  "dummy",
  "fake",
  "asdfgh",
  "qwertyuiop",
]);

const ATTRIBUTE_NAMES = new Set([
  "email",
  "emails",
  "phone",
  "phones",
  "mobile",
  "address",
  "addresses",
  "birthday",
  "birthdays",
  "name",
  "names",
  "id",
  "ids",
  "date",
  "dates",
  "title",
  "age",
  "city",
  "country",
  "firstname",
  "lastname",
  "first-name",
  "last-name",
]);

const SYNONYM_GROUPS = [
  ["people", "person", "persons", "human", "humans", "individual", "individuals", "folk", "folks"],
  ["organization", "organizations", "organisation", "organisations", "company", "companies", "org", "orgs", "firm", "firms", "business", "businesses"],
  ["product", "products", "offering", "offerings", "goods", "merchandise"],
];

const IRREGULAR_SINGULARS: Record<string, string> = {
  people: "person",
  persons: "person",
  men: "man",
  women: "woman",
  children: "child",
};

export function stemTypeName(name: string): string {
  const normalized = normalizeTypeName(name);
  if (IRREGULAR_SINGULARS[normalized]) return IRREGULAR_SINGULARS[normalized]!;
  if (normalized.endsWith("ies") && normalized.length > 4) return `${normalized.slice(0, -3)}y`;
  if (/(ses|xes|zes|ches|shes)$/.test(normalized) && normalized.length > 4) return normalized.slice(0, -2);
  if (normalized.endsWith("s") && !normalized.endsWith("ss") && normalized.length > 3) return normalized.slice(0, -1);
  return normalized;
}

function synonymCanonical(name: string): string | null {
  const stem = stemTypeName(name);
  for (const group of SYNONYM_GROUPS) {
    if (group.includes(name) || group.includes(stem) || group.some((item) => stemTypeName(item) === stem)) {
      return group[0]!;
    }
  }
  return null;
}

function namesMatchLoosely(a: string, b: string): boolean {
  if (a === b) return true;
  if (stemTypeName(a) === stemTypeName(b)) return true;
  const synA = synonymCanonical(a);
  const synB = synonymCanonical(b);
  return Boolean(synA && synB && synA === synB);
}

function isNearSpelling(a: string, b: string): boolean {
  if (a === b) return false;
  const distance = levenshtein(a, b);
  if (a.length >= 8 || b.length >= 8) return distance > 0 && distance <= 2;
  if (a.length >= 5 || b.length >= 5) return distance === 1;
  return false;
}

function looksLikeId(name: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(name)
    || /^[0-9a-f]{16,}$/.test(name)
    || /^[0-9]+$/.test(name);
}

function looksLikeDate(name: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(name) || /^\d{8}$/.test(name) || /^\d{4}-\d{2}$/.test(name);
}

function looksLikeGibberish(name: string): boolean {
  const letters = name.replace(/[^a-z]/g, "");
  if (letters.length < 5) return false;
  if (/(.)\1{3,}/.test(letters)) return true;
  const vowels = (letters.match(/[aeiou]/g) ?? []).length;
  if (vowels === 0) return true;
  if (vowels / letters.length < 0.15 && letters.length >= 6) return true;
  if (/^[bcdfghjklmnpqrstvwxyz]{6,}$/.test(letters)) return true;
  return false;
}

export function isMeaningfulDescription(description: string | undefined, name: string, maxLength = 500): boolean {
  const text = (description ?? "").trim();
  if (text.length < 12 || text.length > maxLength) return false;
  if (!/[a-z]/i.test(text)) return false;
  const normalized = text.toLowerCase();
  if (normalized === name || normalized === `a ${name}` || normalized === `the ${name}`) return false;
  if (/^(test|testing|todo|placeholder|example|sample|n\/a|none|asdf|foo|bar)\b/.test(normalized)) return false;
  const words = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  return words.length >= 3;
}

export function checkNonsenseName(name: string): TypeCheckFailure | null {
  if (PLACEHOLDER_NAMES.has(name) || PLACEHOLDER_NAMES.has(stemTypeName(name))) {
    return { code: "nonsense", reason: `"${name}" is a test, placeholder, or generic name.` };
  }
  if (looksLikeId(name)) {
    return { code: "nonsense", reason: `"${name}" looks like an id or random token, not a type name.` };
  }
  if (looksLikeDate(name)) {
    return { code: "nonsense", reason: `"${name}" looks like a date, not a type name.` };
  }
  if (looksLikeGibberish(name) || /asdf|qwer|zxcv|hjkl/.test(name)) {
    return { code: "nonsense", reason: `"${name}" looks like gibberish or a random string.` };
  }
  return null;
}

function existingNames(types: TypeSummary[]): Array<{ type: TypeSummary; candidate: string }> {
  const names: Array<{ type: TypeSummary; candidate: string }> = [];
  for (const type of types) {
    names.push({ type, candidate: type.name });
    for (const alias of type.aliases) names.push({ type, candidate: alias });
  }
  return names;
}

export function checkDuplicateName(name: string, types: TypeSummary[]): TypeCheckFailure | null {
  for (const { type, candidate } of existingNames(types)) {
    if (candidate === name) {
      return {
        code: "duplicate",
        reason: `"${name}" is already the type or alias "${candidate}" of "${type.name}".`,
        suggestedType: type.name,
      };
    }
  }
  return null;
}

export function checkNearDuplicateName(name: string, types: TypeSummary[]): TypeCheckFailure | null {
  for (const { type, candidate } of existingNames(types)) {
    if (namesMatchLoosely(name, candidate) || isNearSpelling(name, candidate) || isNearSpelling(stemTypeName(name), stemTypeName(candidate))) {
      return {
        code: "near_duplicate",
        reason: `"${name}" is a plural, spelling variant, or synonym of existing type "${type.name}".`,
        suggestedType: type.name,
      };
    }
  }
  return null;
}

export function checkUnnecessaryName(name: string, types: TypeSummary[], recordCount?: number | null): TypeCheckFailure | null {
  if (ATTRIBUTE_NAMES.has(name) || ATTRIBUTE_NAMES.has(stemTypeName(name))) {
    const suggested = types[0]?.name;
    return {
      code: "unnecessary",
      reason: `"${name}" is an attribute, not a type that should hold records.`,
      suggestedType: suggested,
    };
  }
  for (const type of types) {
    const prefixes = [type.name, ...type.aliases, stemTypeName(type.name)];
    for (const prefix of prefixes) {
      if (name.startsWith(`${prefix}-`) || name.endsWith(`-${prefix}`)) {
        return {
          code: "unnecessary",
          reason: `"${name}" is a narrow subtype or attribute of existing type "${type.name}".`,
          suggestedType: type.name,
        };
      }
    }
  }
  if (recordCount !== undefined && recordCount !== null && recordCount > 0 && recordCount <= 2 && types.length > 0) {
    const close = checkNearDuplicateName(name, types) ?? checkDuplicateName(name, types);
    if (close) return { ...close, code: "unnecessary" };
  }
  return null;
}

export function deterministicCreateCheck(input: {
  name: string;
  description?: string;
  aliases?: string[];
  types: TypeSummary[];
  recordCount?: number | null;
  requireDescription?: boolean;
  maxDescription?: number;
  maxAliases?: number;
}): TypeCheckFailure | null {
  if ((input.aliases ?? []).length > (input.maxAliases ?? 8)) {
    return { code: "alias_limit", reason: `A type can have at most ${input.maxAliases ?? 8} aliases.` };
  }
  if (input.requireDescription !== false && !isMeaningfulDescription(input.description, input.name, input.maxDescription ?? 500)) {
    return {
      code: "invalid_description",
      reason: "A meaningful description is required. Say what records of this type represent, in at least three words.",
    };
  }
  const nonsense = checkNonsenseName(input.name);
  if (nonsense) return nonsense;
  const duplicate = checkDuplicateName(input.name, input.types);
  if (duplicate) return duplicate;
  const near = checkNearDuplicateName(input.name, input.types);
  if (near) return near;
  const unnecessary = checkUnnecessaryName(input.name, input.types, input.recordCount);
  if (unnecessary) return unnecessary;
  for (const alias of input.aliases ?? []) {
    const aliasCheck = deterministicAliasCheck({ alias, typeName: input.name, types: input.types, pendingNames: [input.name] });
    if (aliasCheck) return aliasCheck;
  }
  return null;
}

export function deterministicAliasCheck(input: {
  alias: string;
  typeName: string;
  types: TypeSummary[];
  pendingNames?: string[];
}): TypeCheckFailure | null {
  const alias = normalizeTypeName(input.alias);
  if (alias === input.typeName) return null;
  const nonsense = checkNonsenseName(alias);
  if (nonsense) return { ...nonsense, reason: `Alias ${nonsense.reason.charAt(0).toLowerCase()}${nonsense.reason.slice(1)}` };
  if (ATTRIBUTE_NAMES.has(alias)) {
    return { code: "unnecessary", reason: `Alias "${alias}" is an attribute name, not another name for "${input.typeName}".` };
  }
  for (const pending of input.pendingNames ?? []) {
    if (pending !== input.typeName && (pending === alias || namesMatchLoosely(pending, alias))) {
      return { code: "duplicate", reason: `Alias "${alias}" conflicts with pending type "${pending}".`, suggestedType: pending };
    }
  }
  for (const type of input.types) {
    if (type.name === input.typeName) {
      continue;
    }
    if (type.name === alias || type.aliases.includes(alias) || namesMatchLoosely(type.name, alias) || type.aliases.some((item) => namesMatchLoosely(item, alias))) {
      return {
        code: "near_duplicate",
        reason: `Alias "${alias}" conflicts with existing type "${type.name}".`,
        suggestedType: type.name,
      };
    }
  }
  return null;
}

export function deterministicRenameCheck(input: {
  from: string;
  to: string;
  reason?: string;
  types: TypeSummary[];
  maxReason?: number;
}): TypeCheckFailure | null {
  const reason = (input.reason ?? "").trim();
  const maxReason = input.maxReason ?? 500;
  if (reason.length < 12 || reason.length > maxReason || reason.split(/\s+/).filter(Boolean).length < 3) {
    return { code: "invalid_description", reason: "A rename needs a reason of at least three words explaining why the current name is wrong." };
  }
  if (input.from === input.to) {
    return { code: "rename_rejected", reason: "The new name is the same as the current name." };
  }
  const nonsense = checkNonsenseName(input.to);
  if (nonsense) return nonsense;
  const others = input.types.filter((type) => type.name !== input.from);
  const duplicate = checkDuplicateName(input.to, others) ?? checkNearDuplicateName(input.to, others);
  if (duplicate && !looksLikeMisspelling(input.from, input.to) && !looksLikeMisspelling(input.from, duplicate.suggestedType ?? "")) {
    return { ...duplicate, code: "duplicate", reason: `Cannot rename to "${input.to}": ${duplicate.reason}` };
  }
  if (stemTypeName(input.from) === stemTypeName(input.to) && input.from !== input.to) {
    return {
      code: "rename_rejected",
      reason: `"${input.to}" is a plural or spelling variant of "${input.from}", which is a cosmetic change.`,
      suggestedType: input.from,
    };
  }
  if (looksLikeMisspelling(input.from, input.to)) {
    return null;
  }
  const synonymFrom = synonymCanonical(input.from);
  const synonymTo = synonymCanonical(input.to);
  if (synonymFrom && synonymTo && synonymFrom === synonymTo) {
    return {
      code: "rename_rejected",
      reason: `"${input.to}" is a synonym of "${input.from}". Keep the current name.`,
      suggestedType: input.from,
    };
  }
  return null;
}

export function looksLikeMisspelling(from: string, to: string): boolean {
  return isNearSpelling(from, to) || (levenshtein(from, to) > 0 && levenshtein(from, to) <= 2 && Math.min(from.length, to.length) >= 4);
}
