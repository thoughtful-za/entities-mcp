import { createRuntime } from "./runtime.js";
import { startHttpServer } from "./http.js";
import { log } from "./log.js";

const runtime = await createRuntime();
const server = await startHttpServer(runtime.app, runtime.config);
log.info("listening", {
  host: runtime.config.host,
  port: runtime.config.port,
  mcpPath: runtime.config.mcpPath,
});

async function shutdown() {
  server.close();
  runtime.stopOrganizer?.();
  await runtime.app.close();
  await runtime.store.close();
}

process.on("SIGINT", () => {
  void shutdown().then(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void shutdown().then(() => process.exit(0));
});
