# Organizer

The organizer is internal. Callers still store, update, search, get and ask. They do not see skills, evidence, votes or reprocessing jobs.

## Skills

Versioned skills ship in `src/organizer/skills` and are copied into the Lambda zip:

- `shared-spec.md`
- `people.md`
- `organization.md`
- `product.md`
- `generic.md` fallback
- `reprocessing.md`

Each organized result stores the skill id, skill version, spec version and skill hash internally.

## Matching

Code extracts phones, emails, URLs, ID numbers, registration numbers, barcodes and SKUs, then looks those values up in an identifier index. Candidate lookup does not scan every record.

A shared personal mobile can mean the same person. A shared company landline creates a related link. A shared birthday alone is noise. A shared mobile with a clearly different name goes to the panel and does not auto-merge.

When the rules are unsure, the panel votes. A merge needs a majority. Unresolved pairs stay separate with an internal possible-duplicate link.

## Originals and updates

Organizing never changes original content. An update writes the previous content as a version and rebuilds the organized view from every member original. The time of a record's content is the `observed_at` supplied with that content, otherwise the time that content was fed. If an update supplies `observed_at`, that value is stored. If content changes and `observed_at` is omitted, `observed_at` is cleared and `fed_at` is set to now, so the new content counts as fed now. The previous version keeps its own `observed_at`. If content is not changed, for example a type-only update, both `fed_at` and `observed_at` stay as they were. Multi-value facts are united. Older values stay in fact history.

## Daily budget and backlog

`ORGANIZER_DAILY_LIMIT` counts model calls. When the day's budget is gone, leftover records stay `pending` in a durable backlog. They are not marked failed, they do not burn SQS retries, and they are not left only in SQS.

The worker drains the backlog on later invocations. Drain claims each backlog item before processing it, then keeps a single continuation wake-up. A dedicated non-reentrant claim allows at most one outstanding drain wake-up across Lambda instances. When a drain job starts, it releases that claim so it can schedule exactly one successor. If the daily budget is exhausted, the wake-up is delayed and never scheduled with delay 0. The delay stays within the SQS 15 minute maximum. The backlog itself lives in organizer storage, so a redeploy does not lose it.

If no new records arrive, the delayed drain job is what wakes the worker the next day. If that ping is lost, create an EventBridge Scheduler schedule that invokes the worker every 15 minutes with `{"kind":"organizer-drain"}`. The runtime role is not assumed to create that schedule.

Operator commands:

```bash
entities-mcp organizer status
entities-mcp organizer backlog drain
entities-mcp organizer backlog recover-failed
entities-mcp organizer backlog recover-failed --scan
```

`recover-failed` puts previously failed records back into the backlog from a small failed-id index. It skips records that are already queued, leaves pending records alone, and does not drain the backlog. If search is warming up, it retries the status write and still queues the record. Use `--scan` only when older failed records are missing from that index.

## Reprocessing

```bash
entities-mcp organizer skills list
entities-mcp organizer reprocess --type people --dry-run
entities-mcp organizer reprocess --ids a1,b2 --dry-run
entities-mcp organizer reprocess --from 2026-12-01 --to 2026-12-27 --type people
entities-mcp organizer reprocess --skill-version-below people@1.1.0
entities-mcp organizer reprocess --all --dry-run
entities-mcp organizer reprocess --run RUN_ID --apply
entities-mcp organizer reprocess --run RUN_ID --status
entities-mcp organizer reprocess --run RUN_ID --pause
entities-mcp organizer reprocess --run RUN_ID --resume
entities-mcp organizer reprocess --run RUN_ID --cancel
entities-mcp organizer reprocess --run RUN_ID --rollback
```

Dry-run writes a preview and does not change live organized views or the live backlog. Apply follows that preview, including merges the preview removes. When `--worker` or `ORGANIZER_WORKER_FUNCTION` is set, the CLI invokes the worker Lambda directly for background reprocess instead of putting those jobs on the organizer queue. Rollback restores the snapshot memberships, identifier links and organized views.

## Environment variables

| Name | Default | Purpose |
| --- | --- | --- |
| `ORGANIZER_PANEL_MODELS` | empty | Comma-separated panel models. Empty means the primary organizer model is the only voter. |
| `ORGANIZER_PANEL_TIEBREAK` | empty | Optional tie-break model from another family. |
| `ORGANIZER_PANEL_SHARE` | `0.2` | Share of the daily cap reserved for panel votes. |
| `ORGANIZER_REPROCESS_SHARE` | `0.5` | Share of leftover daily cap that reprocessing may use. |
| `ORGANIZER_BACKLOG_DRAIN` | `20` | How many backlog records one drain pass attempts. |
| `ORGANIZER_SKILLS_DIR` | empty | Optional directory of operator skill files. |

## Runtime resources

On DynamoDB the runtime creates `{RESOURCE_PREFIX}-organizer` if it does not exist. The table name must stay under the existing `wise-entities*` create permission. No new IAM rights are required. SQS delayed drain jobs use the existing organizer queue.

## Deploy

1. Build with `npm run build:lambda`. The zip includes `skills/`.
2. Deploy the API and worker as today.
3. Existing records keep working. Run `entities-mcp organizer index backfill` so records organized by the old code enter the identifier index. Use `--concurrency` to set parallel writes, or `--remote --worker wise-entities-worker` to invoke the worker Lambda directly. Each slice continues by invoking the same function again, within the Lambda time budget, and does not spend model calls.
4. Leave the existing SQS jobs in place. Old messages with only `id` and `attempt` are still valid. Already organized records are indexed and skipped.
5. Run `entities-mcp organizer reprocess --all --dry-run` and then `--apply` when you want the new skills to rebuild organized views.
6. If older records were marked failed because the daily limit was hit, run `entities-mcp organizer backlog recover-failed`. Use `--scan` once if those failures predate the failed-id index.
7. If the delayed drain ping is not enough, create a Scheduler schedule that invokes the worker with `{"kind":"organizer-drain"}` every 15 minutes.
