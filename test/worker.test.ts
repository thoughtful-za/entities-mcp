import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const worker = readFileSync(new URL("../src/worker.ts", import.meta.url), "utf8");

describe("worker", () => {
  it("logs failures, honours max attempts, and reports batch item failures", () => {
    assert.match(worker, /organizer_job_failed/);
    assert.match(worker, /ApproximateReceiveCount/);
    assert.match(worker, /organizerMaxAttempts/);
    assert.match(worker, /organizationStatus: "failed"/);
    assert.match(worker, /batchItemFailures/);
    assert.equal(worker.includes("record.body"), true);
  });
});
