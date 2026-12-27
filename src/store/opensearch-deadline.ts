import { AsyncLocalStorage } from "node:async_hooks";
import { AppError } from "../errors.js";

export const SEARCH_WARMING_MESSAGE =
  "Search is warming up or temporarily unavailable. Retry in 10 to 30 seconds.";

export const DEFAULT_API_DEADLINE_MS = 45000;
export const DEFAULT_WORKER_DEADLINE_MS = 120000;
export const DEFAULT_COLD_START_MS = 35000;

interface SearchDeadline {
  deadlineAt: number;
}

const storage = new AsyncLocalStorage<SearchDeadline>();

export function searchWarmingError(): AppError {
  return new AppError("search_unavailable", SEARCH_WARMING_MESSAGE, 503, true);
}

export function runWithSearchDeadline<T>(deadlineMs: number, fn: () => Promise<T>): Promise<T> {
  return storage.run({ deadlineAt: Date.now() + deadlineMs }, fn);
}

export function remainingSearchMs(fallbackMs: number): number {
  const current = storage.getStore();
  if (!current) return fallbackMs;
  return current.deadlineAt - Date.now();
}

export function attemptTimeoutMs(
  attempt: number,
  remainingMs: number,
  timeoutMs: number,
  coldStartMs: number,
): number {
  if (remainingMs <= 0) return 0;
  if (attempt === 0) return Math.min(remainingMs, Math.max(timeoutMs, coldStartMs));
  return Math.min(remainingMs, timeoutMs);
}
