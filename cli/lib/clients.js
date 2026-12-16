import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import { addTomlTable, readJson, removeTomlTable, tomlTable, writeJson } from "./config-files.js";
import { SERVER_NAME as NAME } from "./env.js";

const run = (command, args) =>
  spawnSync(command, args, { encoding: "utf8", shell: platform() === "win32", timeout: 60_000 });
const hasCli = (command) => run(command, ["--version"]).status === 0;
const ok = (result, what) => {
  if (result.status !== 0) throw new Error(`${what} failed: ${(result.stderr || result.stdout || result.error?.message || "").trim().split("\n")[0]}`);
};

const jsonEntry = (path, key, field) => ({
  current: () => readJson(path)[key]?.[NAME]?.[field],
  add(url) {
    const config = readJson(path);
    config[key] = { ...config[key], [NAME]: { [field]: url } };
    writeJson(path, config);
  },
  remove() {
    const config = readJson(path);
    if (!config[key]?.[NAME]) return;
    delete config[key][NAME];
    writeJson(path, config);
  },
});

const vscodeUserDir = (home) =>
  platform() === "darwin"
    ? join(home, "Library", "Application Support", "Code", "User")
    : platform() === "win32"
      ? join(process.env.APPDATA || join(home, "AppData", "Roaming"), "Code", "User")
      : join(home, ".config", "Code", "User");

// Each client: whether it is installed, the URL it has for the server now, and how to add and remove it. The client
// signs the person in itself (OAuth in the browser) the first time it uses the server.
export const clients = (home) => [
  {
    id: "claude",
    name: "Claude Code",
    present: () => hasCli("claude"),
    current() {
      const result = run("claude", ["mcp", "get", NAME]);
      if (result.status !== 0) return undefined;
      return /https?:\/\/\S+/.exec(result.stdout)?.[0] ?? "(unknown)";
    },
    add: (url) => ok(run("claude", ["mcp", "add", "--scope", "user", "--transport", "http", NAME, url]), "claude mcp add"),
    remove: () => ok(run("claude", ["mcp", "remove", "--scope", "user", NAME]), "claude mcp remove"),
    next: "in Claude Code run /mcp, pick embody and choose Authenticate",
  },
  {
    id: "cursor",
    name: "Cursor",
    present: () => existsSync(join(home, ".cursor")),
    ...jsonEntry(join(home, ".cursor", "mcp.json"), "mcpServers", "url"),
    next: "Cursor asks you to sign in the first time it uses embody",
  },
  {
    id: "vscode",
    name: "VS Code",
    present: () => hasCli("code"),
    current: () => jsonEntry(join(vscodeUserDir(home), "mcp.json"), "servers", "url").current(),
    add: (url) => ok(run("code", ["--add-mcp", JSON.stringify({ name: NAME, type: "http", url })]), "code --add-mcp"),
    remove: () => jsonEntry(join(vscodeUserDir(home), "mcp.json"), "servers", "url").remove(),
    next: "VS Code asks you to sign in the first time Copilot uses embody",
  },
  {
    id: "codex",
    name: "Codex CLI",
    present: () => existsSync(join(home, ".codex")),
    current: () => tomlTable(join(home, ".codex", "config.toml"), NAME)?.url ?? (tomlTable(join(home, ".codex", "config.toml"), NAME) ? "(unknown)" : undefined),
    add: (url) => addTomlTable(join(home, ".codex", "config.toml"), NAME, url),
    remove: () => removeTomlTable(join(home, ".codex", "config.toml"), NAME),
    next: "run `codex mcp login embody` to sign in",
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    present: () => existsSync(join(home, ".gemini")),
    ...jsonEntry(join(home, ".gemini", "settings.json"), "mcpServers", "httpUrl"),
    next: "Gemini CLI asks you to sign in the first time it uses embody",
  },
];

// Claude Desktop takes remote servers only as connectors in the Claude app, so setup can only say how.
export const claudeDesktopPresent = (home) =>
  existsSync(platform() === "darwin" ? join(home, "Library", "Application Support", "Claude") : join(home, ".config", "Claude"));
