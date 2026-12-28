import { createHash } from "node:crypto";

export function hashContent(content: unknown): string {
  return createHash("sha256").update(JSON.stringify(content) ?? "", "utf8").digest("hex");
}

export function organizedSearchText(rawSearchText: string, organized?: { summary: string; facts: Array<{ key: string; value: string }> } | null): string {
  if (!organized) return rawSearchText;
  const facts = organized.facts.map((fact) => `${fact.key} ${fact.value}`).join(" ");
  return `${rawSearchText} ${organized.summary} ${facts}`.toLowerCase().slice(0, 65536);
}
