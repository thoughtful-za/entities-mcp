import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";

export interface WorkerInvokeEvent {
  kind: "organizer-backfill" | "organizer-reprocess" | "organizer-drain" | "type-review";
  chainId?: string;
  runId?: string;
  concurrency?: number;
  fresh?: boolean;
  sequence?: number;
}

let allowCurrentLambdaName = false;

export function allowWorkerSelfInvoke(): void {
  allowCurrentLambdaName = true;
}

export function workerFunctionName(explicit?: string): string | undefined {
  const current = allowCurrentLambdaName ? process.env.AWS_LAMBDA_FUNCTION_NAME?.trim() : undefined;
  const name = explicit?.trim() || process.env.ORGANIZER_WORKER_FUNCTION?.trim() || current;
  return name || undefined;
}

export async function invokeWorker(functionName: string, event: WorkerInvokeEvent, region?: string): Promise<void> {
  const client = new LambdaClient(region ? { region } : {});
  try {
    await client.send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: "Event",
        Payload: Buffer.from(JSON.stringify(event)),
      }),
    );
  } finally {
    client.destroy();
  }
}
