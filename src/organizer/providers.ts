import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import type { AppConfig } from "../config.js";
import { AppError } from "../errors.js";
import { levenshtein } from "../normalize.js";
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
    if (payload.task === "type_review" || payload.task === "rename_review" || payload.task === "alias_review") {
      const review = payload as {
        task: string;
        request?: { name?: string; description?: string; from?: string; to?: string; reason?: string };
        alias?: string;
        type?: string;
        types?: Array<{ name: string; aliases?: string[] }>;
      };
      if (review.task === "alias_review") {
        const alias = String(review.alias ?? "");
        if (!alias || /^(test|foo|asdf|tmp)/.test(alias)) {
          return JSON.stringify({ decision: "reject", reason_code: "nonsense", reason: "Alias is not a real name" });
        }
        return JSON.stringify({ decision: "approve", reason_code: "approved", reason: "Alias is acceptable" });
      }
      if (review.task === "rename_review") {
        const from = String(review.request?.from ?? "");
        const to = String(review.request?.to ?? "");
        const misspelled = Boolean(from && to && from !== to && (from.includes("peple") || levenshtein(from, to) <= 2));
        if (misspelled) {
          return JSON.stringify({ decision: "approve", reason_code: "approved", reason: "Current name is misspelled" });
        }
        return JSON.stringify({
          decision: "reject",
          reason_code: "rename_rejected",
          reason: "Rename is cosmetic or would churn existing clients",
          suggested_type: from,
        });
      }
      const name = String(review.request?.name ?? "");
      const existing = (review.types ?? []).some((type) => type.name === name || (type.aliases ?? []).includes(name));
      if (existing) {
        return JSON.stringify({ decision: "reject", reason_code: "duplicate", reason: "Type already exists", suggested_type: name });
      }
      if (!name || /^(test|foo|asdf|tmp)/.test(name)) {
        return JSON.stringify({ decision: "reject", reason_code: "nonsense", reason: "Name is nonsense" });
      }
      return JSON.stringify({ decision: "approve", reason_code: "approved", reason: "Type is distinct and useful" });
    }
    if (payload.task === "answer_from_records") {
      const bits = (payload.records ?? []).map((record) => record.summary).join(" ");
      return JSON.stringify({ answer: bits || "No organized records matched." });
    }
    if (payload.task === "panel_vote") {
      const votePayload = payload as {
        records?: Array<{ id: string; content: unknown; facts?: Array<{ canonical?: string; normalized?: string; value?: string }> }>;
        evidence?: Array<{ class?: string; fact?: string }>;
        score?: number;
      };
      const records = votePayload.records ?? [];
      const left = records[0];
      const right = records[1];
      const leftText = JSON.stringify(left?.content ?? "").toLowerCase();
      const rightText = JSON.stringify(right?.content ?? "").toLowerCase();
      const leftName = leftText.split(/[^a-z]+/).filter((part) => part.length > 2).slice(0, 2).join(" ");
      const rightName = rightText.split(/[^a-z]+/).filter((part) => part.length > 2).slice(0, 2).join(" ");
      const strong = (votePayload.evidence ?? []).some((item) => item.class === "strong");
      const connection = (votePayload.evidence ?? []).some((item) => item.class === "connection");
      if (strong || (leftName && leftName === rightName) || (votePayload.score ?? 0) >= 7) {
        return JSON.stringify({ decision: "same", reason: "Shared identity or matching name", evidence: ["name"] });
      }
      if (connection) return JSON.stringify({ decision: "related", reason: "Connection only", evidence: ["connection"] });
      return JSON.stringify({ decision: "separate", reason: "Not enough agreement", evidence: [] });
    }
    const record = (payload as { record?: { id: string; type: string; content: unknown } }).record;
    const content = typeof record?.content === "string" ? record.content : JSON.stringify(record?.content ?? "");
    const facts: Array<{ key: string; value: string }> = [];
    if (record?.content && typeof record.content === "object" && !Array.isArray(record.content)) {
      for (const [key, value] of Object.entries(record.content as Record<string, unknown>)) {
        if (value !== null && value !== undefined) facts.push({ key, value: String(value) });
      }
    } else {
      const role = /role:\s*([a-z0-9-]+)/i.exec(content)?.[1];
      if (role) facts.push({ key: "role", value: role });
      const name = content.split(/ role:|,| tel | mobile /i)[0]?.trim();
      if (name) facts.push({ key: "name", value: name });
    }
    return JSON.stringify({
      summary: content.slice(0, 160) || "Empty record",
      facts,
      related: [],
      type_check: { ok: true, confidence: 0.2, reason: "Current type is acceptable" },
      duplicate_of: null,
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

export function parseProviderSpec(spec: string, fallback: AppConfig["organizerProvider"]): { provider: AppConfig["organizerProvider"]; model: string } {
  const trimmed = spec.trim();
  for (const provider of ["bedrock", "openai", "fake"] as const) {
    const prefix = `${provider}:`;
    if (trimmed.startsWith(prefix)) {
      return { provider, model: trimmed.slice(prefix.length) };
    }
  }
  return { provider: fallback, model: trimmed };
}

export function createNamedProvider(config: AppConfig, spec: string): OrganizerProvider {
  const { provider, model } = parseProviderSpec(spec, config.organizerProvider);
  if (provider === "fake") {
    const fake = new FakeProvider();
    fake.name = model || "fake-organizer";
    return fake;
  }
  if (provider === "openai") {
    if (!config.openaiBaseUrl || !config.openaiApiKey) {
      throw new Error("OPENAI_BASE_URL and OPENAI_API_KEY are required for an openai panel model");
    }
    return new OpenAICompatibleProvider(config.openaiBaseUrl, config.openaiApiKey, model);
  }
  if (!config.awsRegion) throw new Error("AWS_REGION is required for a bedrock panel model");
  return new BedrockProvider(config.awsRegion, model, config.organizerMaxTokens, config.organizerTemperature);
}

export function createPanelProviders(config: AppConfig, primary: OrganizerProvider): { panel: OrganizerProvider[]; tieBreak?: OrganizerProvider } {
  const specs = config.organizerPanelModels;
  const panel = specs.length > 0 ? specs.map((spec) => createNamedProvider(config, spec)) : [primary];
  const tieBreak = config.organizerPanelTiebreak ? createNamedProvider(config, config.organizerPanelTiebreak) : undefined;
  return { panel, tieBreak };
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
