import type { SQSEvent, SQSBatchResponse, SQSRecord } from "aws-lambda";
import { loadConfig, type AppConfig } from "./config.js";
import { log, setLogLevel } from "./log.js";
import { createOrganizer, type OrganizerEngine } from "./organizer/index.js";
import { createStore } from "./store/index.js";
import { runWithSearchDeadline } from "./store/opensearch-deadline.js";
import type { Store } from "./store/types.js";

interface WorkerJob {
  id?: string;
  attempt?: number;
  kind?: string;
  storageId?: string;
}

export async function processWorkerBatch(
  event: SQSEvent,
  store: Store,
  organizer: OrganizerEngine | null,
  config: AppConfig,
): Promise<SQSBatchResponse> {
  const failures: SQSBatchResponse["batchItemFailures"] = [];

  for (const record of event.Records) {
    const receiveCount = Number(record.attributes?.ApproximateReceiveCount ?? "1");
    try {
      await processWorkerRecord(record, store, organizer);
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      const message = error instanceof Error ? error.message : "failed";
      log.error("organizer_job_failed", { error: name, message, attempt: receiveCount });
      if (receiveCount >= config.organizerMaxAttempts) {
        try {
          const job = JSON.parse(record.body) as WorkerJob;
          if (job.id && job.kind !== "index") {
            const entity = await store.getEntity(job.id);
            if (entity) await store.saveRecord?.({ ...entity, organizationStatus: "failed" });
          }
        } catch (markError) {
          log.error("organizer_mark_failed", {
            error: markError instanceof Error ? markError.name : "Error",
            message: markError instanceof Error ? markError.message : "failed",
          });
        }
      }
      failures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures: failures };
}

async function processWorkerRecord(
  record: SQSRecord,
  store: Store,
  organizer: OrganizerEngine | null,
): Promise<void> {
  const job = JSON.parse(record.body) as WorkerJob;
  if (!job.id) throw new Error("Job is missing an id");
  if (job.kind === "index") {
    if (store.syncIndex) {
      await store.syncIndex(job.id, job.storageId);
      return;
    }
    const entity = await store.getEntity(job.id);
    if (entity) await store.saveRecord?.(entity);
    return;
  }
  if (!organizer) throw new Error("Organizer is off");
  await organizer.organizeOne(job.id);
}

export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const config = loadConfig({ store: "dynamodb" });
  setLogLevel(config.logLevel);
  return runWithSearchDeadline(config.opensearchWorkerDeadlineMs, async () => {
    const store = await createStore(config);
    const organizer = createOrganizer(store, config);
    try {
      return await processWorkerBatch(event, store, organizer, config);
    } finally {
      await store.close();
    }
  });
}
