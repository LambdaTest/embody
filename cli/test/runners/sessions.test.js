import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import { Client } from "@testmuai/embody-sdk";
import { ALICE_KEY, apiWithoutJobs, firstCells, has, lacks, row, serve, sessions, start } from "./helpers.js";

const sessionNext =
  "next: `embody runners list` shows your sessions. A session can be read only by the user its GitHub App installation is connected to\n";
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

const runnerUsage = {
  month: {
    since: "2026-12-01T00:00:00Z",
    minutes: 125,
    credits: 47.5,
    machines: [
      { machine: "embody-2vcpu-ubuntu-2604", minutes: 100, credits: 20, credits_per_min: 0.2 },
      { machine: "embody-macos-latest", minutes: 25, credits: 27.5, credits_per_min: 1.1 },
    ],
  },
  concurrency: { running: 1, queued: 2, limit: 1 },
  hours: [],
};

test("usage shows credits, and the runner jobs' minutes and credits this month and how many run against the limit", async (t) => {
  const session = await start(undefined, t);
  session.fake.inject({ path: "/v1/github/usage", status: 200, body: runnerUsage, times: 2 });
  const got = await session.run("usage");
  assert.equal(got.exit, 0, got.stderr);
  assert.equal(
    got.stdout,
    "credits available             250.50\n" +
      "credits used today (UTC)      12.25\n" +
      "runner minutes this month     125 (since 2026-12-01T00:00:00Z)\n" +
      "runner credits this month     47.50\n" +
      "  embody-2vcpu-ubuntu-2604    100 minutes, 20.00 credits at 0.20 a minute\n" +
      "  embody-macos-latest         25 minutes, 27.50 credits at 1.10 a minute\n" +
      "runner jobs running           1\n" +
      "runner jobs queued            2\n" +
      "runner jobs at once, at most  1\n",
  );
  assert.deepEqual(JSON.parse((await session.run("usage", "--json")).stdout), {
    credits: { available: 250.5, used_today: 12.25 },
    concurrency: { running: 0, queued: 0, limit: 5 },
    runners: runnerUsage,
  });
});

test("usage says what it does not know of the runner jobs", async (t) => {
  const session = await start(undefined, t);
  const unknown = { month: { since: "2026-12-01T00:00:00Z", minutes: 3.25, credits: null, machines: [{ machine: "embody-2vcpu-ubuntu-2404", minutes: 3.25, credits: null, credits_per_min: null }] },
    concurrency: { running: 0, queued: 0 }, hours: [] };
  session.fake.inject({ path: "/v1/github/usage", status: 200, body: unknown });
  const got = await session.run("usage");
  assert.deepEqual(row(got.stdout, "runner minutes this month"), ["runner minutes this month", "3.3 (since 2026-12-01T00:00:00Z)"]);
  assert.deepEqual(row(got.stdout, "runner credits this month"), ["runner credits this month", "unknown"]);
  assert.deepEqual(row(got.stdout, "embody-2vcpu-ubuntu-2404"), ["embody-2vcpu-ubuntu-2404", "3.3 minutes"]);
  lacks(got.stdout, "at most");
});

test("usage from an API without runner usage shows the leases, and says so", async (t) => {
  const session = await start(undefined, t);
  const got = await session.run("usage");
  assert.equal(got.exit, 0, got.stderr);
  assert.equal(
    got.stdout,
    "credits available         250.50\n" +
      "credits used today (UTC)  12.25\n" +
      "leases running            0\n" +
      "leases queued             0\n" +
      "leases at once, at most   5\n" +
      "GitHub runner jobs spend these credits, but are not among these leases: `embody runners list --state running` lists them.\n" +
      "runner usage is not available from this API\n",
  );
  assert.deepEqual(JSON.parse((await session.run("usage", "--json")).stdout), {
    credits: { available: 250.5, used_today: 12.25 },
    concurrency: { running: 0, queued: 0, limit: 5 },
    runners: null,
  });
  session.fake.inject({ path: "/v1/github/usage", status: 500, body: { error: "billing did not answer" } });
  const failed = await session.run("usage");
  assert.equal(failed.exit, 1);
  has(failed.stderr, "billing did not answer");
});

