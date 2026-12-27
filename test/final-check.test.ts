import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import type { SQSEvent } from "aws-lambda";
import { loadConfig } from "../src/config.ts";
import { OrganizerEngine } from "../src/organizer/engine.ts";
import { OpenAICompatibleProvider } from "../src/organizer/providers.ts";
import { MemoryOrganizerQueue } from "../src/organizer/queue.ts";
import { MemoryStore } from "../src/store/memory.ts";
import { remainingSearchMs, runWithSearchDeadline } from "../src/store/opensearch-deadline.ts";
import { bulkFailures, OpenSearchIndex } from "../src/store/opensearch.ts";
import { processWorkerBatch } from "../src/worker.ts";
import type { Store } from "../src/store/types.ts";
import { callTool, startTestServer } from "./helpers.ts";

const credentials = async () => ({ accessKeyId: "AKIATEST", secretAccessKey: "secret" });

function sqsRecord(id: string, messageId: string): SQSEvent["Records"][number] {
  return {
    messageId,
    receiptHandle: "r",
    body: JSON.stringify({ id, kind: "index", storageId: "abc12345" }),
    attributes: {
      ApproximateReceiveCount: "1",
      SentTimestamp: "0",
      SenderId: "s",
      ApproximateFirstReceiveTimestamp: "0",
    },
    messageAttributes: {},
    md5OfBody: "",
    eventSource: "aws:sqs",
    eventSourceARN: "arn",
    awsRegion: "us-east-1",
  };
}

