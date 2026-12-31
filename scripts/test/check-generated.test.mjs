import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../check-generated.mjs", import.meta.url));
const block = (name, text) => `<!-- generated:${name}:start (from agent-infra-mcp; edit there, not here) -->\n${text}\n<!-- generated:${name}:end -->\n`;
const readme = `# Embody\n\nIntro\n\n${block("tools", "| `look` | Look |")}\nOutro\n`;
const start = {
  "README.md": readme,
  "docs/guide/README.md": "index\n",
  "docs/guide/apps.md": "apps\n",
  "docs/free-trial.md": "trial\n",
  ".agents/skills/embody/references/apps.md": "apps\n",
  ".claude/skills/embody/references/apps.md": "apps\n",
  ".agents/skills/embody/references/free-trial.md": "trial\n",
  "sdk/src/index.ts": "export {}\n",
};

function check(t, before, after, args = ["--base", "HEAD^"]) {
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
const fails = (result, ...errors) => assert.deepEqual(result, { status: 1, errors });

test("hand-written text may change, around a block too", (t) => {
  passes(check(t, start, {
    "README.md": readme.replace("Intro", "New intro").replace("Outro", "New\n\noutro"),
    "docs/guide/README.md": "new index\n",
    "docs/free-trial.md": "new trial\n",
    ".agents/skills/embody/references/free-trial.md": "new trial\n",
  }));
});

test("a change inside a block fails and names the file and the repository", (t) => {
  fails(check(t, start, { "README.md": readme.replace("Look |", "Look at it |") }), 'README.md: the "tools" block changed: edit this in agent-infra-mcp');
});

test("removing a block, or its file, fails", (t) => {
  fails(check(t, start, { "README.md": "# Embody\n" }), 'README.md: the "tools" block is gone: edit this in agent-infra-mcp');
  fails(check(t, start, { "README.md": null }), 'README.md: the "tools" block is gone: edit this in agent-infra-mcp');
});

test("changed, new and deleted generated files fail", (t) => {
  fails(
    check(t, start, {
      "docs/guide/apps.md": null,
      "docs/guide/new.md": "new\n",
      ".agents/skills/embody/references/apps.md": "mine\n",
      ".claude/skills/embody/references/new.md": "new\n",
      "sdk/src/index.ts": "export default 1\n",
      "sdk/new.ts": "\n",
    }),
    ".agents/skills/embody/references/apps.md is generated: edit this in agent-infra-mcp",
    ".claude/skills/embody/references/new.md is generated: edit this in agent-infra-mcp",
    "docs/guide/apps.md is generated: edit this in agent-infra-mcp",
    "docs/guide/new.md is generated: edit this in agent-infra-mcp",
    "sdk/new.ts is generated: edit this in agent-infra-sdk",
    "sdk/src/index.ts is generated: edit this in agent-infra-sdk",
  );
});

test("the pull request that introduces a block passes", (t) => {
  passes(check(t, { ...start, "README.md": "# Embody\n" }, { "README.md": readme }));
});

test("a push only checks that the markers match", (t) => {
  passes(check(t, start, { "README.md": readme.replace("Look |", "Look at it |") }, []));
  fails(check(t, start, { "README.md": readme.replace("<!-- generated:tools:end -->\n", "") }, []), 'README.md: block "tools" has no end');
  const [, line] = check(t, start, { "README.md": readme.replace("tools:start (from agent-infra-mcp; edit there, not here)", "tools:start") }, []).errors[0].split(": ");
  assert.equal(line, "not a generated marker as the sync writes it");
});
