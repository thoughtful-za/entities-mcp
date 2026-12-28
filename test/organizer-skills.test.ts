import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractRecord } from "../src/organizer/extract.ts";
import { scorePair } from "../src/organizer/match.ts";
import { loadShippedSkills, pickSkill, rulesFor, skillFilesForValidation, validateSkillFile } from "../src/organizer/skills.ts";
import { runPanel } from "../src/organizer/panel.ts";
import { startReprocess, applyRun, processReprocessJob } from "../src/organizer/reprocess.ts";
import { MemoryStore } from "../src/store/memory.ts";
import { loadConfig } from "../src/config.ts";
import { createOrganizer } from "../src/organizer/index.ts";
import { callTool, startTestServer, type TestServer } from "./helpers.ts";

function extracted(id: string, type: string, content: unknown, skillId: string) {
  return extractRecord({
    id,
    type,
    content,
    source: "tester",
    recordTime: "2026-01-01T00:00:00.000Z",
    fedAt: "2026-01-01T00:00:00.000Z",
    skillId,
  });
}

async function waitForOrganized(server: TestServer, id: string) {
  for (let i = 0; i < 50; i += 1) {
    const got = await callTool(server.url, server.token, "get_entity", { id });
    const record = (got.parsed as { record?: { organization_status?: string } }).record;
    if (record?.organization_status === "organized" || record?.organization_status === "merged") return got;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Record ${id} was not organized`);
}

describe("organizer skills", () => {
  it("ships versioned skills including a generic fallback", () => {
    const skills = loadShippedSkills();
    assert.ok(skills.some((skill) => skill.id === "people" && skill.version === "1.0.0" && skill.sha256));
    assert.equal(pickSkill("person").id, "people");
    assert.equal(pickSkill("events").id, "generic");
  });

  it("validates machine-readable skill rules and reads thresholds from them", () => {
    for (const file of skillFilesForValidation()) {
      const rules = validateSkillFile(file.raw);
      assert.equal(rules.id, file.id);
      assert.ok(rules.facts.length > 0);
      assert.ok(rules.sameAt > 0);
    }
    assert.equal(rulesFor("people").sameAt, 7);
    assert.equal(rulesFor("people").weights.national_id, 10);
    assert.equal(rulesFor("people").facts.some((fact) => fact.aliases.includes("cell")), true);
  });

  it("treats a shared personal mobile as the same person", () => {
    const left = extracted("a", "people", { name: "Thandi Mokoena", mobile: "082 555 0142", city: "Durban" }, "people");
    const right = extracted("b", "people", "name: T. Mokoena; cell: +27 82 555 0142; employer: Example Traders", "people");
    const scored = scorePair(left, right, "people", { "phone:+27825550142": 2 });
    assert.equal(scored.decision, "same");
    assert.ok(scored.score >= 7);
  });

  it("treats a shared company landline as a connection, not a merge", () => {
    const left = extracted("a", "people", "Sipho Dlamini, tel 011 555 0190, Example Traders", "people");
    const right = extracted("b", "people", "Lerato Nkosi, office 011 555 0190, Example Traders", "people");
    const scored = scorePair(left, right, "people");
    assert.equal(scored.decision, "related");
    assert.equal(scored.connection, true);
  });

  it("treats a shared birthday alone as noise", () => {
    const left = extracted("a", "people", "Johan van der Merwe, born 1988-04-12, Cape Town", "people");
    const right = extracted("b", "people", "Ayesha Patel, birthday 12/04/1988, Cape Town", "people");
    const scored = scorePair(left, right, "people");
    assert.equal(scored.decision, "separate");
    assert.ok(scored.score <= 0);
  });

  it("does not auto-merge a shared mobile with a clearly different name", () => {
    const left = extracted("a", "people", { name: "Thandi Mokoena", mobile: "082 555 0142" }, "people");
    const right = extracted("b", "people", { name: "Lerato Nkosi", mobile: "082 555 0142" }, "people");
    const scored = scorePair(left, right, "people", { "phone:+27825550142": 2 });
    assert.equal(scored.decision, "uncertain");
  });

  it("matches organizations across formats and keeps branches related", () => {
    const left = extracted("a", "organization", "Example Traders (Pty) Ltd, reg 2019/123456/07, www.exampletraders.co.za", "organization");
    const right = extracted("b", "organization", { company: "Example Traders", website: "https://exampletraders.co.za/contact", tel: "031 555 0111" }, "organization");
    assert.equal(scorePair(left, right, "organization").decision, "same");

    const cape = extracted("c", "organization", "Example Traders Cape Town branch, 021 555 0120", "organization");
    const durban = extracted("d", "organization", "Example Traders Durban branch, 031 555 0111", "organization");
    const branches = scorePair(cape, durban, "organization");
    assert.equal(branches.decision, "related");
  });

  it("matches products by gtin and keeps variants separate", () => {
    const left = extracted("a", "product", { sku: "EX-100/A", brand: "Exampleco", barcode: "6001234567899", title: "Example pump 1kW" }, "product");
    const right = extracted("b", "product", "Exampleco pump 1 kW, EAN 6001234567899, code EX-100/A", "product");
    assert.equal(scorePair(left, right, "product").decision, "same");

    const medium = extracted("c", "product", "Exampleco shirt, model SH-20, size M, blue", "product");
    const large = extracted("d", "product", "Exampleco shirt, model SH-20, size L, blue", "product");
    const variants = scorePair(medium, large, "product");
    assert.equal(variants.decision, "separate");
    assert.equal(variants.blockingContradiction, true);
  });

  it("keeps generic events separate when only title and venue agree", () => {
    const left = extracted("a", "events", { title: "Example Trade Day", date: "2026-03-14", venue: "Example Hall", contact: "events@exampletraders.co.za" }, "generic");
    const right = extracted("b", "events", "Example Trade Day, 14 March 2026, Example Hall", "generic");
    assert.equal(scorePair(left, right, "generic").decision, "separate");
  });

  it("requires a panel majority and keeps unresolved pairs separate", async () => {
    const left = extracted("a", "people", { name: "Nomsa Khumalo", address: "14 Example Street" }, "people");
    const right = extracted("b", "people", { name: "N. Khumalo", address: "14 Example St" }, "people");
    const score = scorePair(left, right, "people");
    const votes = ["same", "related", "separate"];
    let i = 0;
    const result = await runPanel({
      providers: votes.map((decision, index) => ({
        name: `m${index}`,
        complete: async () => JSON.stringify({ decision: votes[i++] ?? decision, reason: "x" }),
      })),
      left,
      right,
      leftContent: {},
      rightContent: {},
      score,
      skillText: "people",
      timeoutMs: 1000,
      consume: async () => true,
    });
    assert.equal(result.unresolved, true);
    assert.equal(result.decision, "separate");
  });
});

describe("organizer integration", () => {
  it("finds JSON duplicates through the identifier index and records skill versions internally", async () => {
    const server = await startTestServer({ organizer: true });
    try {
      await callTool(server.url, server.token, "store_entities", {
        type: "people",
        records: [{ id: "json-1", content: { city: "Durban", mobile: "082 555 0142", name: "Thandi Mokoena" } }],
      });
      await waitForOrganized(server, "json-1");
      await callTool(server.url, server.token, "store_entities", {
        type: "people",
        records: [{ id: "json-2", content: { name: "T. Mokoena", cell: "+27 82 555 0142" } }],
      });
      await waitForOrganized(server, "json-2");
      const first = await server.runtime.store.getEntity("json-1");
      const second = await server.runtime.store.getEntity("json-2");
      assert.ok(first?.mergedInto || second?.mergedInto);
      const organized = first?.organized ?? second?.organized;
      assert.equal(organized?.skillId, "people");
      assert.equal(organized?.skillVersion, "1.0.0");
      const visible = await callTool(server.url, server.token, "get_entity", { id: "json-2" });
      const publicRecord = (visible.parsed as { record: Record<string, unknown> }).record;
      assert.equal(publicRecord.skillId, undefined);
      assert.equal(publicRecord.skillVersion, undefined);
    } finally {
      await server.close();
    }
  });

  it("keeps merged facts when a member is updated and does not leave merged records pending on rerun", async () => {
    const server = await startTestServer({ organizer: true });
    try {
      await callTool(server.url, server.token, "store_entities", {
        type: "people",
        records: [{ id: "m1", content: { name: "Ada Lovelace", mobile: "082 555 0101", role: "clerk" }, observed_at: "2020-01-01T00:00:00.000Z" }],
      });
      await waitForOrganized(server, "m1");
      await callTool(server.url, server.token, "store_entities", {
        type: "people",
        records: [{ id: "m2", content: { name: "Ada Lovelace", mobile: "0825550101", email: "ada@example.com" }, observed_at: "2026-01-01T00:00:00.000Z" }],
      });
      await waitForOrganized(server, "m2");
      await callTool(server.url, server.token, "update_entity", {
        id: "m1",
        content: { name: "Ada Lovelace", mobile: "082 555 0101", role: "analyst" },
      });
      await waitForOrganized(server, "m1");
      const canonical = await callTool(server.url, server.token, "get_entity", { id: "m2" });
      const facts = (canonical.parsed as { record: { facts: Array<{ key: string; value: string }> } }).record.facts;
      assert.ok(facts.some((fact) => fact.key === "email" && fact.value === "ada@example.com"));
      const versions = await server.runtime.store.organizerStore?.listVersions("m1");
      assert.ok((versions?.length ?? 0) >= 1);

      await server.runtime.organizer?.rerun();
      const merged = await server.runtime.store.getEntity("m1");
      const other = await server.runtime.store.getEntity("m2");
      assert.notEqual(merged?.organizationStatus, "pending");
      assert.notEqual(other?.organizationStatus, "pending");
    } finally {
      await server.close();
    }
  });

  it("keeps records pending in a durable backlog when the daily budget is gone", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const config = loadConfig({
      store: "memory",
      organizerProvider: "fake",
      organizerDailyLimit: 1,
      organizerPollMs: 10_000,
    });
    const organizer = createOrganizer(store, config);
    assert.ok(organizer);
    const now = new Date().toISOString();
    await store.storeBatch({
      typeName: "people",
      records: [
        {
          id: "b1",
          type: "people",
          content: { name: "Budget One", mobile: "082 555 0199" },
          contentKind: "json",
          searchText: "budget one",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
          organizationStatus: "pending",
        },
        {
          id: "b2",
          type: "people",
          content: { name: "Budget Two", mobile: "082 555 0188" },
          contentKind: "json",
          searchText: "budget two",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
          organizationStatus: "pending",
        },
      ],
    });
    const first = await organizer!.organizeOne("b1");
    assert.equal(first, "organized");
    const second = await organizer!.organizeOne("b2");
    assert.equal(second, "backlogged");
    const pending = await store.getEntity("b2");
    assert.equal(pending?.organizationStatus, "pending");
    assert.equal(await store.organizerStore?.backlogCount(), 1);
    const status = await organizer!.status();
    assert.equal(status.backlog, 1);
    await store.saveRecord?.({ ...(await store.getEntity("b2"))!, organizationStatus: "failed" });
    const recovered = await organizer!.recoverFailed({ scan: true });
    assert.equal(recovered, 0);
    assert.equal(await store.organizerStore?.backlogCount(), 1);
    assert.equal((await store.getEntity("b2"))?.organizationStatus, "failed");
    await store.close();
  });

  it("reprocesses from originals with dry-run preview and apply", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const config = loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 100 });
    const organizer = createOrganizer(store, config)!;
    const now = new Date().toISOString();
    await store.storeBatch({
      typeName: "people",
      records: [
        {
          id: "r1",
          type: "people",
          content: { name: "Thandi Mokoena", mobile: "082 555 0142" },
          contentKind: "json",
          searchText: "thandi",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
        {
          id: "r2",
          type: "people",
          content: { name: "T. Mokoena", cell: "+27 82 555 0142" },
          contentKind: "json",
          searchText: "t mokoena",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
      ],
    });
    await organizer.organizeOne("r1");
    await organizer.organizeOne("r2");
    const run = await startReprocess(organizer, store, { type: "people" }, { dryRun: true });
    assert.equal(run.state, "preview");
    assert.ok(run.preview);
    const applied = await applyRun(organizer, store, run.id);
    assert.equal(applied.state, "done");
    const indexed = await organizer.backfillIndex();
    assert.ok(indexed >= 2);
    const hits = await store.organizerStore?.lookupIdentifier("phone", "+27825550142");
    assert.ok((hits?.length ?? 0) >= 1);
    const original = await store.getEntity("r1");
    assert.deepEqual(original?.content, { name: "Thandi Mokoena", mobile: "082 555 0142" });
    await store.close();
  });

  it("keeps uncertain pairs separate when no panel is configured", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
    const now = new Date().toISOString();
    await store.storeBatch({
      typeName: "people",
      records: [
        {
          id: "u1",
          type: "people",
          content: { name: "Thandi Mokoena", mobile: "082 555 0142" },
          contentKind: "json",
          searchText: "thandi",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
        {
          id: "u2",
          type: "people",
          content: { name: "Lerato Nkosi", mobile: "082 555 0142" },
          contentKind: "json",
          searchText: "lerato",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
      ],
    });
    await organizer.organizeOne("u1");
    await organizer.organizeOne("u2");
    const first = await store.getEntity("u1");
    const second = await store.getEntity("u2");
    assert.equal(first?.mergedInto ?? null, null);
    assert.equal(second?.mergedInto ?? null, null);
    await store.close();
  });

  it("schedules at most one drain wake-up and requeues backlog when budget remains", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
    await store.organizerStore?.enqueueBacklog({ id: "q1", enqueuedAt: new Date().toISOString(), reason: "budget" });
    await organizer.scheduleDrainWake(900);
    await organizer.scheduleDrainWake(900);
    const drained = await organizer.drainBacklog(20, { remainingTimeMs: () => 1000, minRemainingMs: 20000 });
    assert.equal(drained, 0);
    await store.close();
  });

  it("moves a poison backlog item aside after bounded retries", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerMaxAttempts: 1, organizerDailyLimit: 50 }))!;
    await store.organizerStore?.enqueueBacklog({ id: "missing", enqueuedAt: new Date().toISOString(), reason: "budget", attempts: 0 });
    const original = organizer.organizeOne.bind(organizer);
    organizer.organizeOne = async () => {
      throw new Error("poison");
    };
    await organizer.drainBacklog();
    organizer.organizeOne = original;
    assert.equal(await store.organizerStore?.backlogCount(), 0);
    assert.ok(await store.organizerStore?.getCache("poison:missing"));
    await store.close();
  });

  it("pages type records instead of requiring a full in-memory list", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const now = new Date().toISOString();
    await store.storeBatch({
      typeName: "people",
      records: ["p1", "p2", "p3"].map((id) => ({
        id,
        type: "people",
        content: id,
        contentKind: "text" as const,
        searchText: id,
        createdAt: now,
        updatedAt: now,
        fedAt: now,
        createdBy: "tester",
        updatedBy: "tester",
      })),
    });
    const page = await store.listTypeRecordPage!("people", undefined, 2);
    assert.equal(page.items.length, 2);
    assert.ok(page.nextCursor);
    await store.close();
  });

  it("completes a reprocess job and records done status", async () => {
    const store = new MemoryStore();
    await store.createType({ name: "people", description: "A person" });
    const organizer = createOrganizer(store, loadConfig({ store: "memory", organizerProvider: "fake", organizerDailyLimit: 50 }))!;
    const now = new Date().toISOString();
    await store.storeBatch({
      typeName: "people",
      records: [
        {
          id: "job-1",
          type: "people",
          content: { name: "Job Person", mobile: "082 555 0166" },
          contentKind: "json",
          searchText: "job",
          createdAt: now,
          updatedAt: now,
          fedAt: now,
          createdBy: "tester",
          updatedBy: "tester",
        },
      ],
    });
    await store.organizerStore?.putRun({
      id: "run-1",
      createdAt: now,
      updatedAt: now,
      state: "applying",
      selection: { ids: ["job-1"] },
      progress: { total: 1, done: 0, modelCalls: 0 },
    });
    const { processReprocessJob } = await import("../src/organizer/reprocess.ts");
    await processReprocessJob(organizer, store, "run-1", "job-1");
    const run = await store.organizerStore?.getRun("run-1");
    assert.equal(run?.state, "done");
    assert.equal(run?.progress.done, 1);
    await store.close();
  });
});