test("usage says when today's credits are unknown", async (t) => {
  const session = await start(undefined, t);
  Object.assign(session.env, { LT_USERNAME: "bob", LT_ACCESS_KEY: "fake-access-key-bob" });
  assert.equal(row((await session.run("usage")).stdout, "credits used today (UTC)")[1], "unknown");
  has((await session.run("usage", "--json")).stdout, '"used_today": null');
});

test("list shows runner sessions newest first, by state, search and page", async (t) => {
  const session = await start(undefined, t);
  const [running, mac, lint, older] = sessions(session.fake);
  const cases = [
    { name: "the caller's own", args: [], want: [running, mac, lint, older] },
    { name: "ended, however they ended", args: ["--state", "ended"], want: [mac, lint, older] },
    { name: "queued or running", args: ["--state", "queued,running"], want: [running] },
    { name: "by name", args: ["--search", "github-runner-mac"], want: [mac] },
    { name: "by ID, whatever the case", args: ["--search", lint.toUpperCase()], want: [lint] },
    { name: "a first page", args: ["--limit", "2"], want: [running, mac], more: mac },
    { name: "the page after", args: ["--limit", "2", "--before", mac], want: [lint, older], more: older },
    { name: "the last page", args: ["--limit", "3", "--before", mac], want: [lint, older] },
  ];
  for (const { name, args, want, more } of cases) {
    await t.test(name, async () => {
      const got = await session.run("list", ...args);
      assert.equal(got.exit, 0, got.stderr);
      assert.deepEqual(firstCells(got.stdout), want);
      if (more) has(got.stdout, `older sessions: --before ${more}\n`);
      else lacks(got.stdout, "older sessions");
      const page = JSON.parse((await session.run("list", "--json", ...args)).stdout);
      assert.deepEqual(page.runners.map((runner) => runner.id), want);
      assert.equal(page.next_before, more);
    });
  }
});

test("list shows each session's state, time and cost, and never a token", async (t) => {
  const session = await start(undefined, t);
  const lease = await new Client({ baseUrl: session.fake.url, username: "alice", accessKey: ALICE_KEY, env: {} }).leases.create({ template: "ubuntu" });
  const [running, mac, lint] = sessions(session.fake);
  const got = await session.run("list");
  assert.deepEqual(row(got.stdout, "ID"), ["ID", "STATE", "RESULT", "IMAGE", "CREATED", "DURATION", "CREDITS", "NAME"]);
  assert.deepEqual(row(got.stdout, running), [running, "running", "-", "ubuntu-2404", iso(session.now - 135_000), "2m10s", "-", "runner-github-runner"]);
  assert.deepEqual(row(got.stdout, mac), [mac, "ended", "-", "tahoe", iso(session.now - 3_600_000), "9m55s", "-", "runner-github-runner-mac"]);
  assert.deepEqual(row(got.stdout, lint), [lint, "ended", "-", "ubuntu-2404", iso(session.now - 7_200_000), "4m55s", "-", "runner-github-runner"]);
  lacks(got.stdout, lease.id);
  const raw = (await session.run("list", "--json", "--state", "running")).stdout;
  has(raw, '"state": "ready"', '"credits_per_min": null', '"name": "runner-github-runner"');
  lacks(raw, "token", "toolbox");
  await lease.release();
});

test("list says when nothing matches", async (t) => {
  const session = await start({ github: true, orgScope: true }, t);
  assert.equal((await session.run("list", "--search", "nothing")).stdout, "no runner sessions of yours match; --org lists the organization's\n");
  assert.equal((await session.run("list", "--search", "nothing", "--org")).stdout, "no runner sessions match\n");
  assert.deepEqual(JSON.parse((await session.run("list", "--search", "nothing", "--json")).stdout), { runners: [] });
  assert.equal(firstCells((await session.run("list", "--org")).stdout).length, 4);
});

