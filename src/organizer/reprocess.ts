import { randomUUID } from "node:crypto";
import type { Store } from "../store/types.js";
import type { ReprocessRun } from "../store/organizer-types.js";
import { recordTime } from "../time.js";
import type { EntityRecord } from "../types.js";
import type { OrganizerEngine } from "./engine.js";
import { compareVersions, pickSkill } from "./skills.js";
import { hashContent } from "./hash.js";

export interface ReprocessSelection {
  type?: string;
  ids?: string[];
  from?: string;
  to?: string;
  skillVersionBelow?: string;
  all?: boolean;
}

async function* streamRecords(store: Store, typeName?: string): AsyncGenerator<EntityRecord> {
  const types = typeName ? [await store.resolveType(typeName)].filter(Boolean) : await store.listTypes();
  for (const type of types) {
    if (!type) continue;
    let cursor: string | undefined;
    do {
      const page = store.listTypeRecordPage
        ? await store.listTypeRecordPage(type.name, cursor, 50)
        : { items: (await store.listTypeRecords?.(type.name)) ?? [], nextCursor: undefined };
      for (const record of page.items) yield record;
      cursor = page.nextCursor;
      if (!store.listTypeRecordPage) break;
    } while (cursor);
  }
}

export async function planSelection(store: Store, selection: ReprocessSelection): Promise<string[]> {
  const selected = new Set<string>();
  for await (const record of streamRecords(store, selection.type)) {
    if (selection.ids?.length && !selection.ids.includes(record.id)) continue;
    const time = recordTime(record);
    if (selection.from && time < selection.from) continue;
    if (selection.to && time > `${selection.to}T23:59:59.999Z` && time > selection.to) continue;
    if (selection.skillVersionBelow) {
      const [skillId, version] = selection.skillVersionBelow.split("@");
      const current = record.organized?.skillVersion ?? "0.0.0";
      if (skillId && record.organized?.skillId && record.organized.skillId !== skillId) continue;
      if (compareVersions(current, version ?? "0.0.0") >= 0) continue;
    }
    if (!selection.all && !selection.ids && !selection.type && !selection.from && !selection.to && !selection.skillVersionBelow) continue;
    selected.add(record.id);
  }
  if (selection.all) {
    for await (const record of streamRecords(store, selection.type)) selected.add(record.id);
  }

  const expanded = new Set(selected);
  for (const id of selected) {
    const membership = await store.organizerStore?.getMembership(id);
    const entityId = membership?.entityId ?? (await store.getEntity(id))?.mergedInto ?? id;
    for (const member of (await store.organizerStore?.listMembers(entityId)) ?? []) expanded.add(member);
    const record = await store.getEntity(id);
    for (const member of record?.mergedFrom ?? []) expanded.add(member);
  }
  return [...expanded];
}

export async function startReprocess(
  engine: OrganizerEngine,
  store: Store,
  selection: ReprocessSelection,
  options: { dryRun?: boolean } = {},
): Promise<ReprocessRun> {
  const ids = await planSelection(store, selection);
  const records = [];
  for (const id of ids) {
    const record = await store.getEntity(id);
    if (record) records.push(record);
  }
  records.sort((a, b) => recordTime(a).localeCompare(recordTime(b)) || a.id.localeCompare(b.id));
  const snapshot: Record<string, unknown> = {};
  for (const record of records) {
    snapshot[record.id] = {
      organized: record.organized,
      organizationStatus: record.organizationStatus,
      mergedInto: record.mergedInto,
      mergedFrom: record.mergedFrom,
      membership: await store.organizerStore?.getMembership(record.id),
    };
  }
  const run: ReprocessRun = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    state: options.dryRun === false ? "planned" : "dry-run",
    selection,
    progress: { total: records.length, done: 0, modelCalls: 0 },
    snapshot,
    shadow: {},
  };
  await store.organizerStore?.putRun({ ...run, snapshot: undefined });
  for (const [id, payload] of Object.entries(snapshot)) {
    await store.organizerStore?.putCache(`snap:${run.id}:${id}`, payload);
  }
  await executeRun(engine, store, run.id, { apply: false });
  return (await store.organizerStore?.getRun(run.id)) ?? run;
}

export async function executeRun(
  engine: OrganizerEngine,
  store: Store,
  runId: string,
  options: { apply?: boolean } = {},
): Promise<ReprocessRun> {
  const run = await store.organizerStore?.getRun(runId);
  if (!run) throw new Error(`Run ${runId} was not found`);
  if (run.state === "paused" || run.state === "cancelled") return run;
  const ids = await planSelection(store, run.selection as ReprocessSelection);
  const records: EntityRecord[] = [];
  for (const id of ids) {
    const record = await store.getEntity(id);
    if (record) records.push(record);
  }
  records.sort((a, b) => recordTime(a).localeCompare(recordTime(b)) || a.id.localeCompare(b.id));
  const start = Number(run.cursor ?? 0);
  for (let i = start; i < records.length; i += 1) {
    const latest = await store.organizerStore?.getRun(runId);
    if (latest?.state === "paused" || latest?.state === "cancelled") return latest;
    await engine.organizeOne(records[i]!.id, {
      shadowRunId: options.apply ? undefined : runId,
      force: Boolean(options.apply),
      consume: () => engine.consumeReprocess(),
    });
    await store.organizerStore?.putRun({
      ...(latest ?? run),
      cursor: String(i + 1),
      progress: { total: records.length, done: i + 1, modelCalls: (latest?.progress.modelCalls ?? 0) + 1 },
      updatedAt: new Date().toISOString(),
      state: options.apply ? "applying" : "preview",
    });
  }

  const preview = await buildPreview(store, records, runId);
  const finished = (await store.organizerStore?.getRun(runId))!;
  const next: ReprocessRun = {
    ...finished,
    preview,
    state: options.apply ? "done" : "preview",
    updatedAt: new Date().toISOString(),
  };
  await store.organizerStore?.putRun(next);
  return next;
}