describe("final check fixes", () => {
  it("loads the organizer model timeout default", () => {
    const previous = process.env.ORGANIZER_TIMEOUT_MS;
    delete process.env.ORGANIZER_TIMEOUT_MS;
    try {
      assert.equal(loadConfig().organizerTimeoutMs, 60000);
    } finally {
      if (previous === undefined) delete process.env.ORGANIZER_TIMEOUT_MS;
      else process.env.ORGANIZER_TIMEOUT_MS = previous;
    }
  });

  it("retries bulk items that fail with index_not_found_exception", () => {
    const lines = [
      JSON.stringify({ index: { _id: "one" } }),
      JSON.stringify({ id: "one" }),
    ];
    const result = bulkFailures(
      {
        items: [
          { index: { status: 404, error: { type: "index_not_found_exception" } } },
        ],
      },
      lines,
    );
    assert.equal(result.missingIndex, true);
    assert.deepEqual(result.retryable, lines);
    assert.deepEqual(result.fatal, []);
  });

  it("recreates a missing index and retries the bulk write within the deadline", async () => {
    let bulkCalls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "HEAD") return new Response("", { status: bulkCalls === 0 ? 200 : 404 });
      if (method === "PUT") return new Response("{}", { status: 200 });
      if (url.endsWith("/_bulk")) {
        bulkCalls += 1;
        if (bulkCalls === 1) {
          return new Response(JSON.stringify({
            errors: true,
            items: [{ index: { status: 404, error: { type: "index_not_found_exception" } } }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ errors: false, items: [{ index: { status: 201 } }] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };
    const index = new OpenSearchIndex({
      endpoint: "https://example.aoss.us-east-1.on.aws",
      region: "us-east-1",
      prefix: "entities",
      timeoutMs: 20000,
      retries: 2,
      deadlineMs: 45000,
      credentials,
      fetchImpl,
    });
    await runWithSearchDeadline(45000, () =>
      index.indexMany("abc12345", [{
        id: "ada-1",
        type: "people",
        content: "Ada",
        contentKind: "text",
        searchText: "Ada",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        fedAt: "2026-01-01T00:00:00.000Z",
        createdBy: "tester",
        updatedBy: "tester",
      }]),
    );
    assert.equal(bulkCalls, 2);
  });

  it("returns matching records when the ask_entities model call runs out of time", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people" });
    await store.storeBatch({
      typeName: "people",
      records: [{
        id: "ada-1",
        type: "people",
        content: "Ada Lovelace",
        contentKind: "text",
        searchText: "ada lovelace",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        fedAt: "2026-01-01T00:00:00.000Z",
        createdBy: "tester",
        updatedBy: "tester",
        organizationStatus: "organized",
        organized: {
          summary: "Ada Lovelace",
          facts: [],
          factHistory: [],
          related: [],
          typeCheck: { ok: true, reason: "ok" },
          model: "fake",
          organizedAt: "2026-01-01T00:00:00.000Z",
          sourceHash: "x",
        },
      }],
    });
    const engine = new OrganizerEngine(
      store,
      loadConfig({ organizerProvider: "fake", organizerTimeoutMs: 60000, searchDefaultLimit: 20 }),
      {
        name: "slow",
        complete: async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          return JSON.stringify({ answer: "late" });
        },
      },
      new MemoryOrganizerQueue(),
    );
    const timedOut = await runWithSearchDeadline(20, () => engine.answer("Who?", "Ada"));
    assert.equal(timedOut.answer_available, false);
    assert.equal(timedOut.answer, null);
    assert.deepEqual(timedOut.records, ["ada-1"]);

    const answered = await runWithSearchDeadline(45000, () => engine.answer("Who?", "Ada"));
    assert.equal(answered.answer_available, true);
    assert.equal(answered.answer, "late");
    await store.close();
  });

  it("aborts an OpenAI-compatible model call when the timeout elapses", async () => {
    const server = createServer((_req, res) => {
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: "{\"answer\":\"late\"}" } }] }));
      }, 200);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const provider = new OpenAICompatibleProvider(`http://127.0.0.1:${port}`, "key", "model");
    await assert.rejects(
      () => provider.complete("system", "user", { timeoutMs: 30 }),
      (error: unknown) => error instanceof Error && error.message.includes("timed out"),
    );
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  it("gives each worker record its own OpenSearch budget and stops when Lambda time is low", async () => {
    const budgets: number[] = [];
    const store = {
      syncIndex: async () => {
        budgets.push(remainingSearchMs(0));
        await new Promise((resolve) => setTimeout(resolve, 25));
      },
    } as unknown as Store;
    const config = loadConfig({ organizerTimeoutMs: 60000, opensearchWorkerDeadlineMs: 120000, logLevel: "error" });
    const event: SQSEvent = { Records: [sqsRecord("ada-1", "msg-1"), sqsRecord("ada-2", "msg-2")] };
    const ok = await processWorkerBatch(event, store, null, config);
    assert.equal(ok.batchItemFailures.length, 0);
    assert.equal(budgets.length, 2);
    assert.ok(budgets[0]! > 100000);
    assert.ok(budgets[1]! > 100000);

    const skipped = await processWorkerBatch(event, store, null, config, {
      remainingTimeMs: () => 1000,
      minRemainingMs: 20000,
    });
    assert.deepEqual(skipped.batchItemFailures.map((item) => item.itemIdentifier), ["msg-1", "msg-2"]);
  });

  it("counts organizer statuses without keeping every record in the result", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people" });
    const base = {
      type: "people",
      content: "n",
      contentKind: "text" as const,
      searchText: "n",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      fedAt: "2026-01-01T00:00:00.000Z",
      createdBy: "tester",
      updatedBy: "tester",
    };
    await store.storeBatch({
      typeName: "people",
      records: [
        { ...base, id: "a", organizationStatus: "pending" },
        { ...base, id: "b", organizationStatus: "organized" },
        { ...base, id: "c", organizationStatus: "failed" },
        { ...base, id: "d", organizationStatus: "merged" },
      ],
    });
    const counts = await store.countOrganizationStatuses?.();
    assert.deepEqual(counts, { pending: 1, failed: 1, organized: 1, merged: 1 });
    await store.close();
  });

  it("marks ask_entities answers unavailable when the API deadline is already spent", async () => {
    const server = await startTestServer({ organizer: true, config: { opensearchDeadlineMs: 1 } });
    try {
      await callTool(server.url, server.token, "store_entities", {
        type: "people",
        records: [{ id: "ada-ask", content: "Ada Lovelace writes notes" }],
      });
      const asked = await callTool(server.url, server.token, "ask_entities", {
        question: "Who writes notes?",
        query: "Ada",
      });
      const parsed = asked.parsed as { answer_available?: boolean; records?: string[]; answer?: string | null };
      assert.equal(parsed.answer_available, false);
      assert.equal(parsed.answer, null);
      assert.ok((parsed.records ?? []).includes("ada-ask"));
    } finally {
      await server.close();
    }
  });
});
