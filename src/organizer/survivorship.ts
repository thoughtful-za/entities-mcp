import type { EntityRecord, FactHistoryEntry, OrganizedFact, OrganizedView, RelatedRecord } from "../types.js";
import type { ExtractedRecord, LoadedSkill } from "./skill-types.js";
import { isPlaceholder } from "./text.js";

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
  return {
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
  };
}
