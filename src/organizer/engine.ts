import type { AppConfig } from "../config.js";
import { AppError } from "../errors.js";
import type { Store } from "../store/types.js";
import { recordTime } from "../time.js";
import type { EntityRecord, FactHistoryEntry, OrganizedFact } from "../types.js";
import { hashContent, organizedSearchText } from "./hash.js";
import { buildAnswerPrompt, buildOrganizerPrompt, ORGANIZER_SYSTEM_PROMPT } from "./prompt.js";
import type { OrganizerProvider } from "./providers.js";
import { remainingSearchMs } from "../store/opensearch-deadline.js";
import type { OrganizerQueue } from "./queue.js";
import { extractJsonObject, validateOrganizerOutput } from "./validate.js";

export class OrganizerEngine {
  constructor(
    private store: Store,
    private config: AppConfig,
    private provider: OrganizerProvider,
    private queue: OrganizerQueue,
  ) {}

  enabled(): boolean {
    return this.config.organizerProvider !== "off";
  }

  async enqueue(ids: string[]): Promise<void> {
    if (!this.enabled()) return;
    for (const id of ids) {
      const record = await this.store.getEntity(id);
      if (!record) continue;
      const sourceHash = hashContent(record.content);
      if (record.organizationStatus === "organized" && record.sourceHash === sourceHash) continue;
      await this.store.saveRecord?.({
        ...record,
        organizationStatus: "pending",
        sourceHash,
      });
      await this.queue.enqueue({ id, attempt: 0 });
    }
  }

  private async candidates(record: EntityRecord) {
    const content = typeof record.content === "string" ? record.content : JSON.stringify(record.content);
    const facts = (record.organized?.facts ?? []).map((fact) => `${fact.key} ${fact.value}`).join(" ");
    const text = content.trim().split(/\s+/).slice(0, 2).join(" ");
    const result = await this.store.search({ text, limit: 8 });
    return result.items
      .filter((item) => item.id !== record.id && !item.mergedInto)
      .slice(0, 8)
      .map((item) => ({
        id: item.id,
        type: item.type,
        summary: item.organized?.summary ?? String(typeof item.content === "string" ? item.content : JSON.stringify(item.content)).slice(0, 80),
      }));
  }

  async organizeOne(id: string): Promise<void> {
    const record = await this.store.getEntity(id);
    if (!record) return;
    const sourceHash = hashContent(record.content);
    if (record.organizationStatus === "organized" && record.sourceHash === sourceHash && record.organized) return;
    const day = new Date().toISOString().slice(0, 10);
    if (!(await this.store.consumeOrganizerBudget(day, this.config.organizerDailyLimit))) {
      throw new AppError("organizer_budget", "Daily organizer limit reached", 429, true);
    }

    const types = (await this.store.listTypes()).map((type) => ({
      name: type.name,
      description: type.description,
      aliases: type.aliases,
      count: type.count,
    }));
    const candidates = await this.candidates(record);
    const rawText = await this.provider.complete(
      ORGANIZER_SYSTEM_PROMPT,
      buildOrganizerPrompt({ record, types, candidates }),
      { timeoutMs: this.config.organizerTimeoutMs },
    );
    const validated = validateOrganizerOutput(extractJsonObject(rawText), {
      recordId: record.id,
      currentType: record.type,
      types,
      knownIds: new Set(candidates.map((item) => item.id).concat(record.id)),
      model: this.provider.name,
      sourceHash,
    });

    const stamp = recordTime(record);
    const facts = validated.organized.facts.map((fact) => ({
      ...fact,
      observedAt: stamp,
      sourceId: record.id,
    }));
    const organized = { ...validated.organized, facts, factHistory: record.organized?.factHistory ?? [] };
    const organizedRecord: EntityRecord = {
      ...record,
      organized,
      organizationStatus: "organized",
      sourceHash,
      searchText: organizedSearchText(
        typeof record.content === "string" ? record.content.toLowerCase() : JSON.stringify(record.content).toLowerCase(),
        organized,
      ),
    };
    await this.store.saveRecord?.(organizedRecord);

    if (validated.duplicateOf) {
      await this.mergeInto(record.id, validated.duplicateOf);
    }
  }

