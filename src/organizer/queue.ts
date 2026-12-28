import { SQSClient, SendMessageCommand, GetQueueAttributesCommand } from "@aws-sdk/client-sqs";
import type { AppConfig } from "../config.js";

export interface OrganizeJob {
  id: string;
  attempt: number;
  kind?: "organize" | "index" | "drain" | "reprocess" | "backfill";
  storageId?: string;
  runId?: string;
  delaySeconds?: number;
  concurrency?: number;
  fresh?: boolean;
}

export interface OrganizerQueue {
  enqueue(job: OrganizeJob): Promise<void>;
  drain(): Promise<OrganizeJob[]>;
  stats(): Promise<{ queued: number; dead: number }>;
  deadLetter(job: OrganizeJob, reason: string): Promise<void>;
  close(): Promise<void>;
}

export class MemoryOrganizerQueue implements OrganizerQueue {
  private queued: OrganizeJob[] = [];
  private dead: Array<OrganizeJob & { reason: string }> = [];

  async enqueue(job: OrganizeJob): Promise<void> {
    if (job.kind === "drain") {
      if (!this.queued.some((item) => item.kind === "drain")) this.queued.push(job);
      return;
    }
    if (!this.queued.some((item) => item.id === job.id && item.kind === job.kind && item.runId === job.runId)) {
      this.queued.push(job);
    }
  }

  async drain(): Promise<OrganizeJob[]> {
    const jobs = this.queued.splice(0, this.queued.length);
    return jobs;
  }

  async stats(): Promise<{ queued: number; dead: number }> {
    return { queued: this.queued.length, dead: this.dead.length };
  }

  async deadLetter(job: OrganizeJob, reason: string): Promise<void> {
    this.dead.push({ ...job, reason });
  }

  async close(): Promise<void> {}
}

export class SqsOrganizerQueue implements OrganizerQueue {
  private client: SQSClient;

  constructor(
    private queueUrl: string,
    private dlqUrl: string | undefined,
    region?: string,
  ) {
    this.client = new SQSClient(region ? { region } : {});
  }

  async enqueue(job: OrganizeJob): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(job),
        DelaySeconds: job.delaySeconds && job.delaySeconds > 0 ? Math.min(900, job.delaySeconds) : undefined,
      }),
    );
  }

  async drain(): Promise<OrganizeJob[]> {
    return [];
  }

  async stats(): Promise<{ queued: number; dead: number }> {
    const main = await this.client.send(
      new GetQueueAttributesCommand({
        QueueUrl: this.queueUrl,
        AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible"],
      }),
    );
    let dead = 0;
    if (this.dlqUrl) {
      const dlq = await this.client.send(
        new GetQueueAttributesCommand({
          QueueUrl: this.dlqUrl,
          AttributeNames: ["ApproximateNumberOfMessages"],
        }),
      );
      dead = Number(dlq.Attributes?.ApproximateNumberOfMessages ?? 0);
    }
    return {
      queued: Number(main.Attributes?.ApproximateNumberOfMessages ?? 0) + Number(main.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0),
      dead,
    };
  }

  async deadLetter(job: OrganizeJob, reason: string): Promise<void> {
    if (!this.dlqUrl) return;
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.dlqUrl,
        MessageBody: JSON.stringify({ ...job, reason }),
      }),
    );
  }

  async close(): Promise<void> {
    this.client.destroy();
  }
}

export function createOrganizerQueue(config: AppConfig): OrganizerQueue | null {
  if (config.organizerProvider === "off") return null;
  if (config.organizerQueueUrl) {
    return new SqsOrganizerQueue(config.organizerQueueUrl, config.organizerDlqUrl, config.awsRegion);
  }
  return new MemoryOrganizerQueue();
}
