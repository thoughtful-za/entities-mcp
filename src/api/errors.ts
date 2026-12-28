import { AppError } from "../errors.js";

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    retryable: boolean;
    details?: unknown;
  };
}

export function apiErrorBody(code: string, message: string, retryable = false, details?: unknown): ApiErrorBody {
  return {
    error: {
      code,
      message,
      retryable,
      ...(details === undefined ? {} : { details }),
    },
  };
}

export function statusForAppError(error: AppError): number {
  if (error.status !== 400) return error.status;
  switch (error.code) {
    case "duplicate_id":
    case "id_exists":
    case "type_exists":
    case "alias_exists":
    case "duplicate":
    case "near_duplicate":
    case "type_rejected":
    case "rename_pending":
    case "type_pending":
      return 409;
    case "type_request_limit":
      return 429;
    case "type_not_found":
    case "not_found":
      return 404;
    case "record_too_large":
      return 413;
    case "organizer_off":
    case "list_unavailable":
      return 503;
    default:
      return 400;
  }
}

export function retryAfterSeconds(now = new Date()): number {
  return Math.max(1, 60 - now.getUTCSeconds());
}
