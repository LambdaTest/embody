#!/usr/bin/env node
import { claudeDesktopPresent, clients } from "../lib/clients.js";
import { PACKAGE, VERSION, home, mcpUrl } from "../lib/env.js";
import { bundled, installSkills, uninstallSkills } from "../lib/skills.js";

const USAGE = `Usage: npx ${PACKAGE} [command] [options]

Commands:
  setup       (default) add the TestMu Embody MCP server to your AI clients and install the skills
  uninstall   remove what setup added
  mcp         run a local stdio MCP server that forwards to TestMu Embody (free trial, or LT_USERNAME / LT_ACCESS_KEY)
  runners     GitHub Actions runners (TestMu Embody Runners): jobs, logs, metrics, usage; "runners --help" lists its commands
  version     print the version (also --version, -v)

Options:
  --client=claude,cursor,vscode,codex,gemini   only these clients (default: every one found)
  --no-skills    leave the skills alone
  --no-mcp       only install or remove the skills
  --dry-run      show what would change, change nothing
  --force        replace an embody entry or skill folder that setup did not create`;

const args = process.argv.slice(2);

// "embody runners …" (TestMu Embody Runners, GitHub Actions) loads the SDK only here, so setup and mcp never touch it.
if (args[0] === "runners") {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    console.error(`error: FAILED: embody runners needs Node.js 22.18 or later, and this is ${process.versions.node}\nnext: install a newer Node.js, then run it again`);
    process.exit(1);
  }
  process.stdout.on("error", (error) => {
    if (error.code === "EPIPE") process.exit(0);
    throw error;
  });
  const { run } = await import("../lib/runners/cli.js");
  const code = await run(args.slice(1), { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env });
  // Exit only once stdout has taken everything written, so a slow pipe keeps the whole output.
  await new Promise((done) => process.stdout.write("", done));
  process.exit(code);
}
const flag = (name) => args.includes(`--${name}`);
const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const OPTIONS = ["--no-skills", "--no-mcp", "--dry-run", "--force", "--help", "-h", "--version", "-v"];
// An option setup does not know must not fall through to setup, which changes the clients' configs.
const unknownOption = args.find((a) => a.startsWith("-") && !OPTIONS.includes(a) && !a.startsWith("--client="));
const command = flag("version") || args.includes("-v") ? "version" : (args.find((a) => !a.startsWith("-")) ?? (flag("help") || args.includes("-h") ? "help" : "setup"));
const opts = { home: home(), force: flag("force"), dryRun: flag("dry-run") };
const sameUrl = (a, b) => a?.replace(/\/+$/, "") === b?.replace(/\/+$/, "");

function selected() {
  const all = clients(opts.home);
  const wanted = option("client")?.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = wanted?.filter((id) => !all.some((c) => c.id === id));
  if (unknown?.length) throw new Error(`unknown client ${unknown.join(", ")}; known: ${all.map((c) => c.id).join(", ")}`);
  return wanted ? all.filter((c) => wanted.includes(c.id)) : all;
}

// Returns false when a client was refused or failed.
function setupMcp() {
  const url = mcpUrl();
  let good = true;
  const next = [];
  console.log(`MCP server ${url}`);
  for (const client of selected()) {
    if (!client.present()) {
      console.log(`  skipped ${client.name}: not found`);
      continue;
    }
    try {
      const now = client.current();
      if (sameUrl(now, url)) {
        console.log(`  ok      ${client.name}: already set`);
        continue;
      }
      if (now && !opts.force) {
        console.error(`  refused ${client.name}: it already has an "embody" server (${now}); rerun with --force to replace it`);
        good = false;
        continue;
      }
      if (!opts.dryRun) {
        if (now) client.remove();
        client.add(url);
      }
      console.log(`  ok      ${client.name}: ${now ? "replaced" : "added"}${opts.dryRun ? " (dry run)" : ""}`);
      next.push(`${client.name}: ${client.next}`);
    } catch (error) {
      console.error(`  failed  ${client.name}: ${error.message}`);
      good = false;
    }
  }
  if (claudeDesktopPresent(opts.home) && !option("client")) {
    next.push(`Claude Desktop: add it as a custom connector (Settings > Connectors > Add custom connector) with the URL ${url}`);
  }
  if (next.length) console.log(`\nNext, sign in once:\n${next.map((line) => `  ${line}`).join("\n")}`);
  return good;
}

function uninstallMcp() {
  const url = mcpUrl();
  let good = true;
  for (const client of selected()) {
    try {
      if (!client.present()) continue;
      const now = client.current();
      if (!now) continue;
      if (!sameUrl(now, url) && !opts.force) {
        console.error(`  refused ${client.name}: its "embody" server points to ${now}; rerun with --force to remove it`);
        good = false;
        continue;
      }
      if (!opts.dryRun) client.remove();
      console.log(`  removed ${client.name}${opts.dryRun ? " (dry run)" : ""}`);
    } catch (error) {
      console.error(`  failed  ${client.name}: ${error.message}`);
      good = false;
    }
  }
  return good;
}

async function main() {
  if (unknownOption) {
    console.error(`error: unknown option ${unknownOption}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (command === "version") {
    console.log(VERSION);
    return;
  }
  if (command === "help") {
    console.log(USAGE);
    return;
  }
  if (command === "mcp") {
    const { bridge } = await import("../lib/bridge.js");
    await bridge();
    return;
  }
  if (!["setup", "install", "uninstall"].includes(command)) {
    console.error(`Unknown command ${command}\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  const skills = !flag("no-skills");
  if (skills && !bundled()) throw new Error("The skills are not bundled. Run `npm run bundle` first.");
  let good = true;
  if (command === "uninstall") {
    if (!flag("no-mcp")) good = uninstallMcp() && good;
    if (skills) good = uninstallSkills(opts) && good;
  } else {
    console.log(`TestMu Embody setup v${VERSION}${opts.dryRun ? " (dry run)" : ""}\n`);
    if (!flag("no-mcp")) good = setupMcp() && good;
    if (skills) {
      console.log("\nSkills");
      good = installSkills(opts) && good;
    }
  }
  if (!good) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
