import { loadConfig, type AppConfig } from "./config.js";
import { setLogLevel, log } from "./log.js";
import { createHttpApp, resolveOriginSecret, type HttpApp } from "./http.js";
import { createStore } from "./store/index.js";
import type { Store } from "./store/types.js";
import { isValidTypeName, normalizeTypeName } from "./normalize.js";

export interface Runtime {
  config: AppConfig;
  store: Store;
  app: HttpApp;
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
  const app = createHttpApp(store, config, originSecret);
  log.info("runtime_ready", { store: config.store, mcpPath: config.mcpPath });
  return { config, store, app };
}
