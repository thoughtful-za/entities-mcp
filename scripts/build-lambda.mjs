import { mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as esbuild from "esbuild";

rmSync("dist/lambda", { recursive: true, force: true });
mkdirSync("dist/lambda", { recursive: true });

await esbuild.build({
  entryPoints: ["src/lambda.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  outfile: "dist/lambda/lambda.js",
  sourcemap: false,
  minify: false,
  legalComments: "none",
  banner: {
    js: "/* Entities MCP Lambda handler */",
  },
  footer: {
    js: "module.exports = { handler };",
  },
});

const zip = spawnSync("zip", ["-j", "dist/entities-mcp-lambda.zip", "dist/lambda/lambda.js"], {
  stdio: "inherit",
});
if (zip.status !== 0) {
  throw new Error("zip failed");
}

console.log("Wrote dist/entities-mcp-lambda.zip");
console.log("Handler: lambda.handler");
