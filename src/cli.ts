#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { generateAccessKey, hashKey } from "./auth.js";
import { loadConfig } from "./config.js";
import { isValidTypeName, normalizeTypeName } from "./normalize.js";
import { createStore } from "./store/index.js";
import { createOrganizer } from "./organizer/index.js";
import { applyRun, executeRun, listSkills, rollbackRun, startReprocess } from "./organizer/reprocess.js";
import { runWithSearchDeadline } from "./store/opensearch-deadline.js";
import { TypeReviewService } from "./type-review.js";

function usage(): never {
  console.error(`Usage:
  entities-mcp keys issue --name <client> [--no-rate-limit]
  entities-mcp keys list
  entities-mcp keys revoke --name <client>
  entities-mcp keys rate-limit --name <client> --off|--on
  entities-mcp types seed --file <path>
  entities-mcp types seed --name <type> [--description <text>] [--alias <alias>]
  entities-mcp types list
  entities-mcp types requests list
  entities-mcp types requests approve --id <id>
  entities-mcp types requests reject --id <id> --reason <text>
  entities-mcp index rebuild [--type <type>]
  entities-mcp organizer status
  entities-mcp organizer rerun [--id <id>]
  entities-mcp organizer skills list
  entities-mcp organizer backlog drain
  entities-mcp organizer backlog recover-failed [--scan]
  entities-mcp organizer index backfill [--resume] [--fresh] [--concurrency <n>] [--remote] [--worker <name>]
  entities-mcp organizer reprocess [--type <type>] [--ids a,b] [--from <time>] [--to <time>] [--skill-version-below skill@version] [--all] [--dry-run]
  entities-mcp organizer reprocess --run <id> --apply|--status|--pause|--resume|--cancel|--rollback
`);
  process.exit(1);
}

function arg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function args(flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < process.argv.length; i += 1) {
    if (process.argv[i] === flag && process.argv[i + 1]) values.push(process.argv[i + 1]);
  }
  return values;
}

async function main() {
  const [, , group, action] = process.argv;
  if (!group || !action) usage();

  const config = loadConfig();
  const store = await createStore(config);

  try {
    await runWithSearchDeadline(config.opensearchWorkerDeadlineMs, async () => {
      await runCli(store, config, group, action);
    });
  } finally {
    await store.close();
  }
}

