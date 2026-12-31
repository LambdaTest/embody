// Text generated in agent-infra-mcp and agent-infra-sdk is edited there: a change made here is lost at the next sync.
//   node scripts/check-generated.mjs                every generated block has one start and one end
//   node scripts/check-generated.mjs --base <ref>   and nothing generated changed between <ref> and HEAD
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

const marker = /^<!-- generated:([\w-]+):(start|end)(?: \(from ([\w-]+); edit there, not here\))? -->$/;

// The blocks of a file by name, with the repository each comes from. Throws on a missing or unmatched marker.
export function blocksOf(text, file) {
  const blocks = new Map();
  let open;
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.includes("<!-- generated:")) {
      open?.lines.push(line);
      continue;
    }
    const at = `${file}:${index + 1}`;
    const [, name, kind, source] = marker.exec(line) ?? [];
    if (!name || (kind === "start") !== Boolean(source)) throw new Error(`${at}: not a generated marker as the sync writes it: ${line}`);
    if (kind === "start") {
      if (open) throw new Error(`${at}: block "${name}" starts inside block "${open.name}"`);
      if (blocks.has(name)) throw new Error(`${at}: a second block "${name}"`);
      open = { name, source, lines: [] };
      continue;
    }
    if (open?.name !== name) throw new Error(`${at}: the end of block "${name}" has no start`);
    blocks.set(name, { source: open.source, text: open.lines.join("\n") });
    open = undefined;
  }
  if (open) throw new Error(`${file}: block "${open.name}" has no end`);
  return blocks;
}

// Where a wholly generated file comes from. A skill reference is generated when docs/guide has the same page; the
// others (free-trial.md) are written here.
export function sourceOf(path, isFile) {
  if (path.startsWith("sdk/")) return "agent-infra-sdk";
  const [, reference] = /^\.(?:agents|claude)\/skills\/embody\/references\/([^/]+\.md)$/.exec(path) ?? [];
  const page = reference ? `docs/guide/${reference}` : path;
  if (!/^docs\/guide\/[^/]+\.md$/.test(page) || basename(page) === "README.md") return undefined;
  return !reference || isFile(page) ? "agent-infra-mcp" : undefined;
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
const lines = (text) => text.split("\n").filter(Boolean);

function changes(base) {
  const show = (ref, path) => {
    try {
      return git("show", `${ref}:${path}`);
    } catch {
      return undefined;
    }
  };
  const isFile = (path) => show(base, path) !== undefined || show("HEAD", path) !== undefined;
  const found = [];
  for (const path of git("diff", "-z", "--name-only", "--no-renames", base, "HEAD").split("\0").filter(Boolean)) {
    const source = sourceOf(path, isFile);
    if (source) {
      found.push(`${path} is generated: edit this in ${source}`);
      continue;
    }
    const before = show(base, path);
    if (!before?.includes("<!-- generated:")) continue;
    const now = blocksOf(show("HEAD", path) ?? "", path);
    for (const [name, block] of blocksOf(before, path)) {
      if (now.get(name)?.text !== block.text) found.push(`${path}: the "${name}" block ${now.has(name) ? "changed" : "is gone"}: edit this in ${block.source}`);
    }
  }
  return found;
}

function main([flag, base]) {
  if (flag && (flag !== "--base" || !base)) throw new Error("usage: node scripts/check-generated.mjs [--base <ref>]");
  const problems = [];
  if (base) git("rev-parse", "--verify", `${base}^{commit}`);
  for (const path of lines(git("ls-files", "*.md", "llms.txt")).filter((file) => !file.startsWith("sdk/") && existsSync(file))) {
    const text = readFileSync(path, "utf8");
    try {
      blocksOf(text, path);
    } catch (error) {
      problems.push(error.message);
    }
  }
  if (base && !problems.length) problems.push(...changes(base));
  if (!problems.length) return console.log("Generated text is untouched");
  for (const problem of problems) console.error(process.env.GITHUB_ACTIONS ? `::error::${problem}` : problem);
  process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
