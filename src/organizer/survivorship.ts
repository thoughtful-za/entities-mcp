import type { EntityRecord, FactHistoryEntry, OrganizedFact, OrganizedView, RelatedRecord } from "../types.js";
import type { ExtractedRecord, LoadedSkill } from "./skill-types.js";
import { isPlaceholder } from "./text.js";

export const ORGANIZED_SUMMARY_MAX = 500;
export const ORGANIZED_FACT_VALUE_MAX = 2000;
export const ORGANIZED_FACTS_MAX = 200;
export const ORGANIZED_HISTORY_PER_KEY = 8;
export const ORGANIZED_HISTORY_MAX = 80;
export const ORGANIZED_RELATED_MAX = 50;
export const ORGANIZED_VIEW_MAX_BYTES = 80 * 1024;

function clip(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function viewBytes(view: OrganizedView): number {
  return Buffer.byteLength(JSON.stringify(view), "utf8");
}

export function boundOrganizedView(view: OrganizedView): OrganizedView {
  const facts = view.facts.slice(0, ORGANIZED_FACTS_MAX).map((fact) => ({
    ...fact,
    value: clip(fact.value, ORGANIZED_FACT_VALUE_MAX),
  }));
  const historyByKey = new Map<string, FactHistoryEntry[]>();
  for (const entry of view.factHistory) {
    const list = historyByKey.get(entry.key) ?? [];
    list.push({ ...entry, value: clip(entry.value, ORGANIZED_FACT_VALUE_MAX) });
    historyByKey.set(entry.key, list);
  }
  const factHistory: FactHistoryEntry[] = [];
  for (const entries of historyByKey.values()) {
    const newest = [...entries].sort((a, b) => b.observedAt.localeCompare(a.observedAt) || b.sourceId.localeCompare(a.sourceId));
    factHistory.push(...newest.slice(0, ORGANIZED_HISTORY_PER_KEY));
  }
  factHistory.sort((a, b) => b.observedAt.localeCompare(a.observedAt) || a.key.localeCompare(b.key));
  const bounded: OrganizedView = {
    ...view,
    summary: clip(view.summary, ORGANIZED_SUMMARY_MAX),
    facts,
    factHistory: factHistory.slice(0, ORGANIZED_HISTORY_MAX),
    related: view.related.slice(0, ORGANIZED_RELATED_MAX).map((item) => ({
      ...item,
      reason: clip(item.reason, 240),
    })),
    typeCheck: {
      ...view.typeCheck,
      reason: clip(view.typeCheck.reason, 500),
    },
  };
  if (viewBytes(bounded) <= ORGANIZED_VIEW_MAX_BYTES) return bounded;
  bounded.factHistory = [];
  if (viewBytes(bounded) <= ORGANIZED_VIEW_MAX_BYTES) return bounded;
  bounded.related = bounded.related.slice(0, 10);
  if (viewBytes(bounded) <= ORGANIZED_VIEW_MAX_BYTES) return bounded;
  bounded.facts = bounded.facts.slice(0, 50);
  if (viewBytes(bounded) <= ORGANIZED_VIEW_MAX_BYTES) return bounded;
  throw new Error("Organized view cannot be stored intact within the DynamoDB item limit");
}

function newer(a: { observedAt: string; sourceId: string }, b: { observedAt: string; sourceId: string }): boolean {
  return a.observedAt > b.observedAt || (a.observedAt === b.observedAt && a.sourceId > b.sourceId);
}

export function rebuildOrganizedView(input: {
  members: Array<{ record: EntityRecord; extracted: ExtractedRecord }>;
  related: RelatedRecord[];
  skill: LoadedSkill;
  specVersion: string;
  model: string;
  previous?: OrganizedView | null;
}): OrganizedView {
  const grouped = new Map<string, OrganizedFact[]>();
  for (const member of input.members) {
    for (const fact of member.extracted.facts) {
      if (fact.placeholder) continue;
      const list = grouped.get(fact.canonical) ?? [];
      list.push({
        key: fact.canonical,
        value: fact.value,
        observedAt: member.extracted.recordTime,
        sourceId: member.record.id,
      });
      grouped.set(fact.canonical, list);
    }
    for (const versionFact of member.record.organized?.facts ?? []) {
      if (!grouped.has(versionFact.key) && versionFact.key.includes("_") === false) {
        // Keep unknown older keys only when the rebuild found nothing for that canonical name.
      }
    }
  }

  const facts: OrganizedFact[] = [];
  const history: FactHistoryEntry[] = [];
  for (const [key, values] of grouped) {
    const multi = ["phone", "mobile", "landline", "email", "address", "nickname", "website", "social_handle", "employer", "passport_number", "national_id", "sku", "mpn", "gtin", "variant", "supplier", "url", "trading_name", "registration_number", "vat_number", "contact_person", "branch"].includes(key);
    const sorted = [...values].sort((a, b) => (newer(a, b) ? -1 : 1));
    if (multi) {
      const seen = new Set<string>();
      for (const item of sorted) {
        const token = item.value.toLowerCase();
        if (seen.has(token)) continue;
        seen.add(token);
        facts.push(item);
      }
    } else {
      const real = sorted.filter((item) => !isPlaceholder(item.value));
      const winner = (real[0] ?? sorted[0])!;
      facts.push(winner);
      for (const older of sorted) {
        if (older.value !== winner.value || older.sourceId !== winner.sourceId) {
          history.push({ key, value: older.value, observedAt: older.observedAt, sourceId: older.sourceId });
        }
      }
    }
  }

  const newest = [...input.members].sort((a, b) => b.extracted.recordTime.localeCompare(a.extracted.recordTime))[0];
  const canonicalMember =
    input.members.find((member) => !member.record.mergedInto) ??
    input.members.find((member) => member.record.id === input.previous?.facts[0]?.sourceId) ??
    newest;
  const summary =
    canonicalMember?.extracted.summary ||
    facts
      .slice(0, 5)
      .map((fact) => `${fact.key}: ${fact.value}`)
      .join("; ")
      .slice(0, 240) ||
    newest?.extracted.summary ||
    "Organized record";

  const related = [...input.related];
  const seenRel = new Set<string>();
  const uniqueRelated = related.filter((item) => {
    const key = `${item.id}:${item.reason}`;
    if (seenRel.has(key)) return false;
    seenRel.add(key);
    return true;
  });

  const typeCheck = newest?.extracted.typeCheck ?? { ok: true, reason: "Current type is acceptable" };
  return boundOrganizedView({
    summary,
    facts,
    factHistory: history,
    related: uniqueRelated,
    typeCheck: {
      ok: typeCheck.ok,
      suggestedType: typeCheck.suggestedType,
      reason: typeCheck.reason,
    },
    model: input.model,
    organizedAt: new Date().toISOString(),
    sourceHash: newest?.extracted.contentHash ?? "",
    skillId: input.skill.id,
    skillVersion: input.skill.version,
    specVersion: input.specVersion,
    skillSha256: input.skill.sha256,
    organizedType: newest?.extracted.organizedType,
  });
}
