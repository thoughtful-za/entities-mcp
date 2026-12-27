import type { AppConfig } from "./config.js";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;

let currentLevel: AppConfig["logLevel"] = "info";

export function setLogLevel(level: AppConfig["logLevel"]): void {
  currentLevel = level;
}

function write(level: AppConfig["logLevel"], message: string, fields?: Record<string, unknown>): void {
  if (LEVELS[level] < LEVELS[currentLevel]) return;
  const entry = {
    level,
    msg: message,
    time: new Date().toISOString(),
    ...fields,
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

export const log = {
  debug: (message: string, fields?: Record<string, unknown>) => write("debug", message, fields),
  info: (message: string, fields?: Record<string, unknown>) => write("info", message, fields),
  warn: (message: string, fields?: Record<string, unknown>) => write("warn", message, fields),
  error: (message: string, fields?: Record<string, unknown>) => write("error", message, fields),
};
