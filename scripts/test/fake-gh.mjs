// A gh on PATH that answers from a state file, so the scripts run as they do in a workflow.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const program = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const file = path.join(__dirname, "state.json");
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
state.calls.push(args);
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const fail = (text) => { save(); console.error(text); process.exit(1); };
const url = args.find((arg) => arg.startsWith("repos/")) ?? "";
if (args[0] === "api" && url.includes("/releases/tags/")) {
  if (state.broken) fail("gh: Server Error (HTTP 500)");
  if (!state.releases.some((release) => release.tag_name === url.split("/").at(-1))) fail("gh: Not Found (HTTP 404)");
} else if (args[0] === "api" && url.includes("/matching-refs/tags/")) {
  const prefix = url.split("/").at(-1);
  console.log(JSON.stringify([state.tags.filter((tag) => tag.startsWith(prefix)).map((tag) => ({ ref: "refs/tags/" + tag }))]));
} else if (args[0] === "release" && args[1] === "create") {
  state.releases.push({ tag_name: args[2] });
} else fail("fake gh does not know: " + args.join(" "));
save();
`;

export function fakeGh(t, { tags = [], broken = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, "gh"), program);
  // Without this the parent folder's package.json could make the program an ES module.
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  chmodSync(join(dir, "gh"), 0o755);
  writeFileSync(join(dir, "state.json"), JSON.stringify({ tags, releases: [], broken, calls: [] }));
  return {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "LambdaTest/embody", GITHUB_ACTIONS: "" },
    state: () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8")),
  };
}
