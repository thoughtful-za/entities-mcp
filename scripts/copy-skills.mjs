import { cpSync, mkdirSync } from "node:fs";

mkdirSync("dist/organizer/skills", { recursive: true });
cpSync("src/organizer/skills", "dist/organizer/skills", { recursive: true });
