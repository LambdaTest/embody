import assert from "node:assert/strict";
import { test } from "node:test";
import { matching, run } from "./index.mjs";

const disks = [
  { id: "d1", name: "node_modules", kind: "sticky", repository: "acme/api", in_use: false },
  { id: "d2", name: "docker", kind: "docker", repository: "acme/api", in_use: true },
  { id: "d3", name: "git", kind: "git", repository: "ACME/API", in_use: false },
  { id: "d4", name: "node_modules", kind: "sticky", repository: "acme/web", in_use: false },
  { id: "d5", name: null, kind: null, repository: null, in_use: false },
];

function fakeApi(deleteStatus = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push(`${init.method ?? "GET"} ${new URL(url).pathname}`);
    assert.match(init.headers.authorization, /^Basic /);
    if (!init.method) return new Response(JSON.stringify({ count: 3, disks }), { status: 200 });
    const id = new URL(url).pathname.split("/").pop();
    const status = deleteStatus[id] ?? 204;
    return new Response(status === 204 ? null : "", { status });
  };
  return { calls, fetch };
}

const env = (inputs) => ({ LT_USERNAME: "u", LT_ACCESS_KEY: "k", INPUT_REPOSITORY: "acme/api", ...inputs });

test("matching picks one repository's disks, without case, by kind and name", () => {
  assert.deepEqual(matching(disks, { repository: "acme/api", kinds: [], name: "" }).map((d) => d.id), ["d1", "d2", "d3"]);
  assert.deepEqual(matching(disks, { repository: "acme/api", kinds: ["sticky"], name: "" }).map((d) => d.id), ["d1"]);
  assert.deepEqual(matching(disks, { repository: "acme/web", kinds: [], name: "node_modules" }).map((d) => d.id), ["d4"]);
});

test("deletes the repository's disks and skips the one a running job uses", async () => {
  const api = fakeApi();
  const lines = [];
  assert.deepEqual(await run({ env: env({}), fetch: api.fetch, log: (l) => lines.push(l) }), { deleted: 2, skipped: 1, matched: 3 });
  assert.deepEqual(api.calls, ["GET /v1/github/disks", "DELETE /v1/github/disks/d1", "DELETE /v1/github/disks/d3"]);
  assert.ok(lines.includes("skipped docker docker: a running job uses it"));
});

test("a disk taken by a job between list and delete is skipped, not a failure", async () => {
  const api = fakeApi({ d1: 409 });
  assert.deepEqual(await run({ env: env({}), fetch: api.fetch, log: () => {} }), { deleted: 1, skipped: 2, matched: 3 });
});

test("dry run deletes nothing", async () => {
  const api = fakeApi();
  await run({ env: env({ "INPUT_DRY-RUN": "true" }), fetch: api.fetch, log: () => {} });
  assert.deepEqual(api.calls, ["GET /v1/github/disks"]);
});

test("refuses bad inputs and a missing key", async () => {
  const api = fakeApi();
  await assert.rejects(run({ env: { INPUT_REPOSITORY: "acme/api" }, fetch: api.fetch }), /LT_USERNAME and LT_ACCESS_KEY/);
  await assert.rejects(run({ env: env({ INPUT_REPOSITORY: "acme" }), fetch: api.fetch }), /owner\/name/);
  await assert.rejects(run({ env: env({ INPUT_KIND: "cache" }), fetch: api.fetch }), /unknown kind cache/);
});

test("a refused list names the status", async () => {
  const fetch = async () => new Response("unknown API key", { status: 401 });
  await assert.rejects(run({ env: env({}), fetch }), /list disks: HTTP 401 unknown API key/);
});
