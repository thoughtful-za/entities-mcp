import type { AppConfig } from "../config.js";
import type { Store } from "../store/types.js";
import { OrganizerEngine } from "./engine.js";
import { createOrganizerProvider, createPanelProviders } from "./providers.js";
import { createOrganizerQueue } from "./queue.js";

export type { OrganizerEngine } from "./engine.js";

export function createOrganizer(store: Store, config: AppConfig): OrganizerEngine | null {
  const provider = createOrganizerProvider(config);
  const queue = createOrganizerQueue(config);
  if (!provider || !queue) return null;
  const { panel, tieBreak } = createPanelProviders(config, provider);
  return new OrganizerEngine(store, config, provider, queue, panel, tieBreak);
}

export function startLocalOrganizer(engine: OrganizerEngine, intervalMs: number): () => void {
  const timer = setInterval(() => {
    void engine.processQueue();
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
