import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PACKAGE, VERSION } from "./env.js";

const MARKER = ".embody-skill";
export const SOURCE = fileURLToPath(new URL("../skills", import.meta.url));

// Gemini CLI also reads ~/.agents/skills, and warns on a skill found in both folders, so it shares Codex's folder.
const agents = (home) => [
  { name: "Claude Code", home: join(home, ".claude"), dir: join(home, ".claude", "skills") },
  { name: "Codex CLI", home: join(home, ".codex"), dir: join(home, ".agents", "skills") },
  { name: "Gemini CLI", home: join(home, ".gemini"), dir: join(home, ".agents", "skills") },
];

const skills = () => readdirSync(SOURCE, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
const refuse = (target, verb) =>
  console.error(`  refused ${target}: not installed by ${PACKAGE}, rerun with --force to ${verb} it`);
const refusedTotal = (count, done, verb) => {
  if (count) console.error(`\n${count} skill${count === 1 ? "" : "s"} not ${done}; rerun with --force to ${verb} ${count === 1 ? "it" : "them"}`);
};

// The README's curl install leaves no marker, so our own SKILL.md frontmatter also counts.
function ourFrontmatter(target, skill) {
  let lines;
  try {
    lines = readFileSync(join(target, "SKILL.md"), "utf8").split(/\r?\n/);
  } catch {
    return false;
  }
  const end = lines.indexOf("---", 1);
  if (lines[0] !== "---" || end < 0) return false;
  let name = false;
  let author = false;
  let inMetadata = false;
  for (const line of lines.slice(1, end)) {
    if (!line.startsWith(" ")) inMetadata = line === "metadata:";
    if (line === `name: ${skill}`) name = true;
    if (inMetadata && line === "  author: TestMu AI") author = true;
  }
  return name && author;
}
const ours = (target, skill) => existsSync(join(target, MARKER)) || ourFrontmatter(target, skill);

// Agents sharing a folder get one install, labelled with both names.
function targets(list) {
  const byDir = new Map();
  for (const agent of list) byDir.set(agent.dir, [...(byDir.get(agent.dir) ?? []), agent.name]);
  return [...byDir].map(([dir, names]) => ({ dir, name: names.join(", ") }));
}

export const bundled = () => existsSync(SOURCE);

// Returns false when something was refused or failed.
export function installSkills({ home, force, dryRun }) {
  let failed = 0;
  let refused = 0;
  const list = agents(home);
  const present = list.filter((agent) => existsSync(agent.home));
  for (const agent of list) if (!present.includes(agent)) console.log(`  skipped ${agent.name}: ${agent.home} not found`);
  if (!present.length) {
    console.log("  skipped skills: no Claude Code, Codex CLI or Gemini CLI found");
    return true;
  }
  for (const { dir, name } of targets(present)) {
    for (const skill of skills()) {
      const target = join(dir, skill);
      try {
        const existed = existsSync(target);
        const mine = existed && ours(target, skill);
        if (existed && !mine && !force) {
          refused++;
          refuse(target, "replace");
          continue;
        }
        const note = !existed ? "" : mine ? " (updated)" : " (replaced your folder, --force)";
        if (!dryRun) {
          rmSync(target, { recursive: true, force: true }); // no stale files after an upgrade
          mkdirSync(dir, { recursive: true });
          cpSync(join(SOURCE, skill), target, { recursive: true });
          writeFileSync(join(target, MARKER), `${PACKAGE}@${VERSION}\n`);
        }
        console.log(`  ok      ${name}: ${target}${note}${dryRun ? " (dry run)" : ""}`);
      } catch (error) {
        failed++;
        console.error(`  failed  ${name}: ${error.message}`);
      }
    }
  }
  refusedTotal(refused, "installed", "replace");
  return !failed && !refused;
}

// Checks every folder, present agent or not, in case the agent was removed after the install.
export function uninstallSkills({ home, force, dryRun }) {
  let refused = 0;
  for (const { dir } of targets(agents(home))) {
    for (const skill of skills()) {
      const target = join(dir, skill);
      if (!existsSync(target)) continue;
      if (!ours(target, skill) && !force) {
        refused++;
        refuse(target, "remove");
        continue;
      }
      if (!dryRun) rmSync(target, { recursive: true, force: true });
      console.log(`  removed ${target}${dryRun ? " (dry run)" : ""}`);
    }
  }
  refusedTotal(refused, "removed", "remove");
  return !refused;
}
