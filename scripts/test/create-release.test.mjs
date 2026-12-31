import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fakeGh } from "./fake-gh.mjs";

const create = (gh, tag) => {
  const { status, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("../create-release.mjs", import.meta.url)), tag], { encoding: "utf8", env: gh.env });
  return { status, stderr, made: gh.state().calls.filter(([command, action]) => command === "release" && action === "create") };
};
const startTag = ([call]) => call[call.indexOf("--notes-start-tag") + 1];

test("notes start at the previous tag of the same kind", (t) => {
  const tags = ["cli-v0.1.9", "cli-v0.1.10", "cli-v0.1.11", "sdk-v0.1.1", "sdk-v0.1.2", "v0.1.2"];
  const cli = create(fakeGh(t, { tags }), "cli-v0.1.11");
  assert.equal(startTag(cli.made), "cli-v0.1.10", "by version, not by text");
  assert.ok(cli.made[0].includes("--verify-tag") && cli.made[0].includes("--latest=true"));
  const sdk = create(fakeGh(t, { tags }), "sdk-v0.1.2");
  assert.equal(startTag(sdk.made), "sdk-v0.1.1");
  assert.ok(sdk.made[0].includes("--latest=false"));
});

test("the first release of a kind does not list another package's changes", (t) => {
  const { made } = create(fakeGh(t, { tags: ["cli-v0.1.9", "mcp-v0.1.9"] }), "mcp-v0.1.9");
  assert.ok(!made[0].includes("--generate-notes") && made[0].includes("--notes"));
});

test("a second run leaves the release alone, and an outage is not taken for a missing one", (t) => {
  const gh = fakeGh(t, { tags: ["mcp-v0.1.8", "mcp-v0.1.9"] });
  assert.equal(create(gh, "mcp-v0.1.9").made.length, 1);
  const again = create(gh, "mcp-v0.1.9");
  assert.deepEqual([again.status, again.made.length], [0, 1]);
  const down = create(fakeGh(t, { broken: true }), "mcp-v0.1.9");
  assert.deepEqual([down.status, down.made.length], [1, 0]);
  assert.equal(create(fakeGh(t), "v0.1.2").status, 2);
});
