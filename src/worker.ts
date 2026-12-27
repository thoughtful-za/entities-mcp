import type { SQSEvent, SQSBatchResponse } from "aws-lambda";
import { loadConfig } from "./config.js";
import { createOrganizer } from "./organizer/index.js";
import { createStore } from "./store/index.js";

export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const config = loadConfig({ store: "dynamodb" });
  const store = await createStore(config);
  const organizer = createOrganizer(store, config);
  const failures: SQSBatchResponse["batchItemFailures"] = [];
  if (!organizer) {
    await store.close();
    return { batchItemFailures: event.Records.map((record) => ({ itemIdentifier: record.messageId })) };
  }

  for (const record of event.Records) {
    try {
      const job = JSON.parse(record.body) as { id?: string; attempt?: number };
      if (!job.id) throw new Error("Job is missing an id");
      await organizer.organizeOne(job.id);
    } catch {
      failures.push({ itemIdentifier: record.messageId });
    }
  }

  await store.close();
  return { batchItemFailures: failures };
}
