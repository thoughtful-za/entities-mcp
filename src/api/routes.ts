export interface ApiRoute {
  method: string;
  path: string;
  auth: boolean;
  summary: string;
}

export const API_ROUTES: ApiRoute[] = [
  { method: "GET", path: "/v1", auth: false, summary: "API index" },
  { method: "GET", path: "/v1/openapi.json", auth: false, summary: "OpenAPI 3.1 specification" },
  { method: "GET", path: "/v1/docs", auth: false, summary: "Human-readable API reference" },
  { method: "GET", path: "/v1/me", auth: true, summary: "Describe the calling key and its limits" },
  { method: "GET", path: "/v1/stats", auth: true, summary: "Type and record counts" },
  { method: "GET", path: "/v1/types", auth: true, summary: "List types" },
  { method: "POST", path: "/v1/types", auth: true, summary: "Create a type" },
  { method: "POST", path: "/v1/types/{type}/rename", auth: true, summary: "Rename or merge a type" },
  { method: "POST", path: "/v1/types/{type}/aliases", auth: true, summary: "Add a type alias" },
  { method: "POST", path: "/v1/records", auth: true, summary: "Store one record or a batch" },
  { method: "GET", path: "/v1/records", auth: true, summary: "List records of one type" },
  { method: "POST", path: "/v1/records/get", auth: true, summary: "Get records by id in a batch" },
  { method: "POST", path: "/v1/records/delete", auth: true, summary: "Delete records by id in a batch" },
  { method: "GET", path: "/v1/records/{id}", auth: true, summary: "Get one record" },
  { method: "PATCH", path: "/v1/records/{id}", auth: true, summary: "Update one record" },
  { method: "DELETE", path: "/v1/records/{id}", auth: true, summary: "Delete one record" },
  { method: "GET", path: "/v1/records/{id}/related", auth: true, summary: "List related records" },
  { method: "GET", path: "/v1/records/{id}/history", auth: true, summary: "List kept original versions" },
  { method: "POST", path: "/v1/records/{id}/unmerge", auth: true, summary: "Reverse a duplicate merge" },
  { method: "GET", path: "/v1/search", auth: true, summary: "Search records" },
  { method: "POST", path: "/v1/search", auth: true, summary: "Search records with a JSON body" },
  { method: "POST", path: "/v1/ask", auth: true, summary: "Ask for an answer across matching records" },
];

export function matchRoute(method: string, path: string): { route: ApiRoute; params: Record<string, string> } | null {
  for (const route of API_ROUTES) {
    if (route.method !== method) continue;
    const routeParts = route.path.split("/").filter(Boolean);
    const pathParts = path.split("/").filter(Boolean);
    if (routeParts.length !== pathParts.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < routeParts.length; i += 1) {
      const expected = routeParts[i]!;
      const actual = pathParts[i]!;
      if (expected.startsWith("{") && expected.endsWith("}")) {
        params[expected.slice(1, -1)] = decodeURIComponent(actual);
        continue;
      }
      if (expected !== actual) {
        matched = false;
        break;
      }
    }
    if (matched) return { route, params };
  }
  return null;
}

export function isPublicApiPath(path: string): boolean {
  return path === "/v1" || path === "/v1/openapi.json" || path === "/v1/docs";
}
