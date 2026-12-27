import { AppError } from "../errors.js";
import { isValidTypeName, normalizeTypeName } from "../normalize.js";
import type { OrganizedView, TypeSummary } from "../types.js";

export interface RawOrganizerOutput {
  summary?: unknown;
  facts?: unknown;
  related?: unknown;
  type_check?: unknown;
  duplicate_of?: unknown;
}

function asString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return null;
  return trimmed;
}

export function validateOrganizerOutput(
  raw: RawOrganizerOutput,
  input: {
    recordId: string;
    currentType: string;
    types: TypeSummary[];
    knownIds: Set<string>;
    model: string;
    sourceHash: string;
  },
): { organized: OrganizedView; duplicateOf?: string } {
  const summary = asString(raw.summary, 500);
  if (!summary) throw new AppError("organizer_invalid", "Organizer summary is missing or too long");

  const facts = Array.isArray(raw.facts)
    ? raw.facts
        .map((item) => {
          if (!item || typeof item !== "object") return null;
          const key = asString((item as { key?: unknown }).key, 80);
          const value = asString((item as { value?: unknown }).value, 300);
          return key && value ? { key, value, observedAt: "", sourceId: "" } : null;
        })
        .filter((item): item is { key: string; value: string; observedAt: string; sourceId: string } => Boolean(item))
        .slice(0, 20)
    : [];

  const typeNames = new Set(input.types.map((type) => type.name));
  const related = Array.isArray(raw.related)
    ? raw.related
        .map((item) => {
          if (!item || typeof item !== "object") return null;
          const id = asString((item as { id?: unknown }).id, 80);
          const type = asString((item as { type?: unknown }).type, 64);
          const reason = asString((item as { reason?: unknown }).reason, 200);
          if (!id || !type || !reason) return null;
          if (id === input.recordId || !input.knownIds.has(id)) return null;
          const normalized = normalizeTypeName(type);
          if (!typeNames.has(normalized)) return null;
          return { id, type: normalized, reason };
        })
        .filter((item): item is { id: string; type: string; reason: string } => Boolean(item))
        .slice(0, 20)
    : [];

  const check = raw.type_check && typeof raw.type_check === "object" ? (raw.type_check as Record<string, unknown>) : {};
  const suggestedRaw = typeof check.suggested_type === "string" ? normalizeTypeName(check.suggested_type) : "";
  const suggestedType = suggestedRaw && isValidTypeName(suggestedRaw) && typeNames.has(suggestedRaw) ? suggestedRaw : undefined;
  const typeCheck = {
    ok: check.ok !== false && (!suggestedType || suggestedType === input.currentType),
    suggestedType,
    reason: asString(check.reason, 300) ?? "No type issue reported",
  };

  let duplicateOf: string | undefined;
  if (typeof raw.duplicate_of === "string" && raw.duplicate_of !== input.recordId && input.knownIds.has(raw.duplicate_of)) {
    duplicateOf = raw.duplicate_of;
  }

  return {
    organized: {
      summary,
      facts,
      factHistory: [],
      related,
      typeCheck,
      model: input.model,
      organizedAt: new Date().toISOString(),
      sourceHash: input.sourceHash,
    },
    duplicateOf,
  };
}

export function extractJsonObject(text: string): RawOrganizerOutput {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new AppError("organizer_invalid", "Organizer did not return JSON");
  }
  try {
    return JSON.parse(text.slice(start, end + 1)) as RawOrganizerOutput;
  } catch {
    throw new AppError("organizer_invalid", "Organizer returned invalid JSON");
  }
}
