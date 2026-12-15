import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
const run = (home, ...args) =>
  execFileSync(process.execPath, [cli, ...args], { env: { ...process.env, EMBODY_SKILL_HOME: home }, stdio: "pipe" });

test("installs both skills for every agent, then removes only its own", () => {
  const home = mkdtempSync(join(tmpdir(), "embody-"));
  const other = join(home, ".claude/skills/other/SKILL.md");
  mkdirSync(join(home, ".claude/skills/other"), { recursive: true });
  writeFileSync(other, "keep me");
  mkdirSync(join(home, ".claude/skills/embody"), { recursive: true });
  writeFileSync(join(home, ".claude/skills/embody/stale.md"), "old");

  run(home);
  for (const agent of [".claude", ".agents", ".gemini"]) {
    assert.ok(existsSync(join(home, agent, "skills/embody/SKILL.md")));
    assert.ok(existsSync(join(home, agent, "skills/embody/references/errors.md")));
    assert.ok(existsSync(join(home, agent, "skills/embody-browser/scripts/check.mjs")));
  }
  assert.ok(!existsSync(join(home, ".claude/skills/embody/stale.md")));

  run(home, "uninstall");
  assert.ok(!existsSync(join(home, ".claude/skills/embody")));
  assert.ok(existsSync(other));
});

test("an unknown command fails", () => {
  assert.throws(() => run(tmpdir(), "nope"));
});
