import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { validateOrganizerOutput } from "../src/organizer/validate.ts";
import { callTool, startTestServer, type TestServer } from "./helpers.ts";

async function waitForOrganized(server: TestServer, id: string) {
  for (let i = 0; i < 40; i += 1) {
    const got = await callTool(server.url, server.token, "get_entity", { id });
    const record = (got.parsed as { record?: { organization_status?: string } }).record;
    if (record?.organization_status === "organized" || record?.organization_status === "merged") return got;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Record ${id} was not organized`);
}

describe("organizer", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("leaves writes unchanged when the organizer is off", async () => {
    server = await startTestServer();
    const stored = await callTool(server.url, server.token, "store_entities", {
      type: "people",
      records: [{ id: "raw-1", content: "Messy note about Ada" }],
    });
    assert.equal((stored.parsed as { status: string }).status, "stored");
    const got = await callTool(server.url, server.token, "get_entity", { id: "raw-1" });
    assert.equal((got.parsed as { record: { organization_status: string; content: string } }).record.organization_status, "off");
    assert.equal((got.parsed as { record: { content: string } }).record.content, "Messy note about Ada");
  });

  it("organizes records in the background and keeps the original content", async () => {
    server = await startTestServer({ organizer: true });
    await callTool(server.url, server.token, "store_entities", {
      type: "organization",
      records: [{ id: "org-1", content: "Analytical Engine Co builds engines" }],
    });
    await callTool(server.url, server.token, "store_entities", {
      type: "people",
      records: [{ id: "ada-1", content: "Ada Lovelace works with Analytical Engine Co" }],
    });
    const pending = await callTool(server.url, server.token, "get_entity", { id: "ada-1" });
    const pendingStatus = (pending.parsed as { record: { organization_status: string } }).record.organization_status;
    assert.ok(pendingStatus === "pending" || pendingStatus === "organized");

    const organized = await waitForOrganized(server, "ada-1");
    const record = (organized.parsed as { record: { content: string; original_content: string; summary: string; organization_status: string; model: string } }).record;
    assert.equal(record.organization_status, "organized");
    assert.equal(record.content, "Ada Lovelace works with Analytical Engine Co");
    assert.equal(record.original_content, "Ada Lovelace works with Analytical Engine Co");
    assert.ok(record.summary);
    assert.equal(record.model, "fake-organizer");
    assert.ok((organized.parsed as { record: { fed_at: string } }).record.fed_at);
    const facts = (organized.parsed as { record: { facts: Array<{ source_id: string; observed_at: string }> } }).record.facts;
    assert.ok(facts.every((fact) => fact.source_id === "ada-1" && fact.observed_at));

    const search = await callTool(server.url, server.token, "search_entities", { query: "Lovelace", type: "people" });
    assert.equal((search.parsed as { results: Array<{ id: string }> }).results[0]?.id, "ada-1");
  });

  it("rejects unsafe organizer output and cannot invent types", () => {
    assert.throws(() =>
      validateOrganizerOutput(
        { summary: "", facts: [], related: [], type_check: { ok: true } },
        {
          recordId: "a",
          currentType: "people",
          types: [{ name: "people", description: "", aliases: [], count: 0 }],
          knownIds: new Set(["a"]),
          model: "fake",
          sourceHash: "x",
        },
      ),
    );
    const valid = validateOrganizerOutput(
      {
        summary: "A person",
        facts: [{ key: "name", value: "Ada" }],
        related: [{ id: "missing", type: "organization", reason: "works at" }],
        type_check: { ok: false, suggested_type: "invented", reason: "no" },
        duplicate_of: "missing",
      },
      {
        recordId: "a",
        currentType: "people",
        types: [{ name: "people", description: "", aliases: [], count: 0 }],
        knownIds: new Set(["a"]),
        model: "fake",
        sourceHash: "x",
      },
    );
    assert.equal(valid.organized.related.length, 0);
    assert.equal(valid.organized.typeCheck.suggestedType, undefined);
    assert.equal(valid.duplicateOf, undefined);
  });

  it("keeps fed-in and observed-at times and can filter search by time range", async () => {
    server = await startTestServer();
    await callTool(server.url, server.token, "create_type", {
      name: "briefing",
      description: "A short note",
    });
    await callTool(server.url, server.token, "store_entities", {
      type: "briefing",
      records: [
        {
          id: "old-brief",
          content: "Yesterday the river was high",
          observed_at: "2020-01-01T00:00:00.000Z",
        },
      ],
    });
    const got = await callTool(server.url, server.token, "get_entity", { id: "old-brief" });
    const record = (got.parsed as { record: { fed_at: string; observed_at: string; outdated?: boolean } }).record;
    assert.ok(record.fed_at);
    assert.equal(record.observed_at, "2020-01-01T00:00:00.000Z");
    assert.equal(record.outdated, undefined);

    const stillFound = await callTool(server.url, server.token, "search_entities", {
      query: "river",
      type: "briefing",
    });
    assert.equal((stillFound.parsed as { results: Array<{ id: string }> }).results[0]?.id, "old-brief");

    const ranged = await callTool(server.url, server.token, "search_entities", {
      query: "river",
      type: "briefing",
      from: "2019-01-01T00:00:00.000Z",
      to: "2021-01-01T00:00:00.000Z",
    });
    assert.equal((ranged.parsed as { results: Array<{ id: string }> }).results[0]?.id, "old-brief");

    const outside = await callTool(server.url, server.token, "search_entities", {
      query: "river",
      type: "briefing",
      from: "2024-01-01T00:00:00.000Z",
    });
    assert.equal((outside.parsed as { results: unknown[] }).results.length, 0);
  });

  it("merges duplicate facts by recency and keeps older values as history", async () => {
    server = await startTestServer({ organizer: true });
    await callTool(server.url, server.token, "store_entities", {
      type: "people",
      records: [
        {
          id: "ada-old",
          content: "Ada Lovelace role: clerk mobile 082 555 0101",
          observed_at: "2020-01-01T00:00:00.000Z",
        },
      ],
    });
    await waitForOrganized(server, "ada-old");
    await callTool(server.url, server.token, "store_entities", {
      type: "people",
      records: [
        {
          id: "ada-new",
          content: "Ada Lovelace role: analyst mobile 082 555 0101",
          observed_at: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    await waitForOrganized(server, "ada-new");
    const newest = await callTool(server.url, server.token, "get_entity", { id: "ada-new" });
    const oldest = await callTool(server.url, server.token, "get_entity", { id: "ada-old" });
    type MergeRecord = {
      id: string;
      facts: Array<{ key: string; value: string }>;
      fact_history: Array<{ key: string; value: string; source_id: string }>;
      merged_into: string | null;
    };
    const newestRecord = (newest.parsed as { record: MergeRecord }).record;
    const oldestRecord = (oldest.parsed as { record: MergeRecord }).record;
    assert.equal(newestRecord.id, oldestRecord.id);
    const role = newestRecord.facts.find((fact) => fact.key === "job_title" || fact.key === "role");
    assert.equal(role?.value, "analyst");
    assert.ok(newestRecord.fact_history.some((fact) => (fact.key === "job_title" || fact.key === "role") && fact.value === "clerk"));
    const rawOld = await server.runtime.store.getEntity("ada-old");
    const rawNew = await server.runtime.store.getEntity("ada-new");
    assert.ok(rawOld?.mergedInto || rawNew?.mergedInto);
    assert.equal(rawOld?.content, "Ada Lovelace role: clerk mobile 082 555 0101");
    assert.equal(rawNew?.content, "Ada Lovelace role: analyst mobile 082 555 0101");
  });
});
