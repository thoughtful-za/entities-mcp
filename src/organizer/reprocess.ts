import { randomUUID } from "node:crypto";
import type { Store } from "../store/types.js";
import type { Membership, ReprocessRun } from "../store/organizer-types.js";
import { organizerTime, recordTime } from "../time.js";
import type { EntityRecord } from "../types.js";
import type { OrganizerEngine } from "./engine.js";
import { compareVersions, pickSkill } from "./skills.js";
import { hashContent } from "./hash.js";
import { extractRecord, identifierEntries } from "./extract.js";

export interface ReprocessSelection {
  type?: string;
  ids?: string[];
  from?: string;
  to?: string;
  skillVersionBelow?: string;
  all?: boolean;
}

interface SnapshotEntry {
  organized?: EntityRecord["organized"] | null;
  organizationStatus?: EntityRecord["organizationStatus"];
  mergedInto?: string | null;
  mergedFrom?: string[];
  membership?: Membership | null;
  contentHash?: string;
}

const REPROCESS_PAGE_SIZE = 200;

async function* streamRecords(store: Store, typeName?: string): AsyncGenerator<EntityRecord> {
  const types = typeName ? [await store.resolveType(typeName)].filter(Boolean) : await store.listTypes();
  for (const type of types) {
    if (!type) continue;
    let cursor: string | undefined;
    do {
      const page = store.listTypeRecordPage
        ? await store.listTypeRecordPage(type.name, cursor, REPROCESS_PAGE_SIZE)
        : { items: (await store.listTypeRecords?.(type.name)) ?? [], nextCursor: undefined };
      for (const record of page.items) yield record;
      cursor = page.nextCursor;
      if (!store.listTypeRecordPage) break;
    } while (cursor);
  }
}

function matchesSelection(record: EntityRecord, selection: ReprocessSelection, typeName?: string): boolean {
  if (typeName && record.type !== typeName) return false;
  const time = recordTime(record);
  if (selection.from && time < selection.from) return false;
  if (selection.to && time > `${selection.to}T23:59:59.999Z` && time > selection.to) return false;
  if (selection.skillVersionBelow) {
    const [skillId, version] = selection.skillVersionBelow.split("@");
    const current = record.organized?.skillVersion ?? "0.0.0";
    if (skillId && record.organized?.skillId && record.organized.skillId !== skillId) return false;
    if (compareVersions(current, version ?? "0.0.0") >= 0) return false;
  }
  if (!selection.all && !selection.ids && !selection.type && !selection.from && !selection.to && !selection.skillVersionBelow) return false;
  return true;
}

