// Writes what draft-prose.yml shows Claude about the tools a sync adds or changes: <folder>/changes.diff and
// <folder>/tools.json (their full definitions, from the live server). Prints the tool names; nothing when no tool did.
//   node scripts/changed-tools.mjs <base ref> <folder>
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { blocksOf } from "./check-generated.mjs";

const server = process.env.EMBODY_MCP_URL || "https://embody-mcp.lambdatest.com/mcp";
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const rows = (ref) => new Map([...(blocksOf(git("show", `${ref}:README.md`), "README.md").get("tools")?.text ?? "").matchAll(/^\| `([^`]+)` \| (.*) \|$/gm)].map(([, name, text]) => [name, text]));

async function definitions(names) {
  const response = await fetch(server, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`${server} answered HTTP ${response.status}`);
  const text = await response.text();
  const { tools } = JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text).result;
  const missing = names.filter((name) => !tools.some((tool) => tool.name === name));
  if (missing.length) throw new Error(`${server} does not offer ${missing.join(", ")}`);
  return tools.filter(({ name }) => names.includes(name)).map(({ name, title, description, inputSchema }) => ({ name, title, description, inputSchema }));
}

const [base, folder] = process.argv.slice(2);
if (!base || !folder) {
  console.error("usage: node scripts/changed-tools.mjs <base ref> <folder>");
  process.exit(2);
}
const [before, after] = [rows(base), rows("HEAD")];
const names = [...after.keys()].filter((name) => before.get(name) !== after.get(name));
if (names.length) {
  const tools = await definitions(names);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "tools.json"), `${JSON.stringify(tools, null, 2)}\n`);
  writeFileSync(join(folder, "changes.diff"), git("diff", base, "HEAD", "--", "README.md", "docs/guide"));
  console.log(names.join(" "));
}
