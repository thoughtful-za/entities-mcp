import { API_ROUTES } from "./routes.js";

export function renderDocsPage(): string {
  const rows = API_ROUTES.map(
    (route) =>
      `<tr><td><code>${route.method}</code></td><td><code>${route.path}</code></td><td>${route.auth ? "Bearer key" : "Public"}</td><td>${route.summary}</td></tr>`,
  ).join("");

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Entities API</title>
    <style>
      body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 2rem auto; max-width: 960px; line-height: 1.5; color: #122; }
      code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
      table { border-collapse: collapse; width: 100%; }
      th, td { border-bottom: 1px solid #ccd; text-align: left; padding: 0.45rem 0.4rem; vertical-align: top; }
      .note { background: #f4f7fb; padding: 0.8rem 1rem; }
    </style>
  </head>
  <body>
    <h1>Entities API</h1>
    <p>This is the JSON API for the Entities store. It uses the same bearer keys, rate limits, and size limits as <code>/mcp</code>. Keys are issued with the operator CLI.</p>
    <p class="note">This page and <a href="/v1/openapi.json"><code>/v1/openapi.json</code></a> contain no stored records. Every other <code>/v1</code> route needs <code>Authorization: Bearer</code> and a valid key.</p>
    <h2>Auth and limits</h2>
    <ul>
      <li>Send <code>Authorization: Bearer</code> with an issued key.</li>
      <li>If the operator configured an origin secret, send that header too.</li>
      <li>Oversized bodies return HTTP 413. Keys over the per-minute limit return HTTP 429 with <code>Retry-After</code>.</li>
      <li>Errors use <code>{ "error": { "code", "message", "retryable" } }</code>.</li>
    </ul>
    <h2>Type negotiation</h2>
    <p>If a write uses an unknown type and <code>create_type</code> is not true, nothing is stored. The API returns HTTP 409 with code <code>type_negotiation_required</code> and the current type list so the client can resubmit.</p>
    <h2>Type review</h2>
    <p>Type management is AI driven. Callers only propose. <code>POST /v1/types</code> creates a pending request and returns HTTP 202 with the request id, name, description, aliases, and <code>review_ends_at</code>. A meaningful description is required. The type and its storage are created only after approval. <code>POST /v1/types/{type}/rename</code> uses the same pending period and needs a <code>reason</code>. Renames mostly fail. <code>GET /v1/type-requests</code> and <code>GET /v1/type-requests/{id}</code> show request state. <code>GET /v1/types</code> lists approved types and pending requests separately. If a write sets <code>create_type</code> to true for an unknown type, nothing is stored and the API returns HTTP 409 with code <code>type_pending</code>. Alias adds use deterministic checks only. An alias the type already has is a no-op.</p>
    <pre>curl -sS https://mcp.example.com/v1/types \\
  -H "Authorization: Bearer ent_replace_with_issued_key" \\
  -H "content-type: application/json" \\
  -d '{"name":"vessel","description":"A ship or boat used on water"}'</pre>
    <h2>Listing</h2>
    <p>List records with <code>GET /v1/records?type=people</code>. A time-filtered page can be short or empty while <code>next_cursor</code> is still present. Keep paging until <code>next_cursor</code> is null.</p>
    <h2>Routes</h2>
    <table>
      <thead><tr><th>Method</th><th>Path</th><th>Auth</th><th>Purpose</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <h2>Examples</h2>
    <pre>curl -sS https://mcp.example.com/v1/types \\
  -H "Authorization: Bearer ent_replace_with_issued_key"</pre>
    <pre>curl -sS https://mcp.example.com/v1/records \\
  -H "Authorization: Bearer ent_replace_with_issued_key" \\
  -H "content-type: application/json" \\
  -d '{"type":"people","content":"Ada Lovelace"}'</pre>
    <p>The machine-readable specification is at <a href="/v1/openapi.json"><code>/v1/openapi.json</code></a>.</p>
  </body>
</html>`;
}