  private mergeFacts(records: EntityRecord[]): { facts: OrganizedFact[]; factHistory: FactHistoryEntry[] } {
    const grouped = new Map<string, OrganizedFact[]>();
    const history: FactHistoryEntry[] = [];
    for (const record of records) {
      for (const fact of record.organized?.facts ?? []) {
        const list = grouped.get(fact.key) ?? [];
        list.push(fact);
        grouped.set(fact.key, list);
      }
      history.push(...(record.organized?.factHistory ?? []));
    }
    const facts: OrganizedFact[] = [];
    for (const [key, values] of grouped) {
      const sorted = [...values].sort((a, b) => b.observedAt.localeCompare(a.observedAt) || b.sourceId.localeCompare(a.sourceId));
      const winner = sorted[0]!;
      facts.push(winner);
      for (const older of sorted.slice(1)) {
        if (older.value !== winner.value || older.sourceId !== winner.sourceId) {
          history.push({ key, value: older.value, observedAt: older.observedAt, sourceId: older.sourceId });
        }
      }
    }
    return { facts, factHistory: history };
  }

  async mergeInto(duplicateId: string, canonicalId: string): Promise<void> {
    if (duplicateId === canonicalId) return;
    const duplicate = await this.store.getEntity(duplicateId);
    const canonical = await this.store.getEntity(canonicalId);
    if (!duplicate || !canonical) return;
    const targetId = canonical.mergedInto || canonical.id;
    const target = (await this.store.getEntity(targetId)) ?? canonical;
    await this.store.saveRecord?.({
      ...duplicate,
      preMerge: duplicate.preMerge ?? {
        organized: duplicate.organized,
        organizationStatus: duplicate.organizationStatus,
        observedAt: duplicate.observedAt,
        mergedFrom: duplicate.mergedFrom,
        mergedInto: duplicate.mergedInto,
      },
      mergedInto: target.id,
      organizationStatus: "merged",
    });
    const mergedFrom = [...new Set([...(target.mergedFrom ?? []), duplicate.id, ...(duplicate.mergedFrom ?? [])])];
    const members = [target, duplicate];
    for (const memberId of mergedFrom) {
      const member = await this.store.getEntity(memberId);
      if (member) members.push(member);
    }
    const merged = this.mergeFacts(members);
    const newest = [target, duplicate].sort((a, b) => recordTime(b).localeCompare(recordTime(a)))[0]!;
    await this.store.saveRecord?.({
      ...target,
      preMerge: target.preMerge ?? {
        organized: target.organized,
        organizationStatus: target.organizationStatus,
        observedAt: target.observedAt,
        mergedFrom: target.mergedFrom,
        mergedInto: target.mergedInto,
      },
      mergedFrom,
      observedAt: newest.observedAt ?? target.observedAt,
      organized: target.organized
        ? {
            ...target.organized,
            summary: newest.organized?.summary ?? target.organized.summary,
            facts: merged.facts,
            factHistory: merged.factHistory,
          }
        : target.organized,
    });
  }

