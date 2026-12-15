import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// JSON config files are merged, never replaced: only the one server entry changes, and the first change keeps a
// copy of the file as it was. A file that is not plain JSON (comments, trailing commas) is left alone.
export function readJson(path) {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  throw new Error(`${path} is not plain JSON, so it was left unchanged; add the server by hand`);
}

export function writeJson(path, value) {
  backup(path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function backup(path) {
  const copy = `${path}.embody-backup`;
  if (existsSync(path) && !existsSync(copy)) copyFileSync(path, copy);
}

// Codex's config.toml: one [mcp_servers.<name>] table, added or removed as a block, the rest left byte for byte.
const header = (name) => new RegExp(`^\\[mcp_servers\\.("?)${name}\\1\\]\\s*$`);

export function tomlTable(path, name) {
  if (!existsSync(path)) return undefined;
  const lines = readFileSync(path, "utf8").split("\n");
  const start = lines.findIndex((line) => header(name).test(line.trim()));
  if (start < 0) return undefined;
  let end = lines.findIndex((line, i) => i > start && /^\s*\[/.test(line));
  if (end < 0) end = lines.length;
  const url = lines.slice(start + 1, end).map((l) => /^\s*url\s*=\s*"([^"]*)"/.exec(l)?.[1]).find(Boolean);
  return { lines, start, end, url };
}

export function addTomlTable(path, name, url) {
  backup(path);
  mkdirSync(dirname(path), { recursive: true });
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const sep = !text ? "" : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  writeFileSync(path, `${text}${sep}[mcp_servers.${name}]\nurl = "${url}"\n`);
}

export function removeTomlTable(path, name) {
  const table = tomlTable(path, name);
  if (!table) return false;
  backup(path);
  const { lines, start, end } = table;
  let from = start;
  while (from > 0 && lines[from - 1].trim() === "") from--;
  const before = lines.slice(0, from);
  const after = lines.slice(end);
  while (after.length && after[after.length - 1].trim() === "") after.pop();
  const kept = before.length && after.length ? [...before, "", ...after] : [...before, ...after];
  writeFileSync(path, kept.length ? `${kept.join("\n")}\n` : "");
  return true;
}