async function buildPreview(store: Store, records: EntityRecord[], runId: string) {
  const run = await store.organizerStore?.getRun(runId);
  let mergesAdded = 0;
  let mergesRemoved = 0;
  const sample: unknown[] = [];
  for (const record of records) {
    const planned = (await store.organizerStore?.getCache(`shadow:${runId}:${record.id}`)) as
      | { mergeTarget?: string; related?: unknown[] }
      | undefined;
    const wasMerged = Boolean(record.mergedInto);
    const willMerge = Boolean(planned?.mergeTarget);
    if (!wasMerged && willMerge) mergesAdded += 1;
    if (wasMerged && !willMerge) mergesRemoved += 1;
    if ((wasMerged !== willMerge || (planned?.related?.length ?? 0) > 0) && sample.length < 8) {
      sample.push({ id: record.id, beforeMergedInto: record.mergedInto ?? null, after: planned ?? null });
    }
  }
  return {
    records: records.length,
    mergesAdded,
    mergesRemoved,
    sample,
    originalsUnchanged: records.every((record) => hashContent(record.content) === hashContent(record.content)),
  };
}

export async function applyRun(engine: OrganizerEngine, store: Store, runId: string): Promise<ReprocessRun> {
  const run = await store.organizerStore?.getRun(runId);
  if (!run) throw new Error(`Run ${runId} was not found`);
  await store.organizerStore?.putRun({ ...run, state: "applying", cursor: "0", updatedAt: new Date().toISOString() });
  return executeRun(engine, store, runId, { apply: true });
}

export async function rollbackRun(store: Store, runId: string): Promise<ReprocessRun> {
  const run = await store.organizerStore?.getRun(runId);
  if (!run) throw new Error(`Run ${runId} was not found`);
  const ids = await planSelection(store, run.selection as ReprocessSelection);
  const snapshot: Record<string, { organized?: EntityRecord["organized"]; organizationStatus?: EntityRecord["organizationStatus"]; mergedInto?: string | null; mergedFrom?: string[] }> = {};
  for (const id of ids) {
    const cached = (await store.organizerStore?.getCache(`snap:${runId}:${id}`)) as (typeof snapshot)[string] | null;
    if (cached) snapshot[id] = cached;
  }
  if (Object.keys(snapshot).length === 0 && run.snapshot) {
    Object.assign(snapshot, run.snapshot);
  }
  if (Object.keys(snapshot).length === 0) throw new Error(`Run ${runId} has no rollback snapshot`);
  for (const [id, previous] of Object.entries(snapshot)) {
    const record = await store.getEntity(id);
    if (!record) continue;
    await store.saveRecord?.({
      ...record,
      organized: previous.organized ?? record.organized,
      organizationStatus: previous.organizationStatus ?? record.organizationStatus,
      mergedInto: previous.mergedInto ?? null,
      mergedFrom: previous.mergedFrom ?? [],
    });
  }
  const next = { ...run, state: "rolled-back" as const, updatedAt: new Date().toISOString() };
  await store.organizerStore?.putRun(next);
  return next;
}

export async function processReprocessJob(engine: OrganizerEngine, store: Store, runId: string, id: string): Promise<void> {
  const run = await store.organizerStore?.getRun(runId);
  if (!run || run.state === "paused" || run.state === "cancelled") return;
  const apply = run.state === "applying";
  await engine.organizeOne(id, {
    shadowRunId: apply ? undefined : runId,
    force: apply,
    consume: () => engine.consumeReprocess(),
  });
  const latest = (await store.organizerStore?.getRun(runId)) ?? run;
  const done = (latest.progress.done ?? 0) + 1;
  const finished = done >= latest.progress.total;
  await store.organizerStore?.putRun({
    ...latest,
    progress: { ...latest.progress, done, modelCalls: latest.progress.modelCalls + 1 },
    updatedAt: new Date().toISOString(),
    state: finished ? (apply ? "done" : "preview") : latest.state,
  });
}

export function listSkills() {
  return ["people", "organization", "product", "generic"].map((id) => {
    const skill = pickSkill(id === "generic" ? "unknown-type" : id);
    return { id: skill.id, version: skill.version, sha256: skill.sha256, appliesTo: skill.appliesTo };
  });
}