  async unmerge(id: string): Promise<EntityRecord> {
    const record = await this.store.getEntity(id);
    if (!record) throw new AppError("not_found", `Record "${id}" was not found`, 404);
    const canonicalId = record.mergedInto || (record.mergedFrom?.length ? record.id : null);
    if (!canonicalId) return record;
    const canonical = await this.store.getEntity(canonicalId);
    const members = canonical?.mergedFrom ?? [];
    for (const memberId of members) {
      const member = await this.store.getEntity(memberId);
      if (!member) continue;
      const restored = member.preMerge;
      await this.store.saveRecord?.({
        ...member,
        organized: restored?.organized ?? member.organized,
        organizationStatus: restored?.organizationStatus ?? (member.organized ? "organized" : "pending"),
        observedAt: restored?.observedAt ?? member.observedAt,
        mergedFrom: restored?.mergedFrom ?? [],
        mergedInto: null,
        preMerge: undefined,
      });
    }
    if (canonical) {
      const restored = canonical.preMerge;
      await this.store.saveRecord?.({
        ...canonical,
        organized: restored?.organized ?? canonical.organized,
        organizationStatus: restored?.organizationStatus ?? canonical.organizationStatus,
        observedAt: restored?.observedAt ?? canonical.observedAt,
        mergedFrom: [],
        mergedInto: restored?.mergedInto ?? null,
        preMerge: undefined,
      });
    }
    return (await this.store.getEntity(id))!;
  }

  async processQueue(): Promise<number> {
    const jobs = await this.queue.drain();
    let done = 0;
    const running: Promise<void>[] = [];
    const run = async (job: { id: string; attempt: number }) => {
      try {
        await this.organizeOne(job.id);
        done += 1;
      } catch (error) {
        const attempt = job.attempt + 1;
        if (attempt >= this.config.organizerMaxAttempts) {
          const record = await this.store.getEntity(job.id);
          if (record) await this.store.saveRecord?.({ ...record, organizationStatus: "failed" });
          await this.queue.deadLetter({ id: job.id, attempt }, error instanceof Error ? error.message : "failed");
        } else {
          await this.queue.enqueue({ id: job.id, attempt });
        }
      }
    };
    for (const job of jobs) {
      running.push(run(job));
      if (running.length >= this.config.organizerConcurrency) {
        await Promise.all(running.splice(0, running.length));
      }
    }
    await Promise.all(running);
    return done;
  }

  async answer(question: string, query: string, type?: string) {
    const search = await this.store.search({ text: query, type, limit: this.config.searchDefaultLimit });
    const records = [];
    for (const item of search.items) {
      if (item.mergedInto) continue;
      records.push({
        id: item.id,
        type: item.type,
        summary: item.organized?.summary ?? "",
        facts: item.organized?.facts ?? [],
        content: item.content,
      });
    }
    const recordIds = records.map((record) => record.id);
    const remaining = remainingSearchMs(this.config.opensearchDeadlineMs);
    const timeoutMs = Math.min(remaining, this.config.organizerTimeoutMs);
    if (timeoutMs < 1500) {
      return {
        status: "ok" as const,
        answer: null,
        answer_available: false,
        retryable: true,
        records: recordIds,
      };
    }
    try {
      const raw = await this.provider.complete(
        ORGANIZER_SYSTEM_PROMPT,
        buildAnswerPrompt(question, records),
        { timeoutMs },
      );
      let answer = raw;
      try {
        const parsed = extractJsonObject(raw) as { answer?: string };
        if (typeof parsed.answer === "string") answer = parsed.answer;
      } catch {
        answer = raw.slice(0, 2000);
      }
      return { status: "ok" as const, answer, answer_available: true, records: recordIds };
    } catch {
      return {
        status: "ok" as const,
        answer: null,
        answer_available: false,
        retryable: true,
        records: recordIds,
      };
    }
  }

  async status() {
    const queue = await this.queue.stats();
    const counts = (await this.store.countOrganizationStatuses?.()) ?? {
      pending: 0,
      failed: 0,
      organized: 0,
      merged: 0,
    };
    return { enabled: this.enabled(), ...counts, queue };
  }

  async rerun(id?: string): Promise<number> {
    if (id) {
      await this.enqueue([id]);
      return 1;
    }
    const ids: string[] = [];
    for (const type of await this.store.listTypes()) {
      const records = (await this.store.listTypeRecords?.(type.name)) ?? [];
      for (const record of records) {
        if (record.organizationStatus !== "organized" || record.sourceHash !== hashContent(record.content)) {
          ids.push(record.id);
        }
      }
    }
    await this.enqueue(ids);
    return ids.length;
  }
}
