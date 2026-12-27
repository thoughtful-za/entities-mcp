import { AppError } from "./errors.js";

export function parseTimestamp(value: string | undefined, field: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new AppError("invalid_timestamp", `${field} must be an ISO-8601 timestamp`);
  }
  return date.toISOString();
}

export function recordTime(record: { observedAt?: string | null; fedAt?: string; createdAt: string }): string {
  return record.observedAt || record.fedAt || record.createdAt;
}

export function organizerTime(record: {
  observedAt?: string | null;
  fedAt?: string;
  createdAt: string;
}): string {
  return recordTime(record);
}

export function inTimeRange(timestamp: string, from?: string, to?: string): boolean {
  const time = new Date(timestamp).getTime();
  if (from && time < new Date(from).getTime()) return false;
  if (to && time > new Date(to).getTime()) return false;
  return true;
}
