import { randomUUID } from "node:crypto";
import type { Context, SQSEvent, SQSBatchResponse, SQSRecord } from "aws-lambda";
import { loadConfig, type AppConfig } from "./config.js";
import { log, setLogLevel } from "./log.js";
import { createOrganizer, type OrganizerEngine } from "./organizer/index.js";
import { TypeReviewService } from "./type-review.js";
import { allowWorkerSelfInvoke } from "./organizer/invoke.js";
import { loadShippedSkills } from "./organizer/skills.js";

export { loadShippedSkills };
import { MemoryStore } from "./store/memory.js";
import { createStore } from "./store/index.js";
import { runWithSearchDeadline } from "./store/opensearch-deadline.js";
import type { Store } from "./store/types.js";

interface WorkerJob {
  id?: string;
  attempt?: number;
  kind?: string;
  storageId?: string;
  runId?: string;
  concurrency?: number;
  fresh?: boolean;
  chainId?: string;
}

interface DirectWorkerEvent {
  kind?: string;
  runId?: string;
  chainId?: string;
  concurrency?: number;
  fresh?: boolean;
  sequence?: number;
}

export interface WorkerBatchOptions {
  remainingTimeMs?: () => number;
  minRemainingMs?: number;
}

let lastSqsTypeReviewAt = 0;

async function runTypeReview(
  store: Store,
  config: AppConfig,
  options: { remainingTimeMs?: () => number; minRemainingMs?: number } = {},
): Promise<number> {
  try {
    return await new TypeReviewService(store, config).finalizeDue(options);
  } catch (error) {
    log.error("type_review_failed", { error: error instanceof Error ? error.message : "failed" });
    return 0;
  }
}

