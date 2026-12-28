import { cpSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as esbuild from "esbuild";

const embed = spawnSync(process.execPath, ["scripts/embed-skills.mjs"], { stdio: "inherit" });
if (embed.status !== 0) {
  throw new Error("embed skills failed");
}

rmSync("dist/lambda", { recursive: true, force: true });
mkdirSync("dist/lambda", { recursive: true });

const shared = {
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
};

await esbuild.build({
  ...shared,
  entryPoints: ["src/lambda.ts"],
  footer: {
    js: "module.exports = { handler, smokeApi };",
  },
});

await esbuild.build({
  ...shared,
  entryPoints: ["src/worker.ts"],
  footer: {
    js: "module.exports = { handler, loadShippedSkills, smokeOrganize };",
  },
});

mkdirSync("dist/lambda/skills", { recursive: true });
cpSync("src/organizer/skills", "dist/lambda/skills", { recursive: true });

const zip = spawnSync("zip", ["-r", "../entities-mcp-lambda.zip", "lambda.js", "worker.js", "skills"], {
  stdio: "inherit",
  cwd: "dist/lambda",
});
if (zip.status !== 0) {
  throw new Error("zip failed");
}

console.log("Wrote dist/entities-mcp-lambda.zip");
console.log("API handler: lambda.handler");
console.log("Worker handler: worker.handler");
