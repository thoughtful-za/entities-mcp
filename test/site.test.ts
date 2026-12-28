import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { API_ROUTES } from "../src/api/routes.ts";

const mcpSource = readFileSync(new URL("../src/mcp.ts", import.meta.url), "utf8");
const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
const apiHtml = readFileSync(new URL("../site/api.html", import.meta.url), "utf8");
const markdown = readFileSync(new URL("../site/ai-instructions.md", import.meta.url), "utf8");
const robots = readFileSync(new URL("../site/robots.txt", import.meta.url), "utf8");
const sitemap = readFileSync(new URL("../site/sitemap.xml", import.meta.url), "utf8");
const llms = readFileSync(new URL("../site/llms.txt", import.meta.url), "utf8");
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const apiDocs = readFileSync(new URL("../docs/api.md", import.meta.url), "utf8");
const dynamoSource = readFileSync(new URL("../src/store/dynamodb.ts", import.meta.url), "utf8");
const openSearchSource = readFileSync(new URL("../src/store/opensearch.ts", import.meta.url), "utf8");
const tagline = "Entities MCP: the AI server that organizes your data, with zero human involvement.";
const siteLine = "The AI server that organizes your data, with zero human involvement.";
const taglinePattern = tagline.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const siteLinePattern = siteLine.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function toolNames(): string[] {
  return [...mcpSource.matchAll(/server\.registerTool\(\s*"([^"]+)"/g)].map((match) => match[1]);
}

function assertInternalPageLink(ref: string, source: string): void {
  if (ref.startsWith("#") || ref.startsWith("mailto:")) return;
  let path = ref;
  if (ref.startsWith("https://entitiesmcp.com")) {
    path = new URL(ref).pathname;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith("//")) {
    return;
  } else if (!ref.startsWith("/")) {
    path = `/${ref.split("#")[0]}`;
  } else {
    path = ref.split("#")[0];
  }
  if (path === "/" || path === "") return;
  assert.equal(path.endsWith(".html"), false, `${ref} in ${source} must not end in .html`);
  assert.equal(path.endsWith("/"), false, `${ref} in ${source} must not end in a trailing slash`);
}

describe("public site", () => {
  it("lists every MCP tool from the server code", () => {
    const tools = toolNames();
    assert.ok(tools.length >= 9);
    for (const tool of tools) {
      assert.equal(html.includes(tool), true, `${tool} is missing from site/index.html`);
      assert.equal(markdown.includes(tool), true, `${tool} is missing from site/ai-instructions.md`);
      assert.equal(apiHtml.includes(tool), true, `${tool} is missing from site/api.html`);
    }
  });

  it("lists every /v1 route and MCP tool on the API docs page", () => {
    for (const route of API_ROUTES) {
      const label = `${route.method} ${route.path}`;
      assert.equal(apiHtml.includes(`>${label}</a>`), true, `${label} is missing from site/api.html`);
      assert.equal(apiDocs.includes(`\`${route.path}\``), true, `${route.path} is missing from docs/api.md`);
    }
    const tools = toolNames();
    assert.ok(tools.length >= 9);
    for (const tool of tools) {
      assert.equal(apiHtml.includes(`id="tool-${tool}"`), true, `${tool} is missing from site/api.html`);
    }
  });

  it("keeps robots, sitemap and llms in sync", () => {
    assert.match(robots, /Sitemap: https:\/\/entitiesmcp\.com\/sitemap\.xml/);
    assert.match(sitemap, /https:\/\/entitiesmcp\.com\/llms\.txt/);
    assert.match(sitemap, /https:\/\/entitiesmcp\.com\/api</);
    assert.match(llms, /https:\/\/entitiesmcp\.com\/ai-instructions\.md/);
    assert.match(llms, /https:\/\/entitiesmcp\.com\/api$/m);
    assert.match(llms, /https:\/\/github\.com\/thoughtful-za\/entities-mcp/);
  });

  it("keeps a single page and links local files by full filename", () => {
    const localRefs = [...html.matchAll(/\b(?:href|src)="(\/[^"]*)"/g)].map((match) => match[1]);
    assert.ok(localRefs.length > 0);
    for (const ref of localRefs) {
      const path = ref.split("#")[0];
      if (path === "/" || path === "" || path === "/api") continue;
      assert.match(path, /^\/[A-Za-z0-9._-]+\.[A-Za-z0-9]+$/, `${ref} must use a full filename with extension`);
    }
    assert.equal(html.includes('href="/index"'), false);
    assert.equal(html.includes('href="/humans"'), false);
    assert.equal(html.includes('href="/ai"'), false);
  });

  it("keeps internal page links free of .html and trailing slashes", () => {
    const pages = [
      ["site/index.html", html],
      ["site/api.html", apiHtml],
    ];
    for (const [name, source] of pages) {
      const refs = [...source.matchAll(/\b(?:href|src)="([^"]+)"/g)].map((match) => match[1]);
      for (const ref of refs) {
        assertInternalPageLink(ref, name);
      }
    }
    for (const loc of [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1])) {
      assertInternalPageLink(loc, "site/sitemap.xml");
    }
    for (const url of [...llms.matchAll(/https:\/\/entitiesmcp\.com[^\s)]*/g)].map((match) => match[0])) {
      assertInternalPageLink(url, "site/llms.txt");
    }
  });

  it("keeps both reader sections in the HTML and avoids dash punctuation", () => {
    assert.match(html, /class="table-wrap"/);
    assert.match(html, /id="humans"/);
    assert.match(html, /id="ai"/);
    assert.match(html, /rel="canonical" href="https:\/\/entitiesmcp.com\/"/);
    assert.match(html, /Entities MCP is open source and self-supported through its/);
    assert.match(html, /Entities MCP is an open-source AI data server project by/);
    assert.match(html, /© 2026/);
    assert.match(html, /https:\/\/thoughtful\.co\.za\//);
    assert.match(html, /thoughtful-za\/entities-mcp/);
    assert.match(html, /AI instructions \(Markdown\)/);
    assert.equal(html.includes("Privacy Policy"), false);
    assert.equal(html.includes("Terms of Service"), false);
    assert.match(html, new RegExp(`<title>${taglinePattern}</title>`));
    assert.match(html, /<meta name="description" content="Entities MCP looks like a database to AI agents\./);
    assert.match(html, /<meta property="og:description" content="Entities MCP looks like a database to AI agents\./);
    assert.match(html, /The real work happens out of sight/);
    assert.match(llms, /The real work happens out of sight/);
    assert.match(html, /How the organizer works/);
    assert.match(readme, /How the organizer works/);
    assert.match(llms, /How the organizer works/);
    assert.equal(html.includes("Where this is heading"), false);
    assert.equal(readme.includes("Where this is heading"), false);
    assert.equal(llms.includes("Where this is heading"), false);
    assert.match(html, /<h1>Entities MCP<\/h1>/);
    assert.match(html, new RegExp(`<p class="tagline">${siteLinePattern}</p>`));
    assert.equal(html.includes("organizes"), true);
    assert.equal(readme.startsWith(`# Entities MCP\n\n${tagline}`), true);
    assert.equal(llms.startsWith(`# Entities MCP\n\n${tagline}`), true);
    assert.equal(dynamoSource.includes("DeleteTable"), false);
    assert.equal(dynamoSource.includes("ListTables"), false);
    assert.equal(openSearchSource.includes("dropIndex"), true);
    assert.equal(openSearchSource.includes("_delete_by_query"), false);
    assert.match(readme, /OPENSEARCH_ENDPOINT/);
    assert.match(readme, /create-collection-group/);
    assert.equal(readme.includes("dynamodb:DeleteTable"), false);
    assert.equal(readme.includes("dynamodb:ListTables"), false);
    assert.match(html, /href="\/api"/);
    assert.match(apiHtml, /href="\/api"/);
    assert.match(apiHtml, /rel="canonical" href="https:\/\/entitiesmcp.com\/api"/);
    assert.match(apiHtml, /property="og:url" content="https:\/\/entitiesmcp.com\/api"/);
    assert.match(apiHtml, /href="\/styles.css"/);
    assert.match(apiHtml, /src="\/site.js"/);
    assert.match(readme, /https:\/\/entitiesmcp\.com\/api/);
    assert.match(apiDocs, /https:\/\/entitiesmcp\.com\/api/);
    assert.match(readme, /site\/api\.html/);
    assert.match(apiDocs, /site\/api\.html/);
    assert.match(apiHtml, /\^\[a-z0-9\]\[a-z0-9-\]\{0,62\}\$/);
    assert.equal(apiHtml.includes("(0, 62)"), false);
    assert.equal(apiHtml.includes("record_ids"), false);
    assert.match(apiHtml, /"id": "northwind-atelier"/);
    assert.match(apiHtml, /"id": "harbor-lantern"/);
    assert.match(apiDocs, /\^\[a-z0-9\]\[a-z0-9-\]\{0,62\}\$/);
    for (const text of [html, apiHtml, markdown, llms, robots, readme, apiDocs]) {
      assert.equal(/[\u2013\u2014]/.test(text), false);
    }
  });
});
