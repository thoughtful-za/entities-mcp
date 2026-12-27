import type { SQSEvent, SQSBatchResponse } from "aws-lambda";
import { loadConfig } from "./config.js";
import { log, setLogLevel } from "./log.js";
import { createOrganizer } from "./organizer/index.js";
import { createStore } from "./store/index.js";

export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const config = loadConfig({ store: "dynamodb" });
  setLogLevel(config.logLevel);
  const store = await createStore(config);
  const organizer = createOrganizer(store, config);
  const failures: SQSBatchResponse["batchItemFailures"] = [];

  for (const record of event.Records) {
    const receiveCount = Number(record.attributes?.ApproximateReceiveCount ?? "1");
    try {
      const job = JSON.parse(record.body) as { id?: string; attempt?: number; kind?: string };
      if (!job.id) throw new Error("Job is missing an id");
      if (job.kind === "index") {
        const entity = await store.getEntity(job.id);
        if (entity) await store.saveRecord?.(entity);
        continue;
      }
      if (!organizer) throw new Error("Organizer is off");
      await organizer.organizeOne(job.id);
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      const message = error instanceof Error ? error.message : "failed";
      log.error("organizer_job_failed", { error: name, message, attempt: receiveCount });
      if (receiveCount >= config.organizerMaxAttempts) {
        try {
          const job = JSON.parse(record.body) as { id?: string };
          if (job.id) {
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

  await store.close();
  return { batchItemFailures: failures };
}
