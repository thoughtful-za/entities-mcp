import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SqliteStore } from "../src/store/sqlite.ts";

describe("sqlite store", () => {
  it("stores, searches, and resolves aliases", async () => {
    const dir = mkdtempSync(join(tmpdir(), "entities-mcp-"));
    const store = new SqliteStore(join(dir, "test.db"));
    await store.createType({ name: "people", description: "A person", aliases: ["person"] });
    await store.storeBatch({
      typeName: "people",
      records: [
        {
          id: "1",
          type: "people",
          content: "Katherine Johnson",
          contentKind: "text",
          searchText: "katherine johnson",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          fedAt: new Date().toISOString(),
          createdBy: "tester",
          updatedBy: "tester",
        },
      ],
    });
    const resolved = await store.resolveType("person");
    assert.equal(resolved?.name, "people");
    const found = await store.search({ text: "katherine", type: "people", limit: 10 });
    assert.equal(found.items[0]?.id, "1");
    await store.close();
  });
});
