import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/next-version.mjs", import.meta.url));
const next = (...args) => {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : `exit ${r.status}`;
};

test("the next release version", () => {
  assert.equal(next("0.1.0", "0.1.0", "patch"), "0.1.1");
  assert.equal(next("0.1.5", "0.1.0", "minor"), "0.2.0");
  assert.equal(next("0.1.0", "0.1.0", "major"), "1.0.0");
  assert.equal(next("0.1.0", "0.2.0", "patch"), "0.2.0", "a higher version in package.json wins");
  assert.equal(next("0.0.0", "0.1.0", "patch"), "0.1.0", "first publish takes package.json");
  assert.equal(next("0.1.0", "0.1.0", "patch", "0.3.0"), "0.3.0");
  assert.equal(next("0.2.0", "0.1.0", "patch", "0.1.9"), "exit 1", "never at or below npm");
  assert.equal(next("0.2.0", "0.1.0", "patch", "0.2.0"), "exit 1");
});
