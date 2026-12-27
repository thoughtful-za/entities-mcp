import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const build = spawnSync(process.execPath, ["scripts/build-lambda.mjs"], { stdio: "inherit" });
if (build.status !== 0) {
  throw new Error("Lambda build failed");
}

const built = join(process.cwd(), "dist", "lambda", "worker.js");
const builtApi = join(process.cwd(), "dist", "lambda", "lambda.js");
const unrelated = mkdtempSync(join(tmpdir(), "entities-lambda-smoke-"));
const bundle = join(unrelated, "worker.cjs");
const apiBundle = join(unrelated, "lambda.cjs");
copyFileSync(built, bundle);
copyFileSync(builtApi, apiBundle);
process.chdir(unrelated);

const require = createRequire(join(unrelated, "smoke.cjs"));
const worker = require(bundle);
const api = require(apiBundle);
if (typeof worker.loadShippedSkills !== "function" || typeof worker.smokeOrganize !== "function") {
  throw new Error("Lambda bundle is missing smoke exports");
}

const skills = worker.loadShippedSkills();
const ids = skills.map((skill) => skill.id);
for (const id of ["people", "organization", "product", "generic", "shared-spec"]) {
  if (!ids.includes(id)) throw new Error(`Bundled skills are missing ${id}`);
}

const result = await worker.smokeOrganize();
if (!result.organized || result.status !== "organized") {
  throw new Error(`Bundled organizer job failed: ${JSON.stringify(result)}`);
}
if (!result.skills.includes("people")) {
  throw new Error("Bundled organizer job did not load the people skill");
}

if (typeof api.smokeApi !== "function") {
  throw new Error("Lambda API bundle is missing smokeApi");
}
const apiSmoke = await api.smokeApi();
if (apiSmoke.openapi !== 200 || apiSmoke.types !== 200 || apiSmoke.docs !== 200) {
  throw new Error(`Bundled API route failed: ${JSON.stringify(apiSmoke)}`);
}

console.log(`Lambda smoke passed from ${unrelated}`);
console.log(`Skills: ${ids.join(", ")}`);
console.log(`Organizer status: ${result.status}`);
console.log(`API smoke: openapi=${apiSmoke.openapi} types=${apiSmoke.types} docs=${apiSmoke.docs}`);
