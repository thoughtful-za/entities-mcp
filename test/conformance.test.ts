import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MemoryStore } from "../src/store/memory.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { runStoreConformance } from "./conformance.ts";

describe("storage conformance", () => {
  it("passes for the memory backend", async () => {
    const store = new MemoryStore();
    await runStoreConformance(store);
    await store.close();
  });

  it("passes for the SQLite backend", async () => {
    const dir = mkdtempSync(join(tmpdir(), "entities-mcp-"));
    const store = new SqliteStore(join(dir, "test.db"));
    await runStoreConformance(store);
    await store.close();
  });
});