test("list --org of an org that does not share its list", async (t) => {
  const session = await start(undefined, t);
  const got = await session.run("list", "--org");
  assert.equal(got.exit, 1);
  assert.equal(got.stdout, "");
  assert.equal(got.stderr, "error: ORG_SCOPE_DISABLED: list leases: listing the org's leases is not enabled\nnext: leave --org out to list your own sessions\n");
  assert.equal(firstCells((await session.run("list")).stdout).length, 4);
});

test("get shows one session", async (t) => {
  const session = await start(undefined, t);
  const [running, mac] = sessions(session.fake);
  let got = await session.run("get", running);
  assert.equal(got.exit, 0, got.stderr);
  for (const want of [["id", running], ["name", "runner-github-runner"], ["state", "running (ready)"], ["template", "github-runner"], ["image", "ubuntu-2404"],
    ["region", "us-east-1"], ["created", iso(session.now - 135_000)], ["ready", iso(session.now - 130_000)], ["ended", "-"], ["duration", "2m10s"],
    ["credits used", "-"], ["credits per minute", "-"]]) {
    assert.deepEqual(row(got.stdout, want[0]), want);
  }
  lacks(got.stdout, "\nresult ", "\nended by ");
  got = await session.run("get", mac);
  for (const want of [["state", "ended"], ["ended by", "user"], ["template", "github-runner-mac"], ["image", "tahoe"], ["duration", "9m55s"]]) {
    assert.deepEqual(row(got.stdout, want[0]), want);
  }
  const view = JSON.parse((await session.run("get", "--json", running)).stdout);
  assert.equal(view.id, running);
  assert.equal(view.state, "ready");
  lacks(JSON.stringify(view), "token", "toolbox");
});

test("get reads only runner sessions the caller may read", async (t) => {
  const session = await start(undefined, t);
  const lease = await new Client({ baseUrl: session.fake.url, username: "alice", accessKey: ALICE_KEY, env: {} }).leases.create({ template: "ubuntu" });
  const cases = [
    ["lse-github-runner-none", "error: NOT_FOUND: get lease lse-github-runner-none: lease not found\n"],
    [lease.id, `error: NOT_FOUND: get runner: ${lease.id} is a ubuntu lease, not a GitHub runner session\n`],
  ];
  for (const [id, want] of cases) {
    const got = await session.run("get", id);
    assert.equal(got.exit, 1);
    assert.equal(got.stdout, "");
    assert.equal(got.stderr, want + sessionNext);
  }
  Object.assign(session.env, { LT_USERNAME: "bob", LT_ACCESS_KEY: "fake-access-key-bob" });
  const other = await session.run("get", sessions(session.fake)[0], "--json");
  assert.equal(JSON.parse(other.stdout).error.code, "NOT_FOUND");
  lacks(other.stdout, "token");
  await lease.release();
});

test("text from the API cannot drive the terminal, and a session's token is never printed", async (t) => {
  const id = "lse-github-runner-01JG0000000000000000000002";
  const lease = `{"id":"${id}","state":"ready","template":"github-runner","token":"fake-lease-token","toolbox_url":"https://toolbox.example",` +
    `"name":"example/app \\u001b[2J\\u001b]0;a title\\u0007· CI\\t· te\\bst\\r\\n","end_remark":"\\u001b[31mred\\u001b[0m remark",` +
    `"created_at":"2026-12-24T11:50:00Z","user_id":101,"credits_used":null,"credits_per_min":null}`;
  const own = await serve((request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(request.url.startsWith("/v1/leases?") ? `{"leases":[${lease}],"next_before":"${id}","total":1}` : lease);
  }, t);
  const session = await start(undefined, t);
  session.env.EMBODY_API_URL = own.url;
  for (const args of [["list"], ["get", id]]) {
    const got = await session.run(...args);
    assert.equal(got.exit, 0, got.stderr);
    has(got.stdout, "example/app · CI · test");
    lacks(got.stdout, "\x1b", "\x07", "\x08", "\r", "a title", "[31m", "token", "toolbox");
  }
  has((await session.run("get", id)).stdout, "red remark");
  for (const args of [["list", "--json"], ["get", id, "--json"]]) lacks((await session.run(...args)).stdout, "token", "toolbox");
});

