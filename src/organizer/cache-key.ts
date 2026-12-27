import { hashContent } from "./hash.js";
import type { LoadedSkill } from "./skill-types.js";

export const EXTRACT_CACHE_VERSION = "v2";

export function extractCacheKey(content: unknown, skill: Pick<LoadedSkill, "id" | "version">): string {
  return `${EXTRACT_CACHE_VERSION}:${hashContent(content)}:${skill.id}@${skill.version}`;
}
