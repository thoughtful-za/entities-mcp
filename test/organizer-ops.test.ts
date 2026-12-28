import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SQSEvent } from "aws-lambda";
import { loadConfig } from "../src/config.ts";
import { createOrganizer } from "../src/organizer/index.ts";
import { planSelection, startReprocess } from "../src/organizer/reprocess.ts";
import { MemoryStore } from "../src/store/memory.ts";
import { processWorkerBatch } from "../src/worker.ts";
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
    const lockStore = {
      organizerStore: {
        tryLock: async () => true,
        unlock: async () => undefined,
      },
    };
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
    await store.close();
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
