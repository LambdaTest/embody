import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../check-generated.mjs", import.meta.url));
const generated = (text) => `<!-- Generated from agent-infra-mcp: edit there, not here. -->\n${text}\n`;
const start = {
  "README.md": "# Embody\n",
  "docs/guide/README.md": "index\n",
  "docs/guide/apps.md": generated("apps"),
  "docs/guide/tools.md": generated("tools"),
  ".agents/skills/embody/references/apps.md": generated("apps"),
  ".claude/skills/embody/references/apps.md": generated("apps"),
  ".agents/skills/embody/references/free-trial.md": "trial\n",
  "sdk/src/index.ts": "export {}\n",
};

function check(t, after, { before = start, args = ["HEAD^"] } = {}) {
  const repo = mkdtempSync(join(tmpdir(), "check-generated-"));
  t.after(() => rmSync(repo, { recursive: true }));
  const git = (...rest) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...rest], { cwd: repo });
  const commit = (files) => {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) rmSync(join(repo, path));
      else {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), text);
      }
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "change");
  };
  git("init", "-q");
  commit(before);
  commit(after);
  const result = spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "" } });
  return { status: result.status, errors: result.stderr.trim().split("\n").filter(Boolean) };
}
const passes = (result) => assert.deepEqual(result, { status: 0, errors: [] });

test("hand-written files may change", (t) => {
  passes(check(t, {
    "README.md": "# New\n",
    "docs/guide/README.md": "new index\n",
    "docs/new.md": "new\n",
    ".agents/skills/embody/references/free-trial.md": "new trial\n",
  }));
});

test("changed, new and deleted generated files fail, without their header too", (t) => {
  const { status, errors } = check(t, {
    "docs/guide/apps.md": null,
    "docs/guide/new.md": "new\n",
    "docs/guide/tools.md": "mine\n",
    ".agents/skills/embody/references/apps.md": generated("mine"),
    "sdk/new.ts": "\n",
    "sdk/src/index.ts": "export default 1\n",
  });
  assert.equal(status, 1);
  assert.deepEqual(errors, [
    ".agents/skills/embody/references/apps.md is generated: edit this in agent-infra-mcp",
    "docs/guide/apps.md is generated: edit this in agent-infra-mcp",
    "docs/guide/new.md is generated: edit this in agent-infra-mcp",
    "docs/guide/tools.md is generated: edit this in agent-infra-mcp",
    "sdk/new.ts is generated: edit this in agent-infra-sdk",
    "sdk/src/index.ts is generated: edit this in agent-infra-sdk",
  ]);
});

test("the pull request that marks a page as generated passes", (t) => {
  const { "docs/guide/tools.md": _, ...before } = start;
  passes(check(t, start, { before: { ...before, "docs/guide/apps.md": "apps\n" } }));
});

test("a base that does not exist fails", (t) => {
  assert.equal(check(t, {}, { args: ["nowhere"] }).status, 1);
  assert.equal(check(t, {}, { args: [] }).status, 2);
});
