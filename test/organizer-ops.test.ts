import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SQSEvent } from "aws-lambda";
import { loadConfig } from "../src/config.ts";
import { createOrganizer } from "../src/organizer/index.ts";
import { workerFunctionName } from "../src/organizer/invoke.ts";
import { applyRun, executeRun, planSelection, startReprocess } from "../src/organizer/reprocess.ts";
import { MemoryStore } from "../src/store/memory.ts";
import { processWorkerBatch, restartStalledChains, runReprocessSlice } from "../src/worker.ts";
import type { EntityRecord } from "../src/types.ts";

function nowRecord(id: string, content: unknown, extra: Partial<EntityRecord> = {}): EntityRecord {
  const now = extra.createdAt ?? new Date().toISOString();
  return {
    id,
    type: extra.type ?? "people",
    content,
    contentKind: typeof content === "string" ? "text" : "json",
    searchText: typeof content === "string" ? content : JSON.stringify(content),
    createdAt: now,
    updatedAt: extra.updatedAt ?? now,
    fedAt: extra.fedAt ?? now,
    observedAt: extra.observedAt ?? null,
    createdBy: "tester",
    updatedBy: "tester",
    organizationStatus: extra.organizationStatus,
    ...extra,
  };
}

function event(body: unknown, receiveCount = "1"): SQSEvent {
  return {
    Records: [
      {
        messageId: "msg-1",
        receiptHandle: "r",
        body: JSON.stringify(body),
        attributes: {
          ApproximateReceiveCount: receiveCount,
          SentTimestamp: "0",
          SenderId: "s",
          ApproximateFirstReceiveTimestamp: "0",
        },
        messageAttributes: {},
        md5OfBody: "",
        eventSource: "aws:sqs",
        eventSourceARN: "arn",
        awsRegion: "us-east-1",
      },
    ],
  };
}

