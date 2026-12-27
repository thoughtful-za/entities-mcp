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
  throw new Error(`Record ${id} was not organised`);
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

  it("organises records in the background and keeps the original content", async () => {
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

    const organised = await waitForOrganized(server, "ada-1");
    const record = (organised.parsed as { record: { content: string; original_content: string; summary: string; organization_status: string; model: string } }).record;
    assert.equal(record.organization_status, "organized");
    assert.equal(record.content, "Ada Lovelace works with Analytical Engine Co");
    assert.equal(record.original_content, "Ada Lovelace works with Analytical Engine Co");
    assert.ok(record.summary);
    assert.equal(record.model, "fake-organizer");

    const search = await callTool(server.url, server.token, "search_entities", { query: "Lovelace", type: "people" });
    assert.equal((search.parsed as { results: Array<{ id: string }> }).results[0]?.id, "ada-1");
  });

  it("rejects unsafe organiser output and cannot invent types", () => {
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
});
