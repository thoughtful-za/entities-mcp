import { loadConfig, type AppConfig } from "./config.js";
import { setLogLevel, log } from "./log.js";
import { createHttpApp, resolveOriginSecret, type HttpApp } from "./http.js";
import { createStore } from "./store/index.js";
import type { Store } from "./store/types.js";
import { isValidTypeName, normalizeTypeName } from "./normalize.js";
import { createOrganizer, startLocalOrganizer, type OrganizerEngine } from "./organizer/index.js";
import { createOrganizerQueue } from "./organizer/queue.js";

export interface Runtime {
  config: AppConfig;
  store: Store;
  app: HttpApp;
  organizer: OrganizerEngine | null;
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
  store.setIndexRetry?.(async (records) => {
    if (config.organizerQueueUrl) {
      const queue = createOrganizerQueue({ ...config, organizerProvider: config.organizerProvider === "off" ? "fake" : config.organizerProvider });
      if (queue) {
        for (const record of records) await queue.enqueue({ id: record.id, attempt: 0, kind: "index" });
        return;
      }
    }
    for (const record of records) await store.saveRecord?.(record);
  });
  const organizer = createOrganizer(store, config);
  const app = createHttpApp(store, config, originSecret, organizer);
  const stopOrganizer =
    organizer && !config.organizerQueueUrl ? startLocalOrganizer(organizer, config.organizerPollMs) : undefined;
  log.info("runtime_ready", { store: config.store, mcpPath: config.mcpPath, organizer: config.organizerProvider });
  return { config, store, app, organizer, stopOrganizer };
}