test("setup of an org that runs jobs on TestMu Embody says so", async (t) => {
  const session = await start(undefined, t);
  const got = await session.run("setup");
  assert.equal(got.exit, 0, got.stderr);
  assert.equal(
    got.stdout,
    `signed in as alice at ${session.fake.url} (credentials from environment)\n` +
      "credits available 250.50\n\n" +
      "TestMu Embody Runners is set up for this organization.\n" +
      "latest job: 9005 queued example-org/example-app · CI · deploy\n" +
      "next: `embody runners jobs list` lists the jobs, `embody runners list` the runner sessions\n",
  );
  const view = JSON.parse((await session.run("setup", "--json")).stdout);
  assert.equal(view.set_up, true);
  assert.equal(view.latest_job.id, 9005);
  assert.equal(view.runs_on, undefined);
});

test("setup of an org that has not set TestMu Embody Runners up says how, with the API's next step", async (t) => {
  const session = await start(undefined, t);
  Object.assign(session.env, { LT_USERNAME: "bob", LT_ACCESS_KEY: "fake-access-key-bob" });
  const got = await session.run("setup");
  assert.equal(got.exit, 0, got.stderr);
  has(
    got.stdout,
    "signed in as bob at ",
    "credits available 0.00\n",
    "TestMu Embody Runners is not set up for this organization yet:\n  1. Install the TestMu AI Cloud GitHub App on your GitHub organization.\n",
    "       runs-on: embody-2vcpu-ubuntu-2604\n",
    "     Labels: Linux: embody-2vcpu-ubuntu-2604, embody-2vcpu-ubuntu-2404 and their -arm forms (larger sizes: see the labels list), macOS: embody-macos-latest\n",
    "  3. Once the workflow runs, `embody runners jobs list` shows the job.\n",
    "next: install the TestMu AI Cloud GitHub App on your GitHub organization if you haven't yet, then run a job with runs-on: embody-…; its jobs are listed here once they run (an installation is seen at its first job)\n",
  );
  const view = JSON.parse((await session.run("setup", "--json")).stdout);
  assert.equal(view.set_up, false);
  assert.equal(view.code, "RUNNERS_NOT_SET_UP");
  assert.equal(view.runs_on, "embody-2vcpu-ubuntu-2604");
  assert.match(view.next_step, /TestMu AI Cloud GitHub App/);
  assert.equal(session.calls("/v1/leases").length, 0);
});

test("setup without jobs or runner sessions, when the API does not say the org is not set up, says no job has run yet", async (t) => {
  const session = await start(undefined, t);
  session.fake.inject({ path: "/v1/github/jobs", status: 200, body: { jobs: [] }, times: 2 });
  session.fake.inject({ path: "/v1/leases", status: 200, body: { leases: [], total: 0 }, times: 2 });
  const got = await session.run("setup");
  assert.equal(got.exit, 0, got.stderr);
  has(
    got.stdout,
    "No job has run on TestMu Embody yet:\n  1. If the TestMu AI Cloud GitHub App is not on your GitHub organization yet, install it.\n",
    "       runs-on: embody-2vcpu-ubuntu-2604\n",
    "next: no job has run on TestMu Embody yet: run a workflow job with runs-on: embody-2vcpu-ubuntu-2604, then `embody runners jobs list` shows it\n",
  );
  lacks(got.stdout, "not set up", "Install the TestMu AI Cloud GitHub App");
  const view = JSON.parse((await session.run("setup", "--json")).stdout);
  assert.equal(view.set_up, false);
  assert.equal(view.code, undefined);
  assert.equal(view.runs_on, "embody-2vcpu-ubuntu-2604");
  assert.match(view.next_step, /^no job has run on TestMu Embody yet/);
});

