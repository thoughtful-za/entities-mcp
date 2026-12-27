export interface ConverseContentBlock {
  text?: string;
  reasoningContent?: unknown;
}

export function converseText(content: ConverseContentBlock[] | undefined): string {
  return (content ?? [])
    .filter((part) => typeof part.text === "string" && part.reasoningContent === undefined)
    .map((part) => part.text ?? "")
    .join("");
}
