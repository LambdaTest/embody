import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const skill = ".agents/skills/embody/SKILL.md";

// A copy of this repository with a sync on top that adds the tool set_battery.
function synced(t) {
  const dir = mkdtempSync(join(tmpdir(), "draft-prose-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root });
  execFileSync("tar", ["-xf", "-", "-C", dir], { input: execFileSync("tar", ["-cf", "-", "--null", "-T", "-"], { cwd: root, input: files, maxBuffer: 1 << 28 }) });
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "-q");
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) git("config", key, value);
  const edit = (path, change) => writeFileSync(join(dir, path), change(readFileSync(join(dir, path), "utf8")));
  git("add", "-A");
  git("commit", "-qm", "main");
  edit("README.md", (text) => text.replace("<!-- generated:tools:end -->", "| `set_battery` | Set the battery level. |\n<!-- generated:tools:end -->"));
  git("commit", "-qam", "sync");
  const patch = join(dir, ".git", "prose.patch");
  return {
    dir,
    git,
    commit(path, change) {
      edit(path, change);
      writeFileSync(patch, git("diff"));
      git("checkout", "-q", ".");
      const { status, stderr } = spawnSync(join(dir, "scripts/commit-prose.sh"), [patch], { cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "" } });
      return { status, stderr };
    },
  };
}

test("drafted prose becomes one commit, mirrored to .claude", (t) => {
  const repo = synced(t);
  assert.deepEqual(repo.commit(skill, (text) => `${text}\nUse \`set_battery\` to test low-battery screens.\n`), { status: 0, stderr: "" });
  assert.equal(repo.git("diff", "--name-only", "HEAD^", "HEAD"), `${skill}\n.claude/skills/embody/SKILL.md\n`);
  assert.equal(repo.git("rev-list", "--count", "HEAD").trim(), "3");
});

test("a draft inside a generated block, in another file or with a key is refused", (t) => {
  const repo = synced(t);
  const block = repo.commit("README.md", (text) => text.replace("Set the battery level.", "Set it."));
  assert.equal(block.status, 1);
  assert.match(block.stderr, /README\.md: the "tools" block changed: edit this in agent-infra-mcp/);
  const other = synced(t).commit("docs/guide/apps.md", (text) => `${text}\nMore\n`);
  assert.equal(other.status, 1);
  assert.match(other.stderr, /may not change: docs\/guide\/apps\.md/);
  assert.equal(synced(t).commit(skill, (text) => `${text}\nsk-ant-example\n`).status, 1);
});

test("only the added and changed tools are drafted, with their live definitions", async (t) => {
  const { dir, git } = synced(t);
  const names = ["look", "set_battery"];
  const server = createServer((request, response) => {
    const tools = names.map((name) => ({ name, title: name, description: `${name} it`, inputSchema: { type: "object" }, outputSchema: {} }));
    response.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools } })}\n\n`);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const run = async (base) => {
    const child = spawn(process.execPath, ["scripts/changed-tools.mjs", base, ".sync"], { cwd: dir, env: { ...process.env, EMBODY_MCP_URL: `http://127.0.0.1:${server.address().port}/mcp` } });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    const [status] = await once(child, "close");
    return [status, output.trim()];
  };
  assert.deepEqual(await run("HEAD"), [0, ""]);
  assert.ok(!existsSync(join(dir, ".sync")));
  assert.deepEqual(await run("HEAD^"), [0, "set_battery"]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, ".sync/tools.json"), "utf8")), [{ name: "set_battery", title: "set_battery", description: "set_battery it", inputSchema: { type: "object" } }]);
  assert.match(readFileSync(join(dir, ".sync/changes.diff"), "utf8"), /^\+\| `set_battery`/m);
  assert.equal(git("status", "--short"), "", ".sync is ignored");
  names.pop();
  assert.equal((await run("HEAD^"))[0], 1, "a tool that is not live is not documented");
});
