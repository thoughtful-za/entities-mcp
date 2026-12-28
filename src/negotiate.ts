import { levenshtein, normalizeTypeName } from "./normalize.js";
import type { CloseMatch, TypeSummary } from "./types.js";

export function findCloseMatches(requested: string, types: TypeSummary[], limit = 5): CloseMatch[] {
  const needle = normalizeTypeName(requested);
  if (!needle) return [];
  const scored: CloseMatch[] = [];

  for (const type of types) {
    const candidates = [type.name, ...type.aliases];
    let best = Number.POSITIVE_INFINITY;
    let bestCandidate = type.name;
    for (const candidate of candidates) {
      const distance = levenshtein(needle, candidate);
      if (distance < best) {
        best = distance;
        bestCandidate = candidate;
      }
    }

    const prefix = type.name.startsWith(needle) || needle.startsWith(type.name) || type.aliases.some((alias) => alias.startsWith(needle) || needle.startsWith(alias));
    const contained = type.name.includes(needle) || needle.includes(type.name);
    const close = best <= Math.max(2, Math.floor(needle.length / 3));
    if (!prefix && !contained && !close) continue;

    let reason = `similar to "${bestCandidate}"`;
    if (prefix) reason = `starts with or is a prefix of "${bestCandidate}"`;
    else if (contained) reason = `overlaps with "${bestCandidate}"`;

    const score = (prefix ? 0 : 10) + (contained ? 0 : 5) + best;
    scored.push({
      name: type.name,
      description: type.description,
      count: type.count,
      aliases: type.aliases,
      score,
      reason,
    });
  }

  return scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name)).slice(0, limit);
}

export function negotiationPayload(requested: string, types: TypeSummary[]) {
  const closeMatches = findCloseMatches(requested, types);
  return {
    status: "type_negotiation_required" as const,
    stored: false,
    requested_type: requested,
    normalized_type: normalizeTypeName(requested),
    message:
      `Type "${requested}" is not a known type or alias. Nothing was stored. ` +
      `Resubmit with an existing type, or set create_type to true to propose a new type for review. ` +
      `To remember the original word, resubmit with remember_alias set to that word.`,
    types,
    close_matches: closeMatches.map(({ score: _score, ...match }) => match),
  };
}
