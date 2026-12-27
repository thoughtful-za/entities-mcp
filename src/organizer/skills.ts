import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CanonicalFactDef, LoadedSkill, SkillRules } from "./skill-types.js";

const SPEC_VERSION = "1.0.0";

function skillDirs(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return [
    process.env.ORGANIZER_SKILLS_DIR,
    join(here, "skills"),
    join(here, "..", "skills"),
    join(here, "..", "organizer", "skills"),
    join(process.cwd(), "src", "organizer", "skills"),
    join(process.cwd(), "dist", "organizer", "skills"),
    join(process.cwd(), "skills"),
  ].filter((value): value is string => Boolean(value));
}

function parseHeader(raw: string): { header: Record<string, string>; body: string } {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { header: {}, body: raw };
  const header: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    header[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { header, body: match[2] ?? "" };
}

function parseList(value: string | undefined): string[] {
  if (!value) return [];
  const trimmed = value.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map((item) => item.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  }
  return [trimmed.replace(/^["']|["']$/g, "")];
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function loadSkillMarkdown(raw: string): LoadedSkill | null {
  const { header, body } = parseHeader(raw);
  const id = header.skill;
  if (!id) return null;
  return {
    id,
    version: header.version ?? "0.0.0",
    status: header.status ?? "active",
    appliesTo: parseList(header.applies_to),
    sha256: sha256(body),
    text: raw,
    specVersion: SPEC_VERSION,
    rules: parseSkillRules(header.skill ?? "", raw),
  };
}

function readSkillFile(path: string): LoadedSkill | null {
  if (!existsSync(path)) return null;
  return loadSkillMarkdown(readFileSync(path, "utf8"));
}

export function parseSkillRules(skillId: string, raw: string): SkillRules | undefined {
  const match = raw.match(/```json\s*([\s\S]*?)```/);
  if (!match) return undefined;
  const parsed = JSON.parse(match[1]!) as Partial<SkillRules> & { facts?: CanonicalFactDef[] };
  if (!parsed.sameAt || !parsed.relatedAt || !Array.isArray(parsed.facts) || parsed.facts.length === 0) {
    throw new Error(`Skill ${skillId} is missing required machine-readable rules`);
  }
  for (const fact of parsed.facts) {
    if (!fact.name || !fact.cardinality || !fact.normalizer || !Array.isArray(fact.aliases)) {
      throw new Error(`Skill ${skillId} has an invalid fact definition`);
    }
  }
  return {
    id: skillId,
    sameAt: parsed.sameAt,
    relatedAt: parsed.relatedAt,
    uncertainMin: parsed.uncertainMin ?? 0,
    uncertainMax: parsed.uncertainMax ?? 0,
    candidateLimit: parsed.candidateLimit ?? 12,
    commonLimits: parsed.commonLimits ?? {},
    facts: parsed.facts,
    mergeNeedsStrong: parsed.mergeNeedsStrong ?? true,
    weights: parsed.weights ?? {},
    phoneClasses: parsed.phoneClasses ?? {},
  };
}

export function validateSkillFile(raw: string): SkillRules {
  const { header } = parseHeader(raw);
  if (!header.skill || !header.version) throw new Error("Skill file is missing skill or version");
  const rules = parseSkillRules(header.skill, raw);
  if (!rules) throw new Error(`Skill ${header.skill} has no machine-readable rules block`);
  return rules;
}

let cached: LoadedSkill[] | null = null;

export function loadShippedSkills(): LoadedSkill[] {
  if (cached) return cached;
  const found = new Map<string, LoadedSkill>();
  for (const dir of skillDirs()) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".md")) continue;
      const skill = readSkillFile(join(dir, name));
      if (skill && !found.has(skill.id)) found.set(skill.id, skill);
    }
    if (found.size > 0) break;
  }
  cached = [...found.values()];
  return cached;
}

export function resetSkillCache(): void {
  cached = null;
}

export function skillFilesForValidation(): Array<{ id: string; raw: string }> {
  return loadShippedSkills()
    .filter((skill) => ["people", "organization", "product", "generic"].includes(skill.id))
    .map((skill) => ({ id: skill.id, raw: skill.text }));
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const pb = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

export function pickSkill(typeName: string, overrides: LoadedSkill[] = []): LoadedSkill {
  const all = [...loadShippedSkills(), ...overrides].filter((skill) => skill.status === "active" || skill.status === "draft");
  const normalized = typeName.trim().toLowerCase();
  const matches = all.filter((skill) => skill.appliesTo.includes(normalized) || skill.appliesTo.includes("*") && skill.id === "generic");
  const typed = matches.filter((skill) => skill.id !== "generic" && skill.id !== "shared-spec" && skill.id !== "reprocessing");
  const pool = typed.length > 0 ? typed : all.filter((skill) => skill.id === "generic");
  pool.sort((a, b) => compareVersions(b.version, a.version));
  const picked = pool[0] ?? all.find((skill) => skill.id === "generic");
  if (!picked) {
    throw new Error("Generic organizer skill is missing from the package");
  }
  return picked;
}

export function sharedSpec(): LoadedSkill {
  const spec = loadShippedSkills().find((skill) => skill.id === "shared-spec");
  if (!spec) throw new Error("Shared organizer spec is missing from the package");
  return spec;
}

const PEOPLE_FACTS: CanonicalFactDef[] = [
  { name: "full_name", cardinality: "single", aliases: ["name", "fullname", "full name", "contact name", "customer"], normalizer: "name", role: "supporting" },
  { name: "given_name", cardinality: "single", aliases: ["first name", "firstname", "forename"], normalizer: "name", role: "supporting" },
  { name: "family_name", cardinality: "single", aliases: ["surname", "last name", "lastname"], normalizer: "name", role: "supporting" },
  { name: "nickname", cardinality: "multi", aliases: ["aka", "also known as", "known as"], normalizer: "name", role: "supporting" },
  { name: "phone", cardinality: "multi", aliases: ["tel", "telephone", "phone number", "contact number", "phone"], normalizer: "phone", role: "identity" },
  { name: "mobile", cardinality: "multi", aliases: ["cell", "cellphone", "mobile number", "cell number", "whatsapp", "mobile"], normalizer: "phone", role: "identity" },
  { name: "landline", cardinality: "multi", aliases: ["office", "office tel", "work phone"], normalizer: "phone", role: "connection" },
  { name: "email", cardinality: "multi", aliases: ["e-mail", "mail", "email address", "email"], normalizer: "email", role: "identity" },
  { name: "national_id", cardinality: "multi", aliases: ["id number", "id no", "identity number", "sa id", "national_id"], normalizer: "id_number", role: "identity" },
  { name: "passport_number", cardinality: "multi", aliases: ["passport", "passport no"], normalizer: "text", role: "identity" },
  { name: "date_of_birth", cardinality: "single", aliases: ["dob", "birthday", "birth date", "born", "date_of_birth"], normalizer: "date", role: "noise" },
  { name: "address", cardinality: "multi", aliases: ["street", "home address", "residential address", "postal address", "address"], normalizer: "text", role: "supporting" },
  { name: "city", cardinality: "single", aliases: ["town", "location", "city"], normalizer: "text", role: "noise" },
  { name: "employer", cardinality: "multi", aliases: ["company", "organisation", "organization", "works at", "workplace", "employer"], normalizer: "name", role: "connection" },
  { name: "job_title", cardinality: "single", aliases: ["role", "position", "title", "job_title"], normalizer: "text", role: "noise" },
  { name: "website", cardinality: "multi", aliases: ["url", "homepage", "profile", "website"], normalizer: "url", role: "supporting" },
  { name: "social_handle", cardinality: "multi", aliases: ["linkedin", "facebook", "twitter", "instagram", "handle"], normalizer: "url", role: "identity" },
];

const ORG_FACTS: CanonicalFactDef[] = [
  { name: "legal_name", cardinality: "single", aliases: ["registered name", "company name", "company", "name", "legal_name"], normalizer: "name", role: "supporting" },
  { name: "trading_name", cardinality: "multi", aliases: ["trade name", "brand", "trading as", "t/a", "dba"], normalizer: "name", role: "supporting" },
  { name: "registration_number", cardinality: "multi", aliases: ["reg no", "cipc", "company registration", "enterprise number", "reg", "registration_number"], normalizer: "registration_number", role: "identity" },
  { name: "vat_number", cardinality: "multi", aliases: ["vat", "vat no", "tax number"], normalizer: "text", role: "identity" },
  { name: "website", cardinality: "multi", aliases: ["url", "site", "homepage", "domain", "website"], normalizer: "url", role: "identity" },
  { name: "email", cardinality: "multi", aliases: ["e-mail", "contact email", "email"], normalizer: "email", role: "identity" },
  { name: "phone", cardinality: "multi", aliases: ["tel", "telephone", "contact number", "switchboard", "phone"], normalizer: "phone", role: "supporting" },
  { name: "address", cardinality: "multi", aliases: ["street", "physical address", "premises", "address"], normalizer: "text", role: "supporting" },
  { name: "city", cardinality: "single", aliases: ["town", "city"], normalizer: "text", role: "noise" },
  { name: "industry", cardinality: "single", aliases: ["sector", "category", "industry"], normalizer: "text", role: "noise" },
  { name: "contact_person", cardinality: "multi", aliases: ["contact", "representative", "manager"], normalizer: "name", role: "connection" },
  { name: "branch", cardinality: "multi", aliases: ["branch name", "store", "location name", "branch"], normalizer: "text", role: "supporting" },
];

const PRODUCT_FACTS: CanonicalFactDef[] = [
  { name: "sku", cardinality: "multi", aliases: ["code", "item code", "product code", "stock code", "part number", "part no", "sku"], normalizer: "sku", role: "identity" },
  { name: "mpn", cardinality: "multi", aliases: ["manufacturer part number", "model", "model number", "model no", "mpn"], normalizer: "sku", role: "identity" },
  { name: "gtin", cardinality: "multi", aliases: ["barcode", "ean", "upc", "gtin13", "ean13", "gtin"], normalizer: "gtin", role: "identity" },
  { name: "brand", cardinality: "single", aliases: ["make", "manufacturer", "vendor brand", "brand"], normalizer: "name", role: "supporting" },
  { name: "product_name", cardinality: "single", aliases: ["name", "title", "product_name"], normalizer: "text", role: "supporting" },
  { name: "variant", cardinality: "multi", aliases: ["size", "colour", "color", "voltage", "pack", "length", "capacity", "variant"], normalizer: "text", role: "supporting" },
  { name: "category", cardinality: "single", aliases: ["type", "group", "category"], normalizer: "text", role: "noise" },
  { name: "price", cardinality: "single", aliases: ["cost", "retail", "selling price", "price"], normalizer: "text", role: "noise" },
  { name: "supplier", cardinality: "multi", aliases: ["supplier name", "vendor", "supplier"], normalizer: "name", role: "connection" },
  { name: "url", cardinality: "multi", aliases: ["product url", "link", "page", "url"], normalizer: "url", role: "identity" },
];

const GENERIC_FACTS: CanonicalFactDef[] = [
  { name: "email", cardinality: "multi", aliases: ["email", "e-mail", "contact"], normalizer: "email", role: "identity" },
  { name: "phone", cardinality: "multi", aliases: ["phone", "tel", "mobile"], normalizer: "phone", role: "supporting" },
  { name: "url", cardinality: "multi", aliases: ["url", "website", "link"], normalizer: "url", role: "identity" },
  { name: "name", cardinality: "single", aliases: ["name", "title"], normalizer: "name", role: "supporting" },
  { name: "date", cardinality: "single", aliases: ["date"], normalizer: "date", role: "noise" },
  { name: "city", cardinality: "single", aliases: ["city", "venue", "place", "country"], normalizer: "text", role: "noise" },
];

export function rulesFor(skillId: string): SkillRules {
  const skill = loadShippedSkills().find((item) => item.id === skillId) ?? loadShippedSkills().find((item) => item.id === "generic");
  if (skill?.rules) return skill.rules;
  throw new Error(`Skill ${skillId} has no machine-readable rules`);
}

export function aliasMap(facts: CanonicalFactDef[]): Map<string, CanonicalFactDef> {
  const map = new Map<string, CanonicalFactDef>();
  for (const fact of facts) {
    map.set(fact.name, fact);
    for (const alias of fact.aliases) map.set(alias.toLowerCase(), fact);
  }
  return map;
}

export function hintSkillId(typeName: string, content: string): string | undefined {
  const hay = `${typeName} ${content}`.toLowerCase();
  if (/\b(person|people|contact|customer|client|staff|user|member)\b/.test(hay)) return "people";
  if (/\b(company|business|supplier|vendor|organisation|organization|shop)\b/.test(hay)) return "organization";
  if (/\b(product|item|sku|part|catalogue|catalog)\b/.test(hay)) return "product";
  return undefined;
}
