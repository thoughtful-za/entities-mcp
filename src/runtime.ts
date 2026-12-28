import { loadConfig, type AppConfig } from "./config.js";
import { setLogLevel, log } from "./log.js";
import { createHttpApp, resolveOriginSecret, type HttpApp } from "./http.js";
import { createStore } from "./store/index.js";
import { remainingSearchMs } from "./store/opensearch-deadline.js";
import type { Store } from "./store/types.js";
import { isValidTypeName, normalizeTypeName } from "./normalize.js";
import { createOrganizer, startLocalOrganizer, type OrganizerEngine } from "./organizer/index.js";
import { startLocalTypeReview, TypeReviewService } from "./type-review.js";
import { createOrganizerQueue } from "./organizer/queue.js";

export interface Runtime {
  config: AppConfig;
  store: Store;
  app: HttpApp;
  organizer: OrganizerEngine | null;
  typeReview: TypeReviewService;
  stopOrganizer?: () => void;
}

export async function createRuntime(overrides: Partial<AppConfig> = {}, storeOverride?: Store): Promise<Runtime> {
  const config = loadConfig(overrides);
  setLogLevel(config.logLevel);
  const store = storeOverride ?? (await createStore(config));
  if (config.initialTypes.length > 0) {
    await store.seedTypes(
      config.initialTypes.map((type) => {
        const name = normalizeTypeName(type.name);
        if (!isValidTypeName(name)) {
          throw new Error(`Invalid initial type name: ${type.name}`);
        }
        return {
          name,
          description: type.description,
          aliases: (type.aliases ?? []).map((alias) => normalizeTypeName(alias)).filter(Boolean),
        };
      }),
    );
  }
  const originSecret = await resolveOriginSecret(config);
  store.setIndexRetry?.(async (jobs) => {
    if (config.organizerQueueUrl) {
      const queue = createOrganizerQueue({ ...config, organizerProvider: config.organizerProvider === "off" ? "fake" : config.organizerProvider });
      if (queue) {
        for (const job of jobs) {
          await queue.enqueue({ id: job.id, attempt: 0, kind: "index", storageId: job.storageId });
        }
        return;
      }
    }
    for (const job of jobs) {
      if (remainingSearchMs(config.opensearchDeadlineMs) < 500) return;
      try {
        await store.syncIndex?.(job.id, job.storageId);
      } catch {
        if (remainingSearchMs(config.opensearchDeadlineMs) <= 0) return;
      }
    }
  });
  const organizer = createOrganizer(store, config);
  const typeReview = new TypeReviewService(store, config);
  const app = createHttpApp(store, config, originSecret, organizer);
  const stopOrganizer =
    organizer && !config.organizerQueueUrl ? startLocalOrganizer(organizer, config.organizerPollMs) : undefined;
  const stopTypeReview = process.env.AWS_LAMBDA_FUNCTION_NAME
    ? undefined
    : startLocalTypeReview(typeReview, Math.min(1000, Math.max(50, config.organizerPollMs)));
  log.info("runtime_ready", { store: config.store, mcpPath: config.mcpPath, organizer: config.organizerProvider });
  return {
    config,
    store,
    app,
    organizer,
    typeReview,
    stopOrganizer: () => {
      stopOrganizer?.();
      stopTypeReview?.();
    },
  };
}
