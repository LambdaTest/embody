#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE = "@testmuai/embody-skill";
const SOURCE = fileURLToPath(new URL("./skills", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// EMBODY_SKILL_HOME replaces the home folder, for tests only.
const HOME = process.env.EMBODY_SKILL_HOME || homedir();
const AGENTS = [
  { name: "Claude Code", dir: join(HOME, ".claude", "skills") },
  { name: "Codex CLI", dir: join(HOME, ".agents", "skills") },
  { name: "Gemini CLI", dir: join(HOME, ".gemini", "skills") },
];

const skills = () => readdirSync(SOURCE, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);

function install() {
  let failed = 0;
  console.log(`Installing TestMu Embody skills v${version}\n`);
  for (const agent of AGENTS) {
    for (const skill of skills()) {
      const target = join(agent.dir, skill);
      try {
        rmSync(target, { recursive: true, force: true }); // no stale files after an upgrade
        mkdirSync(agent.dir, { recursive: true });
        cpSync(join(SOURCE, skill), target, { recursive: true });
        console.log(`  ok      ${agent.name}: ${target}`);
      } catch (error) {
        failed++;
        console.error(`  failed  ${agent.name}: ${error.message}`);
      }
    }
  }
  console.log(`
Next: connect the TestMu Embody MCP server and sign in. In Claude Code:
  claude mcp add --transport http embody https://embody-mcp.lambdatest.com/mcp
  then run /mcp, pick embody and choose Authenticate.
Other clients: https://github.com/LambdaTest/embody#connect-to-machines-through-mcp`);
  if (failed) process.exitCode = 1;
}

function uninstall() {
  for (const agent of AGENTS) {
    for (const skill of skills()) {
      const target = join(agent.dir, skill);
      if (!existsSync(target)) continue;
      rmSync(target, { recursive: true, force: true });
      console.log(`Removed ${target}`);
    }
  }
}

const command = process.argv[2] ?? "install";
if (command === "install") install();
else if (command === "uninstall") uninstall();
else {
  const help = command === "--help" || command === "-h";
  console.log(`Usage: npx ${PACKAGE} [install|uninstall]`);
  if (!help) process.exitCode = 1;
}