describe("organizer operations", () => {
  it("loads reprocess --ids directly and still expands membership", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
    await store.storeBatch({
      typeName: "people",
      records: [
        nowRecord("keep-1", { name: "Ada Lovelace", mobile: "082 555 0111" }),
        nowRecord("keep-2", { name: "Ada Lovelace", mobile: "082 555 0111" }),
        nowRecord("other-1", { name: "Someone Else", mobile: "082 555 0999" }),
      ],
    });
    await organizer.organizeOne("keep-1");
    await organizer.organizeOne("keep-2");
    let listed = 0;
    const originalPage = store.listTypeRecordPage!.bind(store);
    store.listTypeRecordPage = async (...args) => {
      listed += 1;
      return originalPage(...args);
    };
    const planned = await planSelection(store, { ids: ["keep-1"] });
    assert.equal(listed, 0);
    assert.ok(planned.includes("keep-1"));
    assert.ok(planned.includes("keep-2"));
    assert.equal(planned.includes("other-1"), false);
    const run = await startReprocess(organizer, store, { ids: ["keep-1"] }, { dryRun: true });
    assert.equal(run.state, "preview");
    assert.ok((run.snapshotIds ?? []).includes("keep-2"));
    await store.close();
  });

  it("continues draining after a lost lock and stops only when the budget is gone", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
    await store.storeBatch({
      typeName: "people",
      records: [
        nowRecord("lock-1", { name: "Locked Person", mobile: "082 555 0101" }, { organizationStatus: "pending" }),
        nowRecord("free-1", { name: "Free Person", mobile: "082 555 0102" }, { organizationStatus: "pending" }),
      ],
    });
    await store.organizerStore?.enqueueBacklog({ id: "lock-1", enqueuedAt: "2026-01-01T00:00:00.000Z", reason: "live" });
    await store.organizerStore?.enqueueBacklog({ id: "free-1", enqueuedAt: "2026-01-01T00:00:01.000Z", reason: "live" });
    assert.equal(await store.organizerStore?.tryLock("REC#lock-1", "other-worker", 120000), true);
    const drained = await organizer.drainBacklog(20);
    assert.equal(drained, 1);
    assert.equal((await store.getEntity("free-1"))?.organizationStatus, "organized");
    assert.equal((await store.getEntity("lock-1"))?.organizationStatus, "pending");
    assert.ok(await store.organizerStore?.getBacklog("lock-1"));
    await store.close();
  });

  it("recovers only failed records that are not already queued", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
    await store.storeBatch({
      typeName: "people",
      records: [
        nowRecord("fail-1", { name: "Failed Person", mobile: "082 555 0201" }, { organizationStatus: "failed" }),
        nowRecord("fail-2", { name: "Queued Failure", mobile: "082 555 0202" }, { organizationStatus: "failed" }),
        nowRecord("pend-1", { name: "Pending Person", mobile: "082 555 0203" }, { organizationStatus: "pending" }),
      ],
    });
    await store.organizerStore?.enqueueBacklog({ id: "fail-2", enqueuedAt: new Date().toISOString(), reason: "budget" });
    let listed = 0;
    const originalPage = store.listTypeRecordPage!.bind(store);
    store.listTypeRecordPage = async (...args) => {
      listed += 1;
      return originalPage(...args);
    };
    const recovered = await organizer.recoverFailed();
    assert.equal(listed, 0);
    assert.equal(recovered, 1);
    assert.equal((await store.getEntity("fail-1"))?.organizationStatus, "pending");
    assert.equal((await store.getEntity("fail-2"))?.organizationStatus, "failed");
    assert.equal((await store.getEntity("pend-1"))?.organizationStatus, "pending");
    assert.ok(await store.organizerStore?.getBacklog("fail-1"));
    assert.equal((await store.organizerStore?.getBacklog("fail-2"))?.reason, "budget");
    assert.equal(await store.organizerStore?.getBacklog("pend-1"), null);
    assert.equal((await store.getEntity("fail-1"))?.organized ?? null, null);
    await store.close();
  });

  it("keeps recovering when search is warming up", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
    await store.storeBatch({
      typeName: "people",
      records: [nowRecord("warm-1", { name: "Warm Person", mobile: "082 555 0301" }, { organizationStatus: "failed" })],
    });
    const original = store.saveRecord!.bind(store);
    let attempts = 0;
    store.saveRecord = async (record) => {
      attempts += 1;
      await original(record);
      throw Object.assign(new Error("Search is warming up or temporarily unavailable. Retry in 10 to 30 seconds."), {
        code: "search_unavailable",
      });
    };
    const recovered = await organizer.recoverFailed();
    assert.equal(recovered, 1);
    assert.ok(attempts >= 1);
    assert.ok(await store.organizerStore?.getBacklog("warm-1"));
    await store.close();
  });

  it("honors backfill concurrency and resumes a time-bounded worker job", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
    await store.storeBatch({
      typeName: "people",
      records: [
        nowRecord("bf-1", { name: "Backfill One", mobile: "082 555 0401" }),
        nowRecord("bf-2", { name: "Backfill Two", mobile: "082 555 0402" }),
      ],
    });
    const seen: number[] = [];
    const original = organizer.ensureIndexed.bind(organizer);
    let inFlight = 0;
    let maxInFlight = 0;
    organizer.ensureIndexed = async (record) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      seen.push(inFlight);
      await original(record);
      inFlight -= 1;
    };
    await organizer.backfillIndex({ concurrency: 1, fresh: true });
    assert.equal(maxInFlight, 1);

    await store.organizerStore?.putCache("backfill:progress", null);
    const first = await organizer.backfillIndex({
      fresh: true,
      concurrency: 2,
      remainingTimeMs: () => 0,
      minRemainingMs: 20000,
    });
    assert.equal(first, 0);
    assert.equal((await organizer.backfillStatus()).complete, false);

    const config = loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50, organizerTimeoutMs: 60000 });
    const queued: unknown[] = [];
    let statusCalls = 0;
    const workerOrganizer = {
      backfillIndex: async () => 1,
      backfillStatus: async () => {
        statusCalls += 1;
        return statusCalls === 1 ? { done: 0, complete: false } : { done: 1, complete: false };
      },
      enqueueBackfill: async (options?: { concurrency?: number }) => {
        queued.push(options ?? {});
      },
    };
    const chainStore = new MemoryStore();
    await chainStore.organizerStore?.putActiveChain({
      id: "backfill",
      chainId: "chain-backfill",
      sequence: 0,
      kind: "backfill",
    });
    const lockStore = chainStore;
    const result = await processWorkerBatch(
      event({ id: "backfill", kind: "backfill", concurrency: 2 }),
      lockStore as never,
      workerOrganizer as never,
      config,
      { remainingTimeMs: () => 45000, minRemainingMs: 20000 },
    );
    assert.equal(result.batchItemFailures.length, 0);
    assert.equal(queued.length, 1);

    const stalled: unknown[] = [];
    const stalledOrganizer = {
      backfillIndex: async () => 1,
      backfillStatus: async () => ({ done: 1, complete: false }),
      enqueueBackfill: async (options?: { concurrency?: number }) => {
        stalled.push(options ?? {});
      },
    };
    await processWorkerBatch(
      event({ id: "backfill", kind: "backfill", concurrency: 2 }),
      lockStore as never,
      stalledOrganizer as never,
      config,
      { remainingTimeMs: () => 45000, minRemainingMs: 20000 },
    );
    assert.equal(stalled.length, 0);
    await chainStore.close();
    await store.close();
  });

  it("runs preview and apply reprocess across several worker slices", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
    await store.storeBatch({
      typeName: "people",
      records: [
        nowRecord("slice-1", { name: "Slice One", mobile: "082 555 0501" }),
        nowRecord("slice-2", { name: "Slice Two", mobile: "082 555 0502" }),
        nowRecord("slice-3", { name: "Slice Three", mobile: "082 555 0503" }),
      ],
    });
    const enqueueReprocess = organizer.enqueueReprocess.bind(organizer);
    const preview = await startReprocess(organizer, store, { ids: ["slice-1", "slice-2", "slice-3"] }, { dryRun: true, background: true });
    assert.equal(preview.state, "dry-run");
    const previewChains: Array<{ chainId: string; sequence: number }> = [];
    organizer.enqueueReprocess = async (_runId, _ids, _worker, chainId, sequence) => {
      previewChains.push({ chainId: chainId ?? "", sequence: sequence ?? 0 });
    };
    let previewBudget = 0;
    await runReprocessSlice(organizer, store, preview.id, {
      remainingTimeMs: () => {
        previewBudget += 1;
        return previewBudget <= 2 ? 60000 : 0;
      },
      minRemainingMs: 20000,
    });
    const midPreview = await store.organizerStore?.getRun(preview.id);
    assert.equal(midPreview?.state, "dry-run");
    assert.equal(midPreview?.progress.done, 1);
    assert.equal(previewChains.length, 1);
    await runReprocessSlice(organizer, store, preview.id, { chainId: previewChains[0]?.chainId, sequence: previewChains[0]?.sequence });
    const donePreview = await store.organizerStore?.getRun(preview.id);
    assert.equal(donePreview?.state, "preview");
    assert.equal(donePreview?.progress.done, 3);

    organizer.enqueueReprocess = enqueueReprocess;
    const applied = await applyRun(organizer, store, preview.id, { background: true });
    assert.equal(applied.state, "applying");
    const applyChains: Array<{ chainId: string; sequence: number }> = [];
    organizer.enqueueReprocess = async (_runId, _ids, _worker, chainId, sequence) => {
      applyChains.push({ chainId: chainId ?? "", sequence: sequence ?? 0 });
    };
    assert.ok(await store.organizerStore?.getActiveChain(`reprocess#${preview.id}`));
    let applyBudget = 0;
    await runReprocessSlice(organizer, store, preview.id, {
      remainingTimeMs: () => {
        applyBudget += 1;
        return applyBudget <= 2 ? 60000 : 0;
      },
      minRemainingMs: 20000,
    });
    const midApply = await store.organizerStore?.getRun(preview.id);
    assert.equal(midApply?.state, "applying");
    assert.equal(midApply?.progress.done, 1);
    await runReprocessSlice(organizer, store, preview.id, { chainId: applyChains[0]?.chainId, sequence: applyChains[0]?.sequence });
    assert.equal((await store.organizerStore?.getRun(preview.id))?.state, "done");
    await store.close();
  });

  it("does not drop a reprocess continuation that starts before the previous slice returns", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
    await store.storeBatch({
      typeName: "people",
      records: [
        nowRecord("race-1", { name: "Race One", mobile: "082 555 0601" }),
        nowRecord("race-2", { name: "Race Two", mobile: "082 555 0602" }),
      ],
    });
    const run = await startReprocess(organizer, store, { ids: ["race-1", "race-2"] }, { dryRun: true, background: true });
    let nested: Promise<void> | undefined;
    organizer.enqueueReprocess = async (runId, _ids, _worker, chainId, sequence) => {
      nested = runReprocessSlice(organizer, store, runId, { chainId, sequence });
    };
    let budget = 0;
    await runReprocessSlice(organizer, store, run.id, {
      remainingTimeMs: () => {
        budget += 1;
        return budget <= 2 ? 60000 : 0;
      },
      minRemainingMs: 20000,
    });
    await nested;
    const finished = await store.organizerStore?.getRun(run.id);
    assert.equal(finished?.state, "preview");
    assert.equal(finished?.progress.done, 2);
    await store.close();
  });

  it("lets drain restart a stalled reprocess or backfill chain", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
    await store.organizerStore?.putRun({
      id: "stalled-run",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      state: "dry-run",
      selection: {},
      cursor: "1",
      progress: { total: 3, done: 1, modelCalls: 1 },
      snapshotIds: ["a", "b", "c"],
    });
    await store.organizerStore?.putActiveChain({
      id: "reprocess#stalled-run",
      chainId: "chain-1",
      sequence: 1,
      kind: "reprocess",
      runId: "stalled-run",
      sliceExpires: Date.now() - 1000,
    });
    await store.organizerStore?.putActiveChain({
      id: "backfill",
      chainId: "backfill-1",
      sequence: 2,
      kind: "backfill",
      sliceExpires: Date.now() - 1000,
    });
    const reprocess: string[] = [];
    const backfill: string[] = [];
    organizer.enqueueReprocess = async (runId, _ids, _worker, chainId) => {
      reprocess.push(`${runId}:${chainId ?? ""}`);
    };
    organizer.enqueueBackfill = async (options) => {
      backfill.push(options?.chainId ?? "");
    };
    assert.equal(await restartStalledChains(organizer, store), 2);
    assert.deepEqual(reprocess, ["stalled-run:chain-1"]);
    assert.deepEqual(backfill, ["backfill-1"]);
    await store.organizerStore?.putActiveChain({
      id: "reprocess#stalled-run",
      chainId: "chain-1",
      sequence: 1,
      kind: "reprocess",
      runId: "stalled-run",
      sliceOwner: "live",
      sliceExpires: Date.now() + 60000,
    });
    await store.organizerStore?.putActiveChain({
      id: "backfill",
      chainId: "backfill-1",
      sequence: 2,
      kind: "backfill",
      sliceOwner: "live",
      sliceExpires: Date.now() + 60000,
    });
    assert.equal(await restartStalledChains(organizer, store), 0);
    await store.close();
  });

  it("does not treat the current Lambda name as the worker outside the worker handler", async () => {
    const previous = process.env.AWS_LAMBDA_FUNCTION_NAME;
    const previousWorker = process.env.ORGANIZER_WORKER_FUNCTION;
    process.env.AWS_LAMBDA_FUNCTION_NAME = "wise-entities-api";
    delete process.env.ORGANIZER_WORKER_FUNCTION;
    try {
      assert.equal(workerFunctionName(), undefined);
    } finally {
      if (previous === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
      else process.env.AWS_LAMBDA_FUNCTION_NAME = previous;
      if (previousWorker === undefined) delete process.env.ORGANIZER_WORKER_FUNCTION;
      else process.env.ORGANIZER_WORKER_FUNCTION = previousWorker;
    }
  });

  it("includes the record id in organizer_job_failed logs", async () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (line?: unknown) => {
      lines.push(String(line ?? ""));
    };
    try {
      const store = {
        getEntity: async () => null,
      };
      const organizer = {
        organizeOne: async () => {
          throw new Error("organize failed");
        },
      };
      const config = loadConfig({ organizerMaxAttempts: 3, logLevel: "error" });
      await processWorkerBatch(event({ id: "ada-9", kind: "organize" }, "1"), store as never, organizer as never, config);
      assert.ok(lines.some((line) => line.includes("organizer_job_failed") && line.includes("ada-9")));
    } finally {
      console.error = original;
    }
  });
});