export async function processWorkerBatch(
  event: SQSEvent,
  store: Store,
  organizer: OrganizerEngine | null,
  config: AppConfig,
  options: WorkerBatchOptions = {},
): Promise<SQSBatchResponse> {
  const failures: SQSBatchResponse["batchItemFailures"] = [];
  const minRemainingMs = options.minRemainingMs ?? Math.max(20000, config.organizerTimeoutMs);

  for (let index = 0; index < event.Records.length; index += 1) {
    const record = event.Records[index]!;
    const remaining = options.remainingTimeMs?.();
    if (remaining !== undefined && remaining < minRemainingMs) {
      for (const leftover of event.Records.slice(index)) {
        failures.push({ itemIdentifier: leftover.messageId });
      }
      log.error("organizer_batch_time_low", { remaining_ms: remaining, skipped: event.Records.length - index });
      break;
    }

    const receiveCount = Number(record.attributes?.ApproximateReceiveCount ?? "1");
    let jobId: string | undefined;
    try {
      jobId = (JSON.parse(record.body) as WorkerJob).id;
    } catch {
      jobId = undefined;
    }
    try {
      await runWithSearchDeadline(config.opensearchWorkerDeadlineMs, () =>
        processWorkerRecord(record, store, organizer, config, options),
      );
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      const message = error instanceof Error ? error.message : "failed";
      log.error("organizer_job_failed", { id: jobId, error: name, message, attempt: receiveCount });
      if (receiveCount >= config.organizerMaxAttempts) {
        try {
          const job = JSON.parse(record.body) as WorkerJob;
          if (job.id && job.kind !== "index" && job.kind !== "drain" && job.kind !== "backfill") {
            const entity = await store.getEntity(job.id);
            if (entity) await store.saveRecord?.({ ...entity, organizationStatus: "failed" });
          }
        } catch (markError) {
          log.error("organizer_mark_failed", {
            error: markError instanceof Error ? markError.name : "Error",
            message: markError instanceof Error ? markError.message : "failed",
          });
        }
      }
      failures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures: failures };
}

async function processWorkerRecord(
  record: SQSRecord,
  store: Store,
  organizer: OrganizerEngine | null,
  config: AppConfig,
  options: WorkerBatchOptions = {},
): Promise<void> {
  const job = JSON.parse(record.body) as WorkerJob;
  if (!job.id) throw new Error("Job is missing an id");
  if (job.kind === "index") {
    if (store.syncIndex) {
      await store.syncIndex(job.id, job.storageId);
      return;
    }
    const entity = await store.getEntity(job.id);
    if (entity) await store.saveRecord?.(entity);
    return;
  }
  if (!organizer) throw new Error("Organizer is off");
  if (job.kind === "drain") {
    await organizer.drainBacklog(config.organizerBacklogDrain, {
      remainingTimeMs: options.remainingTimeMs,
      minRemainingMs: options.minRemainingMs ?? Math.max(20000, config.organizerTimeoutMs),
    });
    return;
  }
  if (job.kind === "backfill") {
    await runBackfillSlice(organizer, store, {
      concurrency: job.concurrency,
      fresh: job.fresh,
      chainId: job.chainId,
      remainingTimeMs: options.remainingTimeMs,
      minRemainingMs: options.minRemainingMs ?? Math.max(20000, config.organizerTimeoutMs),
    });
    return;
  }
  if (job.kind === "reprocess" && job.runId) {
    const { processReprocessJob } = await import("./organizer/reprocess.js");
    await processReprocessJob(organizer, store, job.runId, job.id);
    return;
  }
  const result = await organizer.organizeOne(job.id);
  if (result === "backlogged") return;
}

export async function handlerDrain(store: Store, organizer: OrganizerEngine | null): Promise<void> {
  if (organizer) await organizer.drainBacklog();
  void store;
}

function sliceLeaseMs(remainingTimeMs?: () => number): number {
  const remaining = remainingTimeMs?.() ?? 15 * 60 * 1000;
  return Math.max(1000, remaining + 5000);
}

function chainStalled(chain: { sliceExpires?: number; graceUntil?: number }): boolean {
  const now = Date.now();
  if (chain.graceUntil && chain.graceUntil > now) return false;
  if (chain.sliceExpires && chain.sliceExpires > now) return false;
  return true;
}

export async function runBackfillSlice(
  organizer: OrganizerEngine,
  store: Store,
  options: {
    concurrency?: number;
    fresh?: boolean;
    chainId?: string;
    sequence?: number;
    remainingTimeMs?: () => number;
    minRemainingMs?: number;
  },
): Promise<{ done: number; complete: boolean; continued: boolean }> {
  const chain = await store.organizerStore?.getActiveChain("backfill");
  if (!chain || (options.chainId && chain.chainId !== options.chainId)) {
    return { done: 0, complete: false, continued: false };
  }
  const sequence = options.sequence ?? chain.sequence;
  const owner = randomUUID();
  const claimed = await store.organizerStore?.claimActiveChain("backfill", chain.chainId, sequence, owner, sliceLeaseMs(options.remainingTimeMs));
  if (!claimed) return { done: 0, complete: false, continued: false };
  try {
    const fresh = Boolean((options.fresh || chain.fresh) && sequence === 0);
    const before = fresh ? 0 : (await organizer.backfillStatus()).done;
    await organizer.backfillIndex({
      resume: !fresh,
      fresh,
      concurrency: options.concurrency ?? chain.concurrency,
      remainingTimeMs: options.remainingTimeMs,
      minRemainingMs: options.minRemainingMs,
    });
    const after = await organizer.backfillStatus();
    const progressed = after.done > before;
    if (!after.complete && progressed) {
      const handed = await store.organizerStore?.handoffActiveChain("backfill", chain.chainId, sequence, owner);
      if (handed) {
        await organizer.enqueueBackfill({
          concurrency: options.concurrency ?? chain.concurrency,
          chainId: chain.chainId,
          sequence: sequence + 1,
        });
      }
      return { ...after, continued: Boolean(handed) };
    }
    await store.organizerStore?.removeActiveChain("backfill");
    return { ...after, continued: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : "failed";
    await store.organizerStore?.releaseActiveChain("backfill", chain.chainId, sequence, owner, message);
    log.error("organizer_chain_failed", { kind: "backfill", sequence, error: message });
    return { done: 0, complete: false, continued: false };
  }
}

export async function runReprocessSlice(
  organizer: OrganizerEngine,
  store: Store,
  runId: string,
  options: { chainId?: string; sequence?: number; remainingTimeMs?: () => number; minRemainingMs?: number } = {},
): Promise<void> {
  const chainKey = `reprocess#${runId}`;
  const chain = await store.organizerStore?.getActiveChain(chainKey);
  if (!chain || (options.chainId && chain.chainId !== options.chainId)) return;
  const sequence = options.sequence ?? chain.sequence;
  const owner = randomUUID();
  const claimed = await store.organizerStore?.claimActiveChain(chainKey, chain.chainId, sequence, owner, sliceLeaseMs(options.remainingTimeMs));
  if (!claimed) return;
  try {
    const current = await store.organizerStore?.getRun(runId);
    if (!current || current.state === "paused" || current.state === "cancelled" || current.state === "preview" || current.state === "done" || current.state === "failed") {
      await store.organizerStore?.removeActiveChain(chainKey);
      return;
    }
    const { executeRun } = await import("./organizer/reprocess.js");
    const before = current.progress.done ?? 0;
    const run = await executeRun(organizer, store, runId, {
      remainingTimeMs: options.remainingTimeMs,
      minRemainingMs: options.minRemainingMs,
    });
    const finished = run.state === "preview" || run.state === "done" || run.state === "paused" || run.state === "cancelled" || run.state === "failed";
    if (!finished && (run.progress.done ?? 0) > before) {
      const handed = await store.organizerStore?.handoffActiveChain(chainKey, chain.chainId, sequence, owner);
      if (handed) await organizer.enqueueReprocess(runId, run.snapshotIds ?? [], undefined, chain.chainId, sequence + 1);
      return;
    }
    await store.organizerStore?.removeActiveChain(chainKey);
  } catch (error) {
    const message = error instanceof Error ? error.message : "failed";
    await store.organizerStore?.releaseActiveChain(chainKey, chain.chainId, sequence, owner, message);
    log.error("organizer_chain_failed", { kind: "reprocess", runId, sequence, error: message });
  }
}

export async function restartStalledChains(organizer: OrganizerEngine, store: Store): Promise<number> {
  let restarted = 0;
  for (const chain of (await store.organizerStore?.listActiveChains()) ?? []) {
    if (!chainStalled(chain)) continue;
    const restarts = (chain.drainRestarts ?? 0) + 1;
    if (restarts > 3) {
      const error = chain.lastError ?? "chain stalled";
      await store.organizerStore?.removeActiveChain(chain.id);
      if (chain.kind === "backfill") {
        const progress = ((await store.organizerStore?.getCache("backfill:progress")) as Record<string, unknown> | null) ?? {};
        await store.organizerStore?.putCache("backfill:progress", { ...progress, complete: false, failed: true, error });
      } else if (chain.runId) {
        const run = await store.organizerStore?.getRun(chain.runId);
        if (run) {
          await store.organizerStore?.putRun({ ...run, state: "failed", error, updatedAt: new Date().toISOString() });
        }
      }
      log.error("organizer_chain_abandoned", { kind: chain.kind, runId: chain.runId, sequence: chain.sequence, restarts: chain.drainRestarts ?? 0, error });
      continue;
    }
    await store.organizerStore?.putActiveChain({ ...chain, drainRestarts: restarts, sliceOwner: undefined, sliceExpires: undefined });
    if (chain.kind === "backfill") {
      await organizer.enqueueBackfill({ chainId: chain.chainId, concurrency: chain.concurrency, sequence: chain.sequence });
      restarted += 1;
      continue;
    }
    if (chain.kind === "reprocess" && chain.runId) {
      const run = await store.organizerStore?.getRun(chain.runId);
      if (!run || run.state === "paused" || run.state === "cancelled" || run.state === "preview" || run.state === "done" || run.state === "failed") {
        await store.organizerStore?.removeActiveChain(chain.id);
        continue;
      }
      await organizer.enqueueReprocess(chain.runId, run.snapshotIds ?? [], undefined, chain.chainId, chain.sequence);
      restarted += 1;
    }
  }
  return restarted;
}

export async function handler(event: SQSEvent | DirectWorkerEvent, context?: Context): Promise<SQSBatchResponse | { drained: number } | { backfill: number; complete: boolean } | { reprocess: string }> {
  const config = loadConfig({ store: "dynamodb" });
  setLogLevel(config.logLevel);
  allowWorkerSelfInvoke();
  const store = await createStore(config);
  const organizer = createOrganizer(store, config);
  try {
    const remainingTimeMs = context ? () => context.getRemainingTimeInMillis() : undefined;
    const minRemainingMs = Math.max(20000, config.organizerTimeoutMs);
    if (!("Records" in event) || !Array.isArray(event.Records)) {
      const direct = event as DirectWorkerEvent;
      const kind = direct.kind ?? "organizer-drain";
      if (kind === "organizer-backfill" || kind === "backfill") {
        if (!organizer) throw new Error("Organizer is off");
        const result = await runBackfillSlice(organizer, store, {
          concurrency: direct.concurrency,
          fresh: direct.fresh,
          chainId: direct.chainId,
          sequence: direct.sequence,
          remainingTimeMs,
          minRemainingMs,
        });
        return { backfill: result.done, complete: result.complete };
      }
      if ((kind === "organizer-reprocess" || kind === "reprocess") && direct.runId) {
        if (!organizer) throw new Error("Organizer is off");
        await runReprocessSlice(organizer, store, direct.runId, {
          chainId: direct.chainId,
          sequence: direct.sequence,
          remainingTimeMs,
          minRemainingMs,
        });
        return { reprocess: direct.runId };
      }
      if (kind === "type-review") {
        const reviewed = await runTypeReview(store, config, { remainingTimeMs, minRemainingMs });
        return { drained: reviewed };
      }
      await runTypeReview(store, config, { remainingTimeMs, minRemainingMs });
      if (organizer) await restartStalledChains(organizer, store);
      const drained = organizer ? await organizer.drainBacklog(config.organizerBacklogDrain, { remainingTimeMs, minRemainingMs }) : 0;
      return { drained };
    }
    if (organizer && event.Records.length === 0) {
      await runTypeReview(store, config, { remainingTimeMs, minRemainingMs });
      const drained = await organizer.drainBacklog(config.organizerBacklogDrain, { remainingTimeMs, minRemainingMs });
      return { batchItemFailures: [], drained } as SQSBatchResponse;
    }
    const result = await processWorkerBatch(event, store, organizer, config, {
      remainingTimeMs,
      minRemainingMs,
    });
    if (organizer) {
      const backlog = (await store.organizerStore?.hasBacklog()) ?? false;
      if (backlog) {
        const budgetLeft = await organizer.hasDailyBudget();
        await organizer.scheduleDrainWake(budgetLeft ? 0 : 900);
      }
    }
    const now = Date.now();
    if (now - lastSqsTypeReviewAt >= 60000) {
      lastSqsTypeReviewAt = now;
      await runTypeReview(store, config, { remainingTimeMs, minRemainingMs });
    }
    return result;
  } finally {
    await store.close();
  }
}

export async function smokeOrganize(): Promise<{ skills: string[]; status: string | undefined; organized: boolean }> {
  const skills = loadShippedSkills().map((skill) => skill.id);
  const store = new MemoryStore();
  await store.createType({ name: "people", description: "A person" });
  const config = loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 20, logLevel: "error" });
  const organizer = createOrganizer(store, config);
  if (!organizer) throw new Error("Organizer is off");
  const now = new Date().toISOString();
  await store.storeBatch({
    typeName: "people",
    records: [
      {
        id: "smoke-1",
        type: "people",
        content: { name: "Smoke Person", mobile: "082 555 0199" },
        contentKind: "json",
        searchText: "smoke person",
        createdAt: now,
        updatedAt: now,
        fedAt: now,
        createdBy: "smoke",
        updatedBy: "smoke",
      },
    ],
  });
  await organizer.organizeOne("smoke-1");
  const record = await store.getEntity("smoke-1");
  await store.close();
  return {
    skills,
    status: record?.organizationStatus,
    organized: Boolean(record?.organized?.skillId),
  };
}
