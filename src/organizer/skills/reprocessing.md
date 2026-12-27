---
skill: reprocessing
version: 1.0.0
status: active
visibility: internal, operator-only
---

# Reprocessing organized data from the originals (1.0.0)

## 1. Idea

Originals are never changed by organizing. Every organized view, membership and link can
be rebuilt from the originals and their versions. When a skill improves, the operator can
reprocess some or all data with the new skill. Callers keep using the database as usual
while this happens, and they only see the results become cleaner.

## 2. What must exist first

- Original versions: every update keeps the earlier content as a version with its time.
- Membership: a list of which originals (and versions) form each organized entity.
- Identifier index: normalized identifier to original ids, with counts.
- Evidence log: decisions with skill versions and run ids.
- Run records: one record per reprocess run, with its selection, state and progress cursor.

These are internal storage. They follow the same swappable storage interfaces as today
(per-type storage plus a registry), so DynamoDB, SQLite and MongoDB backends can each
implement them.

## 3. Operator commands (CLI, not MCP)

    entities-mcp organizer skills list
    entities-mcp organizer reprocess --type people --dry-run
    entities-mcp organizer reprocess --ids a1,b2,c3 --dry-run
    entities-mcp organizer reprocess --from 2026-12-01 --to 2026-12-27 --type people
    entities-mcp organizer reprocess --skill-version-below people@1.1.0
    entities-mcp organizer reprocess --all --dry-run
    entities-mcp organizer reprocess --run RUN_ID --apply
    entities-mcp organizer reprocess --run RUN_ID --status
    entities-mcp organizer reprocess --run RUN_ID --pause
    entities-mcp organizer reprocess --run RUN_ID --resume
    entities-mcp organizer reprocess --run RUN_ID --cancel
    entities-mcp organizer reprocess --run RUN_ID --rollback

Selection options can be combined. --skill-version-below selects organized results made by
an older version of a skill. Time range uses record time.

## 4. Steps of a run

1. Plan. Resolve the selection to a list of original ids. Include every original that is
   in the same organized entity as a selected one, and every original that shares an
   identifier with a selected one, so groups are re-decided as a whole.
2. Snapshot. Record the current membership and organized views of the affected entities
   as the run's rollback point. Nothing is deleted.
3. Dry run. Process the selected originals in time order with the new skills, writing
   results to a shadow area (separate run id), not to the live organized views. Count
   model calls and estimate days needed under the daily cap.
4. Preview. Report: entities before and after, merges added, merges removed, links added
   and removed, facts changed, uncertain pairs, model calls used, and a sample of changed
   entities with reasons. The operator reads the preview.
5. Apply. Only after --apply for that run id. Build the new membership and views in the
   shadow area, then switch the affected entities to the new results in small batches.
   Each switch is one conditional write per entity, so a reader never sees half a result.
6. Finish. Mark the run done. Keep the rollback point for a set time (default 30 days).

## 5. Undo old merges before re-deciding

Reprocessing does not "unmerge" by editing merged records in place. It ignores old
membership for the selected originals and decides again from the originals:

- Old merges inside the selection are not carried over. If the new skill still finds the
  records the same, they are grouped again. If not, they come out separate.
- Old merges outside the selection stay as they are.
- Rebuilding from originals avoids a stale pre-merge copy after a member was updated.

## 6. Order

Process originals in record time order, oldest first, so each record meets the records
that came before it, as it would have when first fed in. Then run a second pass over
uncertain pairs, because a later record can add evidence that links two earlier ones.

## 7. Budget

- Reprocessing shares the organizer daily cap.
- New and updated records go first. Reprocessing uses only what is left of the day's cap,
  up to a reprocess share set by the operator (default 50 percent).
- Extraction results are cached by content hash and skill version, so a dry run and the
  apply step do not extract the same record twice, and a later run with the same skill
  can reuse them.
- Pairs decided by rules use no model vote.

## 8. Background and interruptions

- A run is split into small jobs on the organizer queue, each with the run id and a range
  of ids.
- Each job writes its results to the shadow area, then marks its range done with a
  conditional write. If a job is repeated (SQS can deliver twice), the second write does
  nothing.
- If the worker stops, the daily cap is reached, or the operator pauses, the run keeps its
  progress and continues later from the last done range.
- Originals are never written by a run, so an interruption cannot lose data.
- Live writes during a run: if a selected original is updated while the run works, it is
  marked dirty and processed again at the end of the run.
- Cancel before apply: drop the shadow results. Cancel during apply: finish the current
  batch, then stop. Rollback returns the affected entities to the snapshot.

## 9. Checks before apply

- Every original in the selection is in exactly one organized entity after the run.
- No original is missing, and no original content changed.
- Every organized entity can be rebuilt from its members.
- The preview shows no merge that breaks a blocking contradiction.
