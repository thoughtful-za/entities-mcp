import { mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as esbuild from "esbuild";

rmSync("dist/lambda", { recursive: true, force: true });
mkdirSync("dist/lambda", { recursive: true });

await esbuild.build({
  entryPoints: ["src/lambda.ts", "src/worker.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  outdir: "dist/lambda",
  sourcemap: false,
  minify: false,
  legalComments: "none",
  external: ["mongodb"],
  banner: {
    js: "/* Entities MCP Lambda handlers */",
  },
  footer: {
    js: "module.exports = { handler };",
  },
});

const zip = spawnSync("zip", ["-j", "dist/entities-mcp-lambda.zip", "dist/lambda/lambda.js", "dist/lambda/worker.js"], {
  stdio: "inherit",
});
if (zip.status !== 0) {
  throw new Error("zip failed");
}

console.log("Wrote dist/entities-mcp-lambda.zip");
console.log("API handler: lambda.handler");
console.log("Worker handler: worker.handler");