async function runCli(
  store: Awaited<ReturnType<typeof createStore>>,
  config: ReturnType<typeof loadConfig>,
  group: string,
  action: string,
): Promise<void> {
    if (group === "keys" && action === "issue") {
      const name = arg("--name");
      if (!name) usage();
      const existing = (await store.listKeys()).find((key) => key.name === name && !key.revokedAt);
      if (existing) {
        throw new Error(`An active key named "${name}" already exists. Revoke it first.`);
      }
      const token = generateAccessKey();
      const noRateLimit = hasFlag("--no-rate-limit");
      await store.putKey({
        name,
        hash: hashKey(token),
        createdAt: new Date().toISOString(),
        revokedAt: null,
        noRateLimit,
      });
      console.log(`Issued key for ${name}`);
      if (noRateLimit) console.log("Rate limit is off for this key.");
      console.log("Store this token now. It will not be shown again.");
      console.log(token);
      return;
    }

    if (group === "keys" && action === "list") {
      const keys = await store.listKeys();
      if (keys.length === 0) {
        console.log("No keys");
        return;
      }
      for (const key of keys) {
        const state = key.revokedAt ? `revoked ${key.revokedAt}` : "active";
        const rateLimit = key.noRateLimit ? "rate-limit off" : "rate-limit on";
        console.log(`${key.name}\t${state}\tcreated ${key.createdAt}\t${rateLimit}`);
      }
      return;
    }

    if (group === "keys" && action === "revoke") {
      const name = arg("--name");
      if (!name) usage();
      const revoked = await store.revokeKey(name);
      if (!revoked) throw new Error(`No active key named "${name}"`);
      console.log(`Revoked key ${name}`);
      return;
    }

    if (group === "keys" && action === "rate-limit") {
      const name = arg("--name");
      const off = hasFlag("--off");
      const on = hasFlag("--on");
      if (!name || off === on) usage();
      const updated = await store.setKeyNoRateLimit(name, off);
      if (!updated) throw new Error(`No active key named "${name}"`);
      console.log(off ? `Rate limit is off for key ${name}` : `Rate limit is on for key ${name}`);
      return;
    }

    if (group === "types" && action === "list") {
      const types = await store.listTypes();
      if (types.length === 0) {
        console.log("No types");
        return;
      }
      for (const type of types) {
        const aliases = type.aliases.length ? ` aliases=${type.aliases.join(",")}` : "";
        console.log(`${type.name}\tcount=${type.count}${aliases}\t${type.description}`);
      }
      return;
    }

    if (group === "types" && action === "requests") {
      const sub = process.argv[4];
      if (sub === "list") {
        const requests = await store.listTypeRequests();
        if (requests.length === 0) {
          console.log("No type requests");
          return;
        }
        for (const request of requests) {
          const extra = request.state === "rejected" ? `\t${request.rejectCode}\t${request.rejectReason}` : "";
          console.log(`${request.id}\t${request.kind}\t${request.state}\t${request.name}${extra}`);
        }
        return;
      }
      const review = new TypeReviewService(store, config);
      if (sub === "approve") {
        const id = arg("--id");
        if (!id) usage();
        const approved = await review.operatorApprove(id);
        if (approved.state === "pending") throw new Error(`Type request ${id} is still pending`);
        console.log(`Approved ${approved.kind} request ${approved.id} for ${approved.name}`);
        return;
      }
      if (sub === "reject") {
        const id = arg("--id");
        const reason = arg("--reason");
        if (!id || !reason) usage();
        const rejected = await review.operatorReject(id, reason);
        if (rejected.state === "pending") throw new Error(`Type request ${id} is still pending`);
        console.log(`Rejected ${rejected.kind} request ${rejected.id} for ${rejected.name}`);
        return;
      }
      usage();
    }

    if (group === "organizer" && action === "status") {
      const organizer = createOrganizer(store, config);
      if (!organizer) {
        console.log("Organizer is off");
        return;
      }
      console.log(JSON.stringify(await organizer.status(), null, 2));
      return;
    }

    if (group === "organizer" && action === "rerun") {
      const organizer = createOrganizer(store, config);
      if (!organizer) throw new Error("Organizer is off");
      const count = await organizer.rerun(arg("--id"));
      if (!config.organizerQueueUrl) await organizer.processQueue();
      console.log(`Queued ${count} record(s) for organization`);
      return;
    }

    if (group === "organizer" && action === "index") {
      const organizer = createOrganizer(store, config);
      if (!organizer) throw new Error("Organizer is off");
      if (arg("--worker")) process.env.ORGANIZER_WORKER_FUNCTION = arg("--worker");
      const concurrency = arg("--concurrency") ? Number(arg("--concurrency")) : undefined;
      if (concurrency !== undefined && (!Number.isFinite(concurrency) || concurrency < 1)) {
        throw new Error("--concurrency must be a positive number");
      }
      if (hasFlag("--remote")) {
        const worker = arg("--worker") ?? process.env.ORGANIZER_WORKER_FUNCTION;
        if (!worker) throw new Error("Set --worker or ORGANIZER_WORKER_FUNCTION for --remote backfill");
        await organizer.enqueueBackfill({ concurrency, fresh: hasFlag("--fresh"), worker });
        console.log(`Invoked worker ${worker} for identifier index backfill`);
        return;
      }
      const count = await organizer.backfillIndex({
        resume: !hasFlag("--fresh"),
        fresh: hasFlag("--fresh"),
        concurrency,
        onProgress: (done, id) => {
          if (done === 1 || done % 100 === 0) console.log(`Backfilled ${done} record(s), last ${id}`);
        },
      });
      console.log(`Backfilled identifier index for ${count} record(s)`);
      return;
    }

    if (group === "organizer" && action === "skills") {
      console.log(JSON.stringify(listSkills(), null, 2));
      return;
    }

    if (group === "organizer" && action === "backlog") {
      const organizer = createOrganizer(store, config);
      if (!organizer) throw new Error("Organizer is off");
      const backlogAction = process.argv[4];
      if (backlogAction === "recover-failed") {
        const count = await organizer.recoverFailed({ scan: hasFlag("--scan") });
        console.log(`Recovered ${count} record(s) into the organizer backlog`);
        return;
      }
      const drained = await organizer.drainBacklog();
      console.log(`Drained ${drained} backlog record(s)`);
      return;
    }

    if (group === "organizer" && action === "reprocess") {
      const organizer = createOrganizer(store, config);
      if (!organizer) throw new Error("Organizer is off");
      if (arg("--worker")) process.env.ORGANIZER_WORKER_FUNCTION = arg("--worker");
      const runId = arg("--run");
      if (runId && hasFlag("--status")) {
        console.log(JSON.stringify(await store.organizerStore?.getRun(runId), null, 2));
        return;
      }
      if (runId && hasFlag("--pause")) {
        const run = await store.organizerStore?.getRun(runId);
        if (!run) throw new Error(`Run ${runId} was not found`);
        await store.organizerStore?.putRun({ ...run, state: "paused", updatedAt: new Date().toISOString() });
        await store.organizerStore?.removeActiveChain(`reprocess#${runId}`);
        console.log(`Paused run ${runId}`);
        return;
      }
      if (runId && hasFlag("--resume")) {
        const existing = await store.organizerStore?.getRun(runId);
        if (!existing) throw new Error(`Run ${runId} was not found`);
        const resumeState = existing.mode === "apply" || existing.state === "applying" ? "applying" : "dry-run";
        await store.organizerStore?.putRun({ ...existing, state: resumeState, updatedAt: new Date().toISOString() });
        if (arg("--worker") || process.env.ORGANIZER_WORKER_FUNCTION) {
          await organizer.enqueueReprocess(runId, existing.snapshotIds ?? [], arg("--worker"));
          console.log(JSON.stringify({ runId, state: "invoked" }, null, 2));
          return;
        }
        const run = await executeRun(organizer, store, runId, { apply: resumeState === "applying" });
        console.log(JSON.stringify(run, null, 2));
        return;
      }
      if (runId && hasFlag("--cancel")) {
        const run = await store.organizerStore?.getRun(runId);
        if (!run) throw new Error(`Run ${runId} was not found`);
        await store.organizerStore?.putRun({ ...run, state: "cancelled", updatedAt: new Date().toISOString() });
        await store.organizerStore?.removeActiveChain(`reprocess#${runId}`);
        console.log(`Cancelled run ${runId}`);
        return;
      }
      if (runId && hasFlag("--rollback")) {
        console.log(JSON.stringify(await rollbackRun(store, runId), null, 2));
        return;
      }
      if (runId && hasFlag("--apply")) {
        console.log(JSON.stringify(await applyRun(organizer, store, runId, { background: Boolean(arg("--worker") || process.env.ORGANIZER_WORKER_FUNCTION) }), null, 2));
        return;
      }
      const ids = arg("--ids")?.split(",").map((item) => item.trim()).filter(Boolean);
      const run = await startReprocess(
        organizer,
        store,
        {
          type: arg("--type"),
          ids,
          from: arg("--from"),
          to: arg("--to"),
          skillVersionBelow: arg("--skill-version-below"),
          all: hasFlag("--all"),
        },
        {
          dryRun: true,
          background: Boolean(arg("--worker") || process.env.ORGANIZER_WORKER_FUNCTION),
          onProgress: (scanned, selected) => {
            console.log(`Selected ${selected} of ${scanned} scanned record(s)`);
          },
        },
      );
      console.log(JSON.stringify({ runId: run.id, state: run.state, preview: run.preview, progress: run.progress }, null, 2));
      return;
    }

    if (group === "index" && action === "rebuild") {
      if (!store.rebuildIndex) throw new Error("This store cannot rebuild a search index");
      const result = await store.rebuildIndex(arg("--type"));
      console.log(`Rebuilt indexes for: ${result.rebuilt.join(", ") || "(none)"}`);
      return;
    }

    if (group === "types" && action === "seed") {
      const file = arg("--file");
      const seeds: Array<{ name: string; description?: string; aliases?: string[] }> = [];
      if (file) {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
        if (!Array.isArray(parsed)) throw new Error("Seed file must be a JSON array");
        for (const item of parsed) {
          if (!item || typeof item !== "object" || typeof (item as { name?: unknown }).name !== "string") {
            throw new Error("Each seed entry must include a name");
          }
          seeds.push(item as { name: string; description?: string; aliases?: string[] });
        }
      } else {
        const name = arg("--name");
        if (!name) usage();
        seeds.push({
          name,
          description: arg("--description"),
          aliases: args("--alias"),
        });
      }

      for (const seed of seeds) {
        const name = normalizeTypeName(seed.name);
        if (!isValidTypeName(name)) throw new Error(`Invalid type name: ${seed.name}`);
        const aliases = (seed.aliases ?? []).map((alias) => normalizeTypeName(alias));
        const existing = await store.resolveType(name);
        if (existing) {
          console.log(`Type ${name} already exists`);
          continue;
        }
        await store.createType({ name, description: seed.description, aliases });
        console.log(`Seeded type ${name}`);
      }
      return;
    }

    usage();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "CLI failed");
  process.exit(1);
});
