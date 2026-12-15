#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE = "@testmuai/embody-skill";
const MARKER = ".embody-skill";
const SOURCE = fileURLToPath(new URL("./skills", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// EMBODY_SKILL_HOME replaces the home folder, for tests only.
const HOME = process.env.EMBODY_SKILL_HOME || homedir();
// Gemini CLI also reads ~/.agents/skills, and warns on a skill found in both folders, so it shares Codex's folder.
const AGENTS = [
  { name: "Claude Code", home: join(HOME, ".claude"), dir: join(HOME, ".claude", "skills") },
  { name: "Codex CLI", home: join(HOME, ".codex"), dir: join(HOME, ".agents", "skills") },
  { name: "Gemini CLI", home: join(HOME, ".gemini"), dir: join(HOME, ".agents", "skills") },
];

const args = process.argv.slice(2);
const force = args.includes("--force");
const command = args.find((a) => a !== "--force") ?? "install";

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
function targets(agents) {
  const byDir = new Map();
  for (const agent of agents) byDir.set(agent.dir, [...(byDir.get(agent.dir) ?? []), agent.name]);
  return [...byDir].map(([dir, names]) => ({ dir, name: names.join(", ") }));
}

function install() {
  let failed = 0;
  let refused = 0;
  console.log(`Installing TestMu Embody skills v${version}\n`);
  const present = AGENTS.filter((agent) => existsSync(agent.home));
  for (const agent of AGENTS) if (!present.includes(agent)) console.log(`  skipped ${agent.name}: ${agent.home} not found`);
  if (!present.length) {
    console.error(`\nNo supported agent found. Install Claude Code, Codex CLI or Gemini CLI, then run this again.`);
    process.exitCode = 1;
    return;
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
        rmSync(target, { recursive: true, force: true }); // no stale files after an upgrade
        mkdirSync(dir, { recursive: true });
        cpSync(join(SOURCE, skill), target, { recursive: true });
        writeFileSync(join(target, MARKER), `${PACKAGE}@${version}\n`);
        console.log(`  ok      ${name}: ${target}${note}`);
      } catch (error) {
        failed++;
        console.error(`  failed  ${name}: ${error.message}`);
      }
    }
  }
  console.log(`
Next: connect the TestMu Embody MCP server and sign in. In Claude Code:
  claude mcp add --transport http embody https://embody-mcp.lambdatest.com/mcp
  then run /mcp, pick embody and choose Authenticate.
Other clients: https://github.com/LambdaTest/embody#connect-to-machines-through-mcp`);
  refusedTotal(refused, "installed", "replace");
  if (failed || refused) process.exitCode = 1;
}

// Checks every folder, present agent or not, in case the agent was removed after the install.
function uninstall() {
  let refused = 0;
  for (const { dir } of targets(AGENTS)) {
    for (const skill of skills()) {
      const target = join(dir, skill);
      if (!existsSync(target)) continue;
      if (!ours(target, skill) && !force) {
        refused++;
        refuse(target, "remove");
        continue;
      }
      rmSync(target, { recursive: true, force: true });
      console.log(`Removed ${target}`);
    }
  }
  refusedTotal(refused, "removed", "remove");
  if (refused) process.exitCode = 1;
}

if (!["install", "uninstall"].includes(command)) {
  const help = command === "--help" || command === "-h";
  console.log(`Usage: npx ${PACKAGE} [install|uninstall] [--force]`);
  if (!help) process.exitCode = 1;
} else if (!existsSync(SOURCE)) {
  console.error("The skills are not bundled. Run `npm run bundle` first.");
  process.exitCode = 1;
} else if (command === "install") install();
else uninstall();