export async function planSelection(
  store: Store,
  selection: ReprocessSelection,
  onProgress?: (scanned: number, selected: number) => void,
): Promise<string[]> {
  const selected = new Set<string>();
  const resolvedType = selection.type ? (await store.resolveType(selection.type))?.name : undefined;
  if (selection.type && !resolvedType) return [];
  if (selection.ids?.length) {
    for (const id of selection.ids) {
      const record = await store.getEntity(id);
      if (!record) continue;
      if (!matchesSelection(record, selection, resolvedType)) continue;
      selected.add(record.id);
    }
    onProgress?.(selection.ids.length, selected.size);
  } else {
    let scanned = 0;
    for await (const record of streamRecords(store, selection.type)) {
      scanned += 1;
      if (matchesSelection(record, selection, resolvedType)) selected.add(record.id);
      if (scanned === 1 || scanned % REPROCESS_PAGE_SIZE === 0) onProgress?.(scanned, selected.size);
    }
    if (selection.all) {
      for await (const record of streamRecords(store, selection.type)) selected.add(record.id);
    }
    onProgress?.(scanned, selected.size);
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

async function snapshotIdsFor(store: Store, run: ReprocessRun): Promise<string[]> {
  if (run.snapshotIds?.length) return run.snapshotIds;
  const ids: string[] = [];
  const selection = run.selection as ReprocessSelection;
  const planned = await planSelection(store, selection);
  for (const id of planned) {
    const cached = await store.organizerStore?.getCache(`snap:${run.id}:${id}`);
    if (cached) ids.push(id);
  }
  return ids.length > 0 ? ids : planned;
}

async function loadSnapshot(store: Store, run: ReprocessRun): Promise<Record<string, SnapshotEntry>> {
  const snapshot: Record<string, SnapshotEntry> = {};
  const ids = await snapshotIdsFor(store, run);
  for (const id of ids) {
    const cached = (await store.organizerStore?.getCache(`snap:${run.id}:${id}`)) as SnapshotEntry | null;
    if (cached) snapshot[id] = cached;
  }
  if (Object.keys(snapshot).length === 0 && run.snapshot && typeof run.snapshot === "object") {
    Object.assign(snapshot, run.snapshot);
  }
  return snapshot;
}

async function withRunLock<T>(store: Store, runId: string, work: () => Promise<T>): Promise<T> {
  const owner = randomUUID();
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await store.organizerStore?.tryLock(`RUNPROGRESS#${runId}`, owner, 15000)) {
      try {
        return await work();
      } finally {
        await store.organizerStore?.unlock(`RUNPROGRESS#${runId}`, owner);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return work();
}

export async function startReprocess(
  engine: OrganizerEngine,
  store: Store,
  selection: ReprocessSelection,
  options: { dryRun?: boolean; background?: boolean; onProgress?: (scanned: number, selected: number) => void } = {},
): Promise<ReprocessRun> {
  const ids = await planSelection(store, selection, options.onProgress);
  const records = [];
  for (const id of ids) {
    const record = await store.getEntity(id);
    if (record) records.push(record);
  }
  records.sort((a, b) => recordTime(a).localeCompare(recordTime(b)) || a.id.localeCompare(b.id));
  const snapshot: Record<string, SnapshotEntry> = {};
  for (const record of records) {
    snapshot[record.id] = {
      organized: record.organized ?? null,
      organizationStatus: record.organizationStatus,
      mergedInto: record.mergedInto ?? null,
      mergedFrom: record.mergedFrom ?? [],
      membership: (await store.organizerStore?.getMembership(record.id)) ?? null,
      contentHash: hashContent(record.content),
    };
  }
  const run: ReprocessRun = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    state: options.dryRun === false ? "planned" : "dry-run",
    mode: "preview",
    selection,
    progress: { total: records.length, done: 0, modelCalls: 0 },
    snapshot,
    snapshotIds: records.map((record) => record.id),
    shadow: {},
  };
  await store.organizerStore?.putRun({ ...run, snapshot: undefined });
  for (const [id, payload] of Object.entries(snapshot)) {
    await store.organizerStore?.putCache(`snap:${run.id}:${id}`, payload);
  }
  if (options.background) {
    await engine.enqueueReprocess(run.id, run.snapshotIds ?? []);
    return (await store.organizerStore?.getRun(run.id)) ?? run;
  }
  await executeRun(engine, store, run.id, { apply: false });
  return (await store.organizerStore?.getRun(run.id)) ?? run;
}

export async function executeRun(
  engine: OrganizerEngine,
  store: Store,
  runId: string,
  options: { apply?: boolean; remainingTimeMs?: () => number; minRemainingMs?: number } = {},
): Promise<ReprocessRun> {
  const run = await store.organizerStore?.getRun(runId);
  if (!run) throw new Error(`Run ${runId} was not found`);
  if (run.state === "paused" || run.state === "cancelled") return run;
  const snapshot = await loadSnapshot(store, run);
  const records: EntityRecord[] = [];
  for (const id of Object.keys(snapshot).length ? Object.keys(snapshot) : await snapshotIdsFor(store, run)) {
    const record = await store.getEntity(id);
    if (record) records.push(record);
  }
  records.sort((a, b) => recordTime(a).localeCompare(recordTime(b)) || a.id.localeCompare(b.id));
  const apply = Boolean(options.apply || run.mode === "apply" || run.state === "applying");
  const start = Number(run.cursor ?? 0);
  for (let i = start; i < records.length; i += 1) {
    const remaining = options.remainingTimeMs?.();
    if (remaining !== undefined && remaining < (options.minRemainingMs ?? 20000)) {
      const pausedForTime = {
        ...((await store.organizerStore?.getRun(runId)) ?? run),
        cursor: String(i),
        state: apply ? ("applying" as const) : ("dry-run" as const),
        updatedAt: new Date().toISOString(),
      };
      await store.organizerStore?.putRun(pausedForTime);
      return pausedForTime;
    }
    const latest = await store.organizerStore?.getRun(runId);
    if (latest?.state === "paused" || latest?.state === "cancelled") return latest;
    const result = apply
      ? await engine.applyShadowPlan(records[i]!.id, runId)
      : await engine.organizeOne(records[i]!.id, {
          shadowRunId: runId,
          consume: () => engine.consumeReprocess(),
        });
    if (result === "backlogged") {
      const paused = {
        ...(latest ?? run),
        cursor: String(i),
        progress: { total: records.length, done: i, modelCalls: latest?.progress.modelCalls ?? 0 },
        updatedAt: new Date().toISOString(),
        state: "paused" as const,
      };
      await store.organizerStore?.putRun(paused);
      return paused;
    }
    await store.organizerStore?.putRun({
      ...(latest ?? run),
      cursor: String(i + 1),
      progress: { total: records.length, done: i + 1, modelCalls: (latest?.progress.modelCalls ?? 0) + 1 },
      updatedAt: new Date().toISOString(),
      state: apply ? "applying" : "dry-run",
    });
  }

  const preview = await buildPreview(store, records, runId, snapshot);
  const finished = (await store.organizerStore?.getRun(runId))!;
  const next: ReprocessRun = {
    ...finished,
    preview,
    state: apply ? "done" : "preview",
    updatedAt: new Date().toISOString(),
  };
  await store.organizerStore?.putRun(next);
  return next;
}

async function buildPreview(store: Store, records: EntityRecord[], runId: string, snapshot: Record<string, SnapshotEntry>) {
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
  const originalsUnchanged = (
    await Promise.all(
      records.map(async (record) => {
        const current = await store.getEntity(record.id);
        const expected = snapshot[record.id]?.contentHash;
        return Boolean(current && expected && hashContent(current.content) === expected);
      }),
    )
  ).every(Boolean);
  return {
    records: records.length,
    mergesAdded,
    mergesRemoved,
    sample,
    originalsUnchanged,
  };
}

export async function applyRun(
  engine: OrganizerEngine,
  store: Store,
  runId: string,
  options: { background?: boolean } = {},
): Promise<ReprocessRun> {
  const run = await store.organizerStore?.getRun(runId);
  if (!run) throw new Error(`Run ${runId} was not found`);
  await store.organizerStore?.putRun({
    ...run,
    state: "applying",
    mode: "apply",
    cursor: "0",
    progress: { total: run.progress.total, done: 0, modelCalls: 0 },
    updatedAt: new Date().toISOString(),
  });
  if (options.background) {
    const ids = run.snapshotIds ?? Object.keys(await loadSnapshot(store, run));
    await engine.enqueueReprocess(runId, ids);
    return (await store.organizerStore?.getRun(runId)) ?? run;
  }
  return executeRun(engine, store, runId, { apply: true });
}

export async function rollbackRun(store: Store, runId: string): Promise<ReprocessRun> {
  const run = await store.organizerStore?.getRun(runId);
  if (!run) throw new Error(`Run ${runId} was not found`);
  const snapshot = await loadSnapshot(store, run);
  if (Object.keys(snapshot).length === 0) throw new Error(`Run ${runId} has no rollback snapshot`);
  for (const [id, previous] of Object.entries(snapshot)) {
    const record = await store.getEntity(id);
    if (!record) continue;
    await store.saveRecord?.({
      ...record,
      organized: previous.organized ?? null,
      organizationStatus: previous.organizationStatus ?? record.organizationStatus,
      mergedInto: previous.mergedInto ?? null,
      mergedFrom: previous.mergedFrom ?? [],
    });
    if (previous.membership) await store.organizerStore?.setMembership(previous.membership);
    else await store.organizerStore?.clearMembership(id);
    const skillId = previous.organized?.skillId ?? record.type;
    const extracted = extractRecord({
      id: record.id,
      type: record.type,
      content: record.content,
      source: record.createdBy,
      recordTime: organizerTime(record),
      fedAt: record.fedAt ?? record.createdAt,
      skillId,
    });
    const entityId = previous.membership?.entityId ?? previous.mergedInto ?? id;
    await store.organizerStore?.putIdentifiers(id, entityId, identifierEntries(extracted));
  }
  const next = { ...run, state: "rolled-back" as const, updatedAt: new Date().toISOString() };
  await store.organizerStore?.putRun(next);
  return next;
}

export async function processReprocessJob(engine: OrganizerEngine, store: Store, runId: string, id: string): Promise<void> {
  const run = await store.organizerStore?.getRun(runId);
  if (!run || run.state === "paused" || run.state === "cancelled") return;
  const apply = run.state === "applying" || run.mode === "apply";
  const result = apply
    ? await engine.applyShadowPlan(id, runId)
    : await engine.organizeOne(id, {
        shadowRunId: runId,
        consume: () => engine.consumeReprocess(),
      });
  if (result === "backlogged") {
    await store.organizerStore?.putRun({
      ...run,
      state: "paused",
      updatedAt: new Date().toISOString(),
    });
    return;
  }
  await withRunLock(store, runId, async () => {
    const latest = (await store.organizerStore?.getRun(runId)) ?? run;
    if (latest.state === "paused" || latest.state === "cancelled") return;
    const already = await store.organizerStore?.getCache(`reprocess-done:${runId}:${id}`);
    if (already) return;
    await store.organizerStore?.putCache(`reprocess-done:${runId}:${id}`, true);
    const done = (latest.progress.done ?? 0) + 1;
    const finished = done >= latest.progress.total;
    let preview = latest.preview;
    if (finished && !apply) {
      const snapshot = await loadSnapshot(store, latest);
      const records: EntityRecord[] = [];
      for (const snapshotId of Object.keys(snapshot)) {
        const record = await store.getEntity(snapshotId);
        if (record) records.push(record);
      }
      preview = await buildPreview(store, records, runId, snapshot);
    }
    await store.organizerStore?.putRun({
      ...latest,
      preview,
      progress: { ...latest.progress, done, modelCalls: latest.progress.modelCalls + 1 },
      updatedAt: new Date().toISOString(),
      state: finished ? (apply ? "done" : "preview") : latest.state,
    });
  });
}

export function listSkills() {
  return ["people", "organization", "product", "generic"].map((id) => {
    const skill = pickSkill(id === "generic" ? "unknown-type" : id);
    return { id: skill.id, version: skill.version, sha256: skill.sha256, appliesTo: skill.appliesTo };
  });
}
