import assert from "node:assert/strict";
import type { Store } from "../src/store/types.ts";
import type { EntityRecord } from "../src/types.ts";

function record(id: string, type: string, content: string): EntityRecord {
  const now = new Date().toISOString();
  return {
    id,
    type,
    content,
    contentKind: "text",
    searchText: content.toLowerCase(),
    createdAt: now,
    updatedAt: now,
    fedAt: now,
    createdBy: "tester",
    updatedBy: "tester",
  };
}

export async function runStoreConformance(store: Store): Promise<void> {
  await store.createType({ name: "people", description: "A person", aliases: ["person"] });
  await store.createType({ name: "product", description: "A product" });

  await store.storeBatch({
    typeName: "people",
    records: [record("ada", "people", "Ada Lovelace"), record("alan", "people", "Alan Turing")],
  });
  await store.storeBatch({
    typeName: "product",
    records: [record("widget", "product", "Brass widget")],
  });

  const people = await store.resolveType("person");
  assert.equal(people?.name, "people");
  assert.equal(people?.count, 2);

  const got = await store.getEntity("ada");
  assert.equal(got?.content, "Ada Lovelace");

  const typed = await store.search({ text: "turing", type: "people", limit: 10 });
  assert.equal(typed.items[0]?.id, "alan");

  const all = await store.search({ text: "lovelace", limit: 10 });
  assert.ok(all.items.length >= 1);

  const renamed = await store.renameOrMergeType("product", "offering");
  assert.equal(renamed.name, "offering");
  const moved = await store.getEntity("widget");
  assert.equal(moved?.type, "offering");
  const offering = await store.resolveType("product");
  assert.equal(offering?.name, "offering");

  await store.updateEntity(
    {
      ...(await store.getEntity("ada"))!,
      content: "Ada Lovelace, mathematician",
      searchText: "ada lovelace, mathematician",
      updatedAt: new Date().toISOString(),
    },
    "people",
  );
  const searchUpdated = await store.search({ text: "mathematician", type: "people", limit: 10 });
  assert.equal(searchUpdated.items[0]?.id, "ada");

  const page1 = await store.search({ text: "", type: "people", limit: 1 });
  assert.equal(page1.items.length, 1);
  assert.ok(page1.nextCursor);
  const page2 = await store.search({ text: "", type: "people", limit: 1, cursor: page1.nextCursor });
  assert.equal(page2.items.length, 1);
  assert.notEqual(page1.items[0]?.id, page2.items[0]?.id);

  await store.deleteEntity("alan");
  assert.equal(await store.getEntity("alan"), null);
  assert.equal((await store.getType("people"))?.count, 1);

  if (store.rebuildIndex) {
    const rebuilt = await store.rebuildIndex("people");
    assert.deepEqual(rebuilt.rebuilt, ["people"]);
    const after = await store.search({ text: "mathematician", type: "people", limit: 10 });
    assert.equal(after.items[0]?.id, "ada");
  }

  const now = new Date().toISOString();
  await store.putTypeRequest({
    id: "req-1",
    kind: "create",
    state: "pending",
    name: "vessel",
    fromName: null,
    description: "A ship or boat used on water",
    aliases: [],
    reason: null,
    requestedBy: "tester",
    createdAt: now,
    reviewEndsAt: now,
    finalizedAt: null,
    rejectCode: null,
    rejectReason: null,
    suggestedType: null,
    reviewAttempts: 0,
    recordCount: null,
    finalizeOwner: null,
    finalizeExpires: null,
  });
  assert.equal((await store.getTypeRequest("req-1"))?.name, "vessel");
  assert.equal((await store.findPendingTypeRequestByName("vessel"))?.id, "req-1");
  assert.equal(await store.countPendingTypeRequests("tester"), 1);
  assert.equal(await store.claimTypeRequestFinalize("req-1", "owner-a", 30000), true);
  assert.equal(await store.claimTypeRequestFinalize("req-1", "owner-b", 30000), false);
}