test("setup needs a sign-in and an API that serves GitHub jobs, and writes nothing", async (t) => {
  const session = await start(undefined, t);
  session.signOut();
  const got = await session.run("setup");
  assert.equal(got.exit, 3);
  assert.equal(got.stderr, "error: NO_CREDENTIALS: not signed in\nnext: run `embody runners auth login`, or set LT_USERNAME and LT_ACCESS_KEY\n");
  const plain = await start({}, t);
  plain.env.EMBODY_API_URL = (await apiWithoutJobs(t)).url;
  const none = await plain.run("setup");
  assert.equal(none.exit, 1);
  assert.equal(none.stderr, "error: NOT_FOUND: list jobs: 404 page not found\nnext: the TestMu Embody API at this URL does not serve GitHub jobs; `embody runners list` works without them\n");
  for (const home of [session.home, plain.home]) assert.deepEqual(readdirSync(home), []);
});

test("setup takes the runs-on line and the labels from the API, in its environment's spelling", async (t) => {
  const session = await start(undefined, t);
  Object.assign(session.env, { LT_USERNAME: "bob", LT_ACCESS_KEY: "fake-access-key-bob" });
  const labels = {
    machines: [
      { label: "stage-embody-2vcpu-ubuntu-2404", os: "ubuntu", version: "24.04", arch: "x64", vcpus: 2, available: true },
      { label: "stage-embody-8vcpu-ubuntu-2404", os: "ubuntu", version: "24.04", arch: "x64", vcpus: 8, available: true },
      { label: "stage-embody-2vcpu-ubuntu-2604", os: "ubuntu", version: "26.04", arch: "x64", vcpus: 2, available: true },
      { label: "stage-embody-2vcpu-ubuntu-2404-arm", os: "ubuntu", version: "24.04", arch: "arm64", vcpus: 2, available: false },
      { label: "stage-embody-2vcpu-ubuntu-2604-arm", os: "ubuntu", version: "26.04", arch: "arm64", vcpus: 2, available: true },
      { label: "stage-embody-macos-latest", os: "macos", version: "26", arch: "arm64", vcpus: 6, available: true },
      { label: "stage-embody-macos-tahoe", os: "macos", version: "26", arch: "arm64", vcpus: 6, available: true },
      { label: "stage-embody-6vcpu-macos-26", os: "macos", version: "26", arch: "arm64", vcpus: 6, available: true },
      { label: "stage-embody-10vcpu-macos-latest", os: "macos", version: "26", arch: "arm64", vcpus: 10, available: true },
    ],
    from_github: [{ from: "ubuntu-latest", to: "stage-embody-2vcpu-ubuntu-2604", note: "Ubuntu 26.04, as GitHub's ubuntu-latest." }],
    not_served: [{ match: "*", reason: "Embody has no machine for this label." }],
  };
  session.fake.inject({ path: "/v1/github/labels", status: 200, body: labels, times: 2 });
  const got = await session.run("setup");
  assert.equal(got.exit, 0, got.stderr);
  has(
    got.stdout,
    "       runs-on: stage-embody-2vcpu-ubuntu-2604\n",
    "     Labels: Linux: stage-embody-2vcpu-ubuntu-2404, stage-embody-2vcpu-ubuntu-2604, stage-embody-2vcpu-ubuntu-2604-arm (also 8 vcpu), " +
      "macOS: stage-embody-macos-latest, stage-embody-macos-tahoe\n",
  );
  lacks(got.stdout, "2404-arm", "vcpu-macos");
  assert.equal(JSON.parse((await session.run("setup", "--json")).stdout).runs_on, "stage-embody-2vcpu-ubuntu-2604");
});
