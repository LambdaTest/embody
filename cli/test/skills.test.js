import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/embody.js", import.meta.url));
// No client CLIs on PATH, so these tests touch only the skills under the fake home.
const noClis = mkdtempSync(join(tmpdir(), "embody-path-"));
const run = (home, ...args) => {
  const r = spawnSync(process.execPath, [cli, ...args, "--no-mcp"], { env: { ...process.env, EMBODY_HOME: home, PATH: noClis }, encoding: "utf8" });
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

  const first = run(dir);
  assert.equal(first.code, 0);
  assert.doesNotMatch(first.out, /not installed;/);
  assert.ok(installed(dir, ".claude"));
  assert.ok(installed(dir, ".agents"));
  assert.ok(!existsSync(join(dir, ".gemini/skills")));
  assert.match(readFileSync(join(dir, ".claude/skills/embody/.embody-skill"), "utf8"), /@testmuai\/embody@/);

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

test("skips the skills when no agent is installed", () => {
  const dir = home();
  const { code, out } = run(dir);
  assert.equal(code, 0);
  assert.match(out, /skipped skills: no Claude Code, Codex CLI or Gemini CLI found/);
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
  assert.match(refused.out, /\n1 skill not installed; rerun with --force to replace it\n/);
  assert.equal(readFileSync(mine, "utf8"), "my own skill");
  assert.ok(existsSync(join(dir, ".claude/skills/embody-browser/SKILL.md")));

  const uninstall = run(dir, "uninstall");
  assert.equal(uninstall.code, 1);
  assert.match(uninstall.out, /\n1 skill not removed; rerun with --force to remove it\n/);
  assert.equal(readFileSync(mine, "utf8"), "my own skill");
  assert.ok(!existsSync(join(dir, ".claude/skills/embody-browser")));

  const forced = run(dir, "--force");
  assert.equal(forced.code, 0);
  assert.match(forced.out, /skills\/embody \(replaced your folder, --force\)/);
  assert.doesNotMatch(forced.out, /not installed;/);
  assert.ok(installed(dir, ".claude"));
});

test("the closing line counts every refused folder", () => {
  const dir = home(".claude", ".codex");
  for (const folder of [".claude", ".agents"]) {
    mkdirSync(join(dir, folder, "skills/embody"), { recursive: true });
    writeFileSync(join(dir, folder, "skills/embody/SKILL.md"), "my own skill");
  }
  const { code, out } = run(dir);
  assert.equal(code, 1);
  assert.match(out, /\n2 skills not installed; rerun with --force to replace them\n/);
});

// What the curl + tar command in the main README leaves: our files, no marker.
const bundled = fileURLToPath(new URL("../skills", import.meta.url));
const readmeInstall = (dir) => {
  for (const skill of ["embody", "embody-browser"]) cpSync(join(bundled, skill), join(dir, ".claude/skills", skill), { recursive: true });
};

test("treats a README-installed folder as its own: updates and removes it without --force", () => {
  const dir = home(".claude");
  readmeInstall(dir);
  const update = run(dir);
  assert.equal(update.code, 0);
  assert.match(update.out, /skills\/embody \(updated\)/);
  assert.match(update.out, /skills\/embody-browser \(updated\)/);
  assert.ok(existsSync(join(dir, ".claude/skills/embody/.embody-skill")));

  const fresh = home(".claude");
  readmeInstall(fresh);
  assert.equal(run(fresh, "uninstall").code, 0);
  assert.ok(!existsSync(join(fresh, ".claude/skills/embody")));
  assert.ok(!existsSync(join(fresh, ".claude/skills/embody-browser")));
});

const ourMeta = "metadata:\n  author: TestMu AI\n";
for (const [label, skillMd] of [
  ["a different author", "---\nname: embody\nmetadata:\n  author: Someone Else\n---\n"],
  ["a name for the other skill", `---\nname: embody-browser\n${ourMeta}---\n`],
  ["author outside metadata", "---\nname: embody\nauthor: TestMu AI\nowner:\n  author: TestMu AI\n---\n"],
  ["no frontmatter", `name: embody\n${ourMeta}`],
  ["our lines only below the frontmatter", `---\nname: mine\n---\nname: embody\n${ourMeta}`],
  ["no SKILL.md", null],
]) {
  test(`refuses an unmarked folder with ${label}`, () => {
    const dir = home(".claude");
    const folder = join(dir, ".claude/skills/embody");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, skillMd === null ? "notes.md" : "SKILL.md");
    const content = skillMd ?? "my notes";
    writeFileSync(file, content);

    const install = run(dir);
    assert.equal(install.code, 1);
    assert.match(install.out, /refused .*skills\/embody: not installed by/);
    assert.equal(run(dir, "uninstall").code, 1);
    assert.equal(readFileSync(file, "utf8"), content);
    assert.ok(!existsSync(join(folder, ".embody-skill")));
  });
}

test("uninstall --force removes an unmarked folder", () => {
  const dir = home(".claude");
  mkdirSync(join(dir, ".claude/skills/embody"), { recursive: true });
  assert.equal(run(dir, "uninstall", "--force").code, 0);
  assert.ok(!existsSync(join(dir, ".claude/skills/embody")));
});

test("without bundled skills it asks for npm run bundle", () => {
  const pkg = mkdtempSync(join(tmpdir(), "embody-pkg-"));
  for (const dir of ["bin", "lib"]) cpSync(fileURLToPath(new URL(`../${dir}`, import.meta.url)), join(pkg, dir), { recursive: true });
  copyFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), join(pkg, "package.json"));
  const r = spawnSync(process.execPath, [join(pkg, "bin/embody.js"), "--no-mcp"], { env: { ...process.env, EMBODY_HOME: home(".claude"), PATH: noClis }, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), "The skills are not bundled. Run `npm run bundle` first.");
});

test("an unknown command fails", () => {
  assert.equal(run(home(), "nope").code, 1);
});

test("embody-skill installs and removes the skills, and never touches MCP clients", () => {
  const dir = home(".claude", ".cursor");
  const skill = fileURLToPath(new URL("../bin/embody-skill.js", import.meta.url));
  const runSkill = (...args) =>
    spawnSync(process.execPath, [skill, ...args], { env: { ...process.env, EMBODY_HOME: dir, PATH: noClis }, encoding: "utf8" });
  const install = runSkill();
  assert.equal(install.status, 0, install.stdout + install.stderr);
  assert.ok(installed(dir, ".claude"));
  assert.ok(!existsSync(join(dir, ".cursor/mcp.json")), "no MCP entry written");
  assert.doesNotMatch(install.stdout, /MCP server/);
  assert.equal(runSkill("uninstall").status, 0);
  assert.ok(!existsSync(join(dir, ".claude/skills/embody")));
});
