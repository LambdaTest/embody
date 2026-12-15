// Copies the canonical skills from .agents/skills into this package.
// Runs before npm pack and npm publish, so skills/ is never edited by hand.
import { cpSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../.agents/skills", import.meta.url));
const target = fileURLToPath(new URL("./skills", import.meta.url));

rmSync(target, { recursive: true, force: true });
cpSync(source, target, { recursive: true });
console.error("Bundled skills from .agents/skills");
