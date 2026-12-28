import { randomUUID } from "node:crypto";
import type { Context, SQSEvent, SQSBatchResponse, SQSRecord } from "aws-lambda";
import { loadConfig, type AppConfig } from "./config.js";
import { log, setLogLevel } from "./log.js";
import { createOrganizer, type OrganizerEngine } from "./organizer/index.js";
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
}

export interface WorkerBatchOptions {
  remainingTimeMs?: () => number;
  minRemainingMs?: number;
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

const CHAIN_LEASE_MS = 16 * 60 * 1000;

async function noteLease(store: Store, key: string, chainId: string): Promise<void> {
  await store.organizerStore?.putCache(key, { chainId, expires: Date.now() + CHAIN_LEASE_MS });
}

async function clearLease(store: Store, key: string): Promise<void> {
  await store.organizerStore?.putCache(key, { chainId: "", expires: 0 });
}

async function leaseExpired(store: Store, key: string): Promise<boolean> {
  const lease = (await store.organizerStore?.getCache(key)) as { expires?: number } | null;
  return !lease?.expires || lease.expires < Date.now();
}

async function acquireSliceLock(store: Store, key: string, owner: string): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await store.organizerStore?.tryLock(key, owner, CHAIN_LEASE_MS)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

export async function runBackfillSlice(
  organizer: OrganizerEngine,
  store: Store,
  options: {
    concurrency?: number;
    fresh?: boolean;
    chainId?: string;
    remainingTimeMs?: () => number;
    minRemainingMs?: number;
  },
): Promise<{ done: number; complete: boolean; continued: boolean }> {
  const chainId = options.chainId ?? randomUUID();
  const locked = await store.organizerStore?.tryLock("BACKFILL_CHAIN", chainId, CHAIN_LEASE_MS);
  if (!locked) return { done: 0, complete: false, continued: false };
  await noteLease(store, "backfill:lease", chainId);
  const sliceOwner = randomUUID();
  const sliceLocked = await acquireSliceLock(store, "BACKFILL_SLICE", sliceOwner);
  if (!sliceLocked) {
    await organizer.enqueueBackfill({ concurrency: options.concurrency, chainId });
    return { done: 0, complete: false, continued: true };
  }
  try {
    const before = options.fresh ? 0 : (await organizer.backfillStatus()).done;
    await organizer.backfillIndex({
      resume: !options.fresh,
      fresh: options.fresh,
      concurrency: options.concurrency,
      remainingTimeMs: options.remainingTimeMs,
      minRemainingMs: options.minRemainingMs,
    });
    const after = await organizer.backfillStatus();
    const progressed = after.done > before;
    if (!after.complete && progressed) {
      await organizer.enqueueBackfill({ concurrency: options.concurrency, chainId });
      await noteLease(store, "backfill:lease", chainId);
      return { ...after, continued: true };
    }
    await store.organizerStore?.unlock("BACKFILL_CHAIN", chainId);
    await clearLease(store, "backfill:lease");
    return { ...after, continued: false };
  } catch (error) {
    await store.organizerStore?.unlock("BACKFILL_CHAIN", chainId);
    await clearLease(store, "backfill:lease");
    throw error;
  } finally {
    await store.organizerStore?.unlock("BACKFILL_SLICE", sliceOwner);
  }
}

export async function runReprocessSlice(
  organizer: OrganizerEngine,
  store: Store,
  runId: string,
  options: { chainId?: string; remainingTimeMs?: () => number; minRemainingMs?: number } = {},
): Promise<void> {
  const chainId = options.chainId ?? randomUUID();
  const chainKey = `REPROCESS_CHAIN#${runId}`;
  const locked = await store.organizerStore?.tryLock(chainKey, chainId, CHAIN_LEASE_MS);
  if (!locked) return;
  await noteLease(store, `reprocess:lease:${runId}`, chainId);
  const sliceOwner = randomUUID();
  const sliceLocked = await acquireSliceLock(store, `REPROCESS_SLICE#${runId}`, sliceOwner);
  if (!sliceLocked) {
    await organizer.enqueueReprocess(runId, [], undefined, chainId);
    return;
  }
  try {
    const current = await store.organizerStore?.getRun(runId);
    if (!current || current.state === "paused" || current.state === "cancelled" || current.state === "preview" || current.state === "done") {
      await store.organizerStore?.unlock(chainKey, chainId);
      await clearLease(store, `reprocess:lease:${runId}`);
      return;
    }
    const { executeRun } = await import("./organizer/reprocess.js");
    const before = current.progress.done ?? 0;
    const run = await executeRun(organizer, store, runId, {
      remainingTimeMs: options.remainingTimeMs,
      minRemainingMs: options.minRemainingMs,
    });
    const finished = run.state === "preview" || run.state === "done" || run.state === "paused" || run.state === "cancelled";
    if (!finished && (run.progress.done ?? 0) > before) {
      await organizer.enqueueReprocess(runId, run.snapshotIds ?? [], undefined, chainId);
      await noteLease(store, `reprocess:lease:${runId}`, chainId);
      return;
    }
    await store.organizerStore?.unlock(chainKey, chainId);
    await clearLease(store, `reprocess:lease:${runId}`);
  } catch (error) {
    await store.organizerStore?.unlock(chainKey, chainId);
    await clearLease(store, `reprocess:lease:${runId}`);
    throw error;
  } finally {
    await store.organizerStore?.unlock(`REPROCESS_SLICE#${runId}`, sliceOwner);
  }
}

export async function restartStalledChains(organizer: OrganizerEngine, store: Store): Promise<number> {
  let restarted = 0;
  const backfill = await organizer.backfillStatus();
  const backfillProgress = (await store.organizerStore?.getCache("backfill:progress")) as { complete?: boolean; done?: number } | null;
  if (backfillProgress && !backfill.complete && (await leaseExpired(store, "backfill:lease"))) {
    const lease = (await store.organizerStore?.getCache("backfill:lease")) as { chainId?: string } | null;
    await organizer.enqueueBackfill({ chainId: lease?.chainId || undefined });
    restarted += 1;
  }
  for (const run of (await store.organizerStore?.listRuns()) ?? []) {
    if (run.state !== "dry-run" && run.state !== "applying") continue;
    if (!(await leaseExpired(store, `reprocess:lease:${run.id}`))) continue;
    const lease = (await store.organizerStore?.getCache(`reprocess:lease:${run.id}`)) as { chainId?: string } | null;
    await organizer.enqueueReprocess(run.id, run.snapshotIds ?? [], undefined, lease?.chainId || undefined);
    restarted += 1;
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
          remainingTimeMs,
          minRemainingMs,
        });
        return { backfill: result.done, complete: result.complete };
      }
      if ((kind === "organizer-reprocess" || kind === "reprocess") && direct.runId) {
        if (!organizer) throw new Error("Organizer is off");
        await runReprocessSlice(organizer, store, direct.runId, {
          chainId: direct.chainId,
          remainingTimeMs,
          minRemainingMs,
        });
        return { reprocess: direct.runId };
      }
      if (organizer) await restartStalledChains(organizer, store);
      const drained = organizer ? await organizer.drainBacklog(config.organizerBacklogDrain, { remainingTimeMs, minRemainingMs }) : 0;
      return { drained };
    }
    if (organizer && event.Records.length === 0) {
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
