import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SQSEvent } from "aws-lambda";
import { loadConfig } from "../src/config.ts";
import { processWorkerBatch } from "../src/worker.ts";
import type { EntityRecord } from "../src/types.ts";
import type { Store } from "../src/store/types.ts";

function record(id: string, status: EntityRecord["organizationStatus"] = "pending"): EntityRecord {
  const now = new Date().toISOString();
  return {
    id,
    type: "people",
    content: "Ada",
    contentKind: "text",
    searchText: "Ada",
    createdAt: now,
    updatedAt: now,
    fedAt: now,
    createdBy: "tester",
    updatedBy: "tester",
    organizationStatus: status,
  };
}

function event(body: unknown, receiveCount: string): SQSEvent {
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

describe("worker", () => {
  it("does not change organizationStatus when an index job fails", async () => {
    const stored = record("ada-1", "organized");
    const saved: EntityRecord[] = [];
    const store = {
      getEntity: async () => stored,
      saveRecord: async (next: EntityRecord) => {
        saved.push(next);
      },
      syncIndex: async () => {
        throw new Error("index failed");
      },
    } as unknown as Store;
    const config = loadConfig({ organizerMaxAttempts: 3, logLevel: "error" });
    const result = await processWorkerBatch(
      event({ id: "ada-1", kind: "index", storageId: "abc12345" }, "3"),
      store,
      null,
      config,
    );
    assert.equal(result.batchItemFailures.length, 1);
    assert.equal(saved.length, 0);
    assert.equal(stored.organizationStatus, "organized");
  });

  it("re-reads the current record through syncIndex for index jobs", async () => {
    const calls: Array<{ id: string; storageId?: string }> = [];
    const store = {
      getEntity: async () => record("ada-1"),
      syncIndex: async (id: string, storageId?: string) => {
        calls.push({ id, storageId });
      },
    } as unknown as Store;
    const config = loadConfig({ organizerMaxAttempts: 3, logLevel: "error" });
    const result = await processWorkerBatch(
      event({ id: "ada-1", kind: "index", storageId: "abc12345" }, "1"),
      store,
      null,
      config,
    );
    assert.equal(result.batchItemFailures.length, 0);
    assert.deepEqual(calls, [{ id: "ada-1", storageId: "abc12345" }]);
  });

  it("does not drain the backlog after a batch when remaining time is low", async () => {
    let drained = 0;
    const store = {
      getEntity: async () => record("ada-1", "organized"),
    } as unknown as Store;
    const organizer = {
      organizeOne: async () => "organized",
      drainBacklog: async () => {
        drained += 1;
        return 0;
      },
    };
    const config = loadConfig({ organizerMaxAttempts: 3, logLevel: "error", organizerTimeoutMs: 60000 });
    const result = await processWorkerBatch(event({ id: "ada-1", kind: "organize" }, "1"), store, organizer as never, config, {
      remainingTimeMs: () => 1000,
      minRemainingMs: 20000,
    });
    assert.equal(result.batchItemFailures.length, 1);
    assert.equal(drained, 0);
  });

  it("passes remaining Lambda time into drain jobs", async () => {
    const seen: Array<{ remaining?: number; min?: number }> = [];
    const store = {
      getEntity: async () => record("ada-1", "organized"),
    } as unknown as Store;
    const organizer = {
      drainBacklog: async (_limit?: number, options?: { remainingTimeMs?: () => number; minRemainingMs?: number }) => {
        seen.push({ remaining: options?.remainingTimeMs?.(), min: options?.minRemainingMs });
        return 0;
      },
    };
    const config = loadConfig({ organizerMaxAttempts: 3, logLevel: "error", organizerTimeoutMs: 60000, organizerBacklogDrain: 20 });
    const result = await processWorkerBatch(event({ id: "drain", kind: "drain" }, "1"), store, organizer as never, config, {
      remainingTimeMs: () => 45000,
      minRemainingMs: 20000,
    });
    assert.equal(result.batchItemFailures.length, 0);
    assert.deepEqual(seen, [{ remaining: 45000, min: 20000 }]);
  });

  it("marks organization failed only for organize jobs after max attempts", async () => {
    const stored = record("ada-1", "pending");
    const saved: EntityRecord[] = [];
    const store = {
      getEntity: async () => stored,
      saveRecord: async (next: EntityRecord) => {
        saved.push(next);
      },
    } as unknown as Store;
    const organizer = {
      organizeOne: async () => {
        throw new Error("organize failed");
      },
    };
    const config = loadConfig({ organizerMaxAttempts: 3, logLevel: "error" });
    await processWorkerBatch(event({ id: "ada-1", kind: "organize" }, "3"), store, organizer as never, config);
    assert.equal(saved[0]?.organizationStatus, "failed");
  });
});
