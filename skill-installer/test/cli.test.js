import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
const run = (home, ...args) => {
  const r = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, EMBODY_SKILL_HOME: home }, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
};
const home = (...agents) => {
  const dir = mkdtempSync(join(tmpdir(), "embody-"));
  for (const agent of agents) mkdirSync(join(dir, agent));
  return dir;
};
const installed = (dir, folder) =>
  existsSync(join(dir, folder, "skills/embody/SKILL.md")) &&
  existsSync(join(dir, folder, "skills/embody/references/errors.md")) &&
  existsSync(join(dir, folder, "skills/embody-browser/scripts/check.mjs"));

test("installs for every present agent, updates its own folders, then removes only its own", () => {
  const dir = home(".claude", ".codex", ".gemini");
  const other = join(dir, ".claude/skills/other/SKILL.md");
  mkdirSync(join(dir, ".claude/skills/other"), { recursive: true });
  writeFileSync(other, "keep me");

  assert.equal(run(dir).code, 0);
  assert.ok(installed(dir, ".claude"));
  assert.ok(installed(dir, ".agents"));
  assert.ok(!existsSync(join(dir, ".gemini/skills")));
  assert.match(readFileSync(join(dir, ".claude/skills/embody/.embody-skill"), "utf8"), /@testmuai\/embody-skill@/);

  writeFileSync(join(dir, ".claude/skills/embody/stale.md"), "old");
  const update = run(dir);
  assert.equal(update.code, 0);
  assert.match(update.out, /skills\/embody \(updated\)/);
  assert.ok(!existsSync(join(dir, ".claude/skills/embody/stale.md")));

  assert.equal(run(dir, "uninstall").code, 0);
  assert.ok(!existsSync(join(dir, ".claude/skills/embody")));
  assert.ok(!existsSync(join(dir, ".agents/skills/embody-browser")));
  assert.ok(existsSync(other));
});

test("skips agents that are not installed and says so", () => {
  const dir = home(".claude");
  const { code, out } = run(dir);
  assert.equal(code, 0);
  assert.ok(installed(dir, ".claude"));
  assert.ok(!existsSync(join(dir, ".agents")));
  assert.ok(!existsSync(join(dir, ".gemini")));
  assert.match(out, /skipped Codex CLI/);
  assert.match(out, /skipped Gemini CLI/);
});

test("Gemini CLI alone installs into ~/.agents/skills", () => {
  const dir = home(".gemini");
  assert.equal(run(dir).code, 0);
  assert.ok(installed(dir, ".agents"));
  assert.ok(!existsSync(join(dir, ".gemini/skills")));
});

test("fails when no agent is installed", () => {
  const dir = home();
  const { code, out } = run(dir);
  assert.equal(code, 1);
  assert.match(out, /No supported agent found/);
  assert.ok(!existsSync(join(dir, ".claude")));
});

test("refuses a same-named folder it did not create, replaces it with --force", () => {
  const dir = home(".claude");
  const mine = join(dir, ".claude/skills/embody/SKILL.md");
  mkdirSync(join(dir, ".claude/skills/embody"), { recursive: true });
  writeFileSync(mine, "my own skill");

  const refused = run(dir);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /refused .*skills\/embody: not installed by/);
  assert.equal(readFileSync(mine, "utf8"), "my own skill");
  assert.ok(existsSync(join(dir, ".claude/skills/embody-browser/SKILL.md")));

  const uninstall = run(dir, "uninstall");
  assert.equal(uninstall.code, 1);
  assert.equal(readFileSync(mine, "utf8"), "my own skill");
  assert.ok(!existsSync(join(dir, ".claude/skills/embody-browser")));

  const forced = run(dir, "--force");
  assert.equal(forced.code, 0);
  assert.match(forced.out, /skills\/embody \(replaced your folder, --force\)/);
  assert.ok(installed(dir, ".claude"));
});

test("uninstall --force removes an unmarked folder", () => {
  const dir = home(".claude");
  mkdirSync(join(dir, ".claude/skills/embody"), { recursive: true });
  assert.equal(run(dir, "uninstall", "--force").code, 0);
  assert.ok(!existsSync(join(dir, ".claude/skills/embody")));
});

test("without bundled skills it asks for npm run bundle", () => {
  const pkg = mkdtempSync(join(tmpdir(), "embody-pkg-"));
  copyFileSync(cli, join(pkg, "cli.js"));
  copyFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), join(pkg, "package.json"));
  const r = spawnSync(process.execPath, [join(pkg, "cli.js")], { env: { ...process.env, EMBODY_SKILL_HOME: home(".claude") }, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), "The skills are not bundled. Run `npm run bundle` first.");
});

test("an unknown command fails", () => {
  assert.equal(run(home(), "nope").code, 1);
});
