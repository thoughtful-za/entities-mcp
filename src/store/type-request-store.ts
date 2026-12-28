import type { TypeRequest, TypeRequestFilter } from "../types.js";

export function cloneTypeRequest(request: TypeRequest): TypeRequest {
  return {
    ...request,
    aliases: [...request.aliases],
  };
}

export function matchesTypeRequestFilter(request: TypeRequest, filter?: TypeRequestFilter): boolean {
  if (!filter) return true;
  if (filter.state && request.state !== filter.state) return false;
  if (filter.requestedBy && request.requestedBy !== filter.requestedBy) return false;
  if (filter.name && request.name !== filter.name) return false;
  if (filter.kind && request.kind !== filter.kind) return false;
  if (filter.fromName && request.fromName !== filter.fromName) return false;
  return true;
}

export function sortTypeRequests(requests: TypeRequest[]): TypeRequest[] {
  return [...requests].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}

export function normalizeTypeRequest(item: Partial<TypeRequest> & { id: string }): TypeRequest {
  return {
    id: item.id,
    kind: item.kind === "rename" ? "rename" : "create",
    state: item.state === "approved" || item.state === "rejected" ? item.state : "pending",
    name: item.name ?? "",
    fromName: item.fromName ?? null,
    description: item.description ?? "",
    aliases: Array.isArray(item.aliases) ? item.aliases.filter((alias) => typeof alias === "string") : [],
    reason: item.reason ?? null,
    requestedBy: item.requestedBy ?? "",
    createdAt: item.createdAt ?? new Date().toISOString(),
    reviewEndsAt: item.reviewEndsAt ?? item.createdAt ?? new Date().toISOString(),
    finalizedAt: item.finalizedAt ?? null,
    rejectCode: item.rejectCode ?? null,
    rejectReason: item.rejectReason ?? null,
    suggestedType: item.suggestedType ?? null,
    reviewAttempts: Number(item.reviewAttempts ?? 0),
    recordCount: item.recordCount === undefined || item.recordCount === null ? null : Number(item.recordCount),
    finalizeOwner: item.finalizeOwner ?? null,
    finalizeExpires: item.finalizeExpires === undefined || item.finalizeExpires === null ? null : Number(item.finalizeExpires),
  };
}

export function canClaimTypeRequest(request: TypeRequest, now = Date.now()): boolean {
  if (request.state !== "pending") return false;
  if (!request.finalizeOwner) return true;
  return (request.finalizeExpires ?? 0) <= now;
}
