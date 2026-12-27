import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import type { AppConfig } from "../config.js";
import { AppError } from "../errors.js";
import { converseText } from "./bedrock-text.js";

export interface CompleteOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface OrganizerProvider {
  name: string;
  complete(system: string, user: string, options?: CompleteOptions): Promise<string>;
}

export function organizerTimeoutError(): AppError {
  return new AppError("organizer_timeout", "The organizer model call timed out. Retry shortly.", 503, true);
}

function timeoutSignal(timeoutMs: number | undefined, signal?: AbortSignal): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = timeoutMs && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  return {
    signal: controller.signal,
    cancel: () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

export function isTemperatureRejected(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const name = error && typeof error === "object" && "name" in error ? String((error as { name: string }).name) : "";
  return name === "ValidationException" && /temperature/i.test(message);
}

class FakeProvider implements OrganizerProvider {
  name = "fake-organizer";

  async complete(_system: string, user: string, options?: CompleteOptions): Promise<string> {
    if (options?.signal?.aborted) throw organizerTimeoutError();
    const payload = JSON.parse(user) as {
      task?: string;
      question?: string;
      record?: { id: string; type: string; content: unknown };
      candidates?: Array<{ id: string; type: string; summary: string }>;
      records?: Array<{ id: string; summary: string }>;
    };
    if (payload.task === "answer_from_records") {
      const bits = (payload.records ?? []).map((record) => record.summary).join(" ");
      return JSON.stringify({ answer: bits || "No organized records matched." });
    }
    const content = typeof payload.record?.content === "string" ? payload.record.content : JSON.stringify(payload.record?.content ?? "");
    const head = content.toLowerCase().split(/\s+/).slice(0, 2).join(" ");
    const duplicate = (payload.candidates ?? []).find((candidate) => candidate.summary.toLowerCase().startsWith(head) && head.length > 3);
    const related = (payload.candidates ?? [])
      .filter((candidate) => candidate.id !== payload.record?.id && content.toLowerCase().includes(candidate.summary.toLowerCase().split(" ")[0] ?? "___"))
      .slice(0, 3)
      .map((candidate) => ({ id: candidate.id, type: candidate.type, reason: "Mentioned in the record content" }));
    const role = /role:\s*([a-z0-9-]+)/i.exec(content)?.[1];
    return JSON.stringify({
      summary: content.slice(0, 160) || "Empty record",
      facts: [
        { key: "type", value: payload.record?.type ?? "unknown" },
        ...(role ? [{ key: "role", value: role }] : []),
      ],
      related,
      type_check: { ok: true, reason: "Current type is acceptable" },
      duplicate_of: duplicate?.id ?? null,
    });
  }
}

export class OpenAICompatibleProvider implements OrganizerProvider {
  name: string;

  constructor(
    private baseUrl: string,
    private apiKey: string,
    private model: string,
  ) {
    this.name = model;
  }

  async complete(system: string, user: string, options?: CompleteOptions): Promise<string> {
    const timeout = timeoutSignal(options?.timeoutMs, options?.signal);
    try {
      const response = await fetch(`${this.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
        signal: timeout.signal,
      });
      if (!response.ok) {
        throw new AppError("organizer_provider", `OpenAI-compatible provider returned HTTP ${response.status}`, 502, true);
      }
      const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const text = json.choices?.[0]?.message?.content;
      if (!text) throw new AppError("organizer_provider", "OpenAI-compatible provider returned no content", 502, true);
      return text;
    } catch (error) {
      if (timeout.signal.aborted) throw organizerTimeoutError();
      throw error;
    } finally {
      timeout.cancel();
    }
  }
}

class BedrockProvider implements OrganizerProvider {
  name: string;
  private client: BedrockRuntimeClient;

  constructor(
    region: string,
    modelId: string,
    private maxTokens: number,
    private temperature?: number,
  ) {
    this.name = modelId;
    this.client = new BedrockRuntimeClient({ region, maxAttempts: 2 });
  }

  async complete(system: string, user: string, options?: CompleteOptions): Promise<string> {
    const timeout = timeoutSignal(options?.timeoutMs, options?.signal);
    try {
      return await this.converse(system, user, this.temperature, timeout.signal);
    } catch (error) {
      if (timeout.signal.aborted) throw organizerTimeoutError();
      if (this.temperature !== undefined && isTemperatureRejected(error)) {
        return this.converse(system, user, undefined, timeout.signal);
      }
      throw error;
    } finally {
      timeout.cancel();
    }
  }

  private async converse(
    system: string,
    user: string,
    temperature: number | undefined,
    abortSignal: AbortSignal,
  ): Promise<string> {
    const result = await this.client.send(
      new ConverseCommand({
        modelId: this.name,
        system: [{ text: system }],
        messages: [{ role: "user", content: [{ text: user }] }],
        inferenceConfig: {
          maxTokens: this.maxTokens,
          ...(temperature === undefined ? {} : { temperature }),
        },
      }),
      { abortSignal },
    );
    const text = converseText(result.output?.message?.content);
    if (!text) throw new AppError("organizer_provider", "Bedrock returned no content", 502, true);
    return text;
  }
}

export function createOrganizerProvider(config: AppConfig): OrganizerProvider | null {
  if (config.organizerProvider === "off") return null;
  if (config.organizerProvider === "fake") return new FakeProvider();
  if (config.organizerProvider === "openai") {
    if (!config.openaiBaseUrl || !config.openaiApiKey || !config.organizerModel) {
      throw new Error("OPENAI_BASE_URL, OPENAI_API_KEY and ORGANIZER_MODEL are required when ORGANIZER_PROVIDER=openai");
    }
    return new OpenAICompatibleProvider(config.openaiBaseUrl, config.openaiApiKey, config.organizerModel);
  }
  if (config.organizerProvider === "bedrock") {
    if (!config.organizerModel || !config.awsRegion) {
      throw new Error("ORGANIZER_MODEL and AWS_REGION are required when ORGANIZER_PROVIDER=bedrock");
    }
    return new BedrockProvider(config.awsRegion, config.organizerModel, config.organizerMaxTokens, config.organizerTemperature);
  }
  throw new Error("ORGANIZER_PROVIDER must be off, fake, bedrock, or openai");
}
