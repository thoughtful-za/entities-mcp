import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

describe("lambda bundle", () => {
  it("loads embedded skills and runs an organizer job from an unrelated working directory", () => {
    const result = spawnSync(process.execPath, ["scripts/smoke-lambda.mjs"], {
      encoding: "utf8",
      cwd: process.cwd(),
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /Lambda smoke passed/);
    assert.match(result.stdout, /people/);
  });
});
