import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";
import { apiWithoutJobs, firstCells, has, lacks, row, serve, sessions, start, waitFor } from "./helpers.js";

const noJobsNext = "next: the TestMu Embody API at this URL does not serve GitHub jobs; `embody runners list` works without them\n";
const jobNext = "next: `embody runners jobs list` shows the jobs you can see\n";
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const LIVE = "== step 1: Set up job ==\nCurrent runner version: 2.300.0\nRunner name: embody-runner-9004\n== step 2: Run tests ==\n> example-app@1.0.0 test\n";
const cutShort =
  "(the job is over, and its last lines may be missing here: `embody runners jobs logs 9004` prints the whole log, which is kept a few minutes after the end)\n";

test("jobs list shows the jobs the caller may see, newest first, by filter and page", async (t) => {
  const session = await start(undefined, t);
  const mac = sessions(session.fake)[1];
  const cases = [
    { name: "every job of the org", args: [], want: ["9005", "9004", "9003", "9002", "9001"] },
    { name: "of a repository", args: ["--repo", "example-org/example-app"], want: ["9005", "9004", "9003", "9002", "9001"] },
    { name: "by status", args: ["--status", "completed"], want: ["9003", "9002", "9001"] },
    { name: "by conclusion", args: ["--conclusion", "failure"], want: ["9002"] },
    { name: "of a workflow run", args: ["--run", "7001"], want: ["9003", "9002"] },
    { name: "of a runner session", args: ["--lease", mac], want: ["9003"] },
    { name: "by several filters", args: ["--status", "completed", "--conclusion", "success", "--run", "7000"], want: ["9001"] },
    { name: "a first page", args: ["--limit", "2"], want: ["9005", "9004"], more: 9004 },
    { name: "the page after", args: ["--limit", "2", "--before", "9004"], want: ["9003", "9002"], more: 9002 },
    { name: "the last page", args: ["--before", "9002", "--limit", "2"], want: ["9001"] },
  ];
  for (const { name, args, want, more } of cases) {
    await t.test(name, async () => {
      const got = await session.run("jobs", "list", ...args);
      assert.equal(got.exit, 0, got.stderr);
      assert.equal(got.stderr, "");
      assert.deepEqual(firstCells(got.stdout), want);
      if (more) has(got.stdout, `older jobs: --before ${more}\n`);
      else lacks(got.stdout, "older jobs");
      const page = JSON.parse((await session.run("jobs", "list", "--json", ...args)).stdout);
      assert.deepEqual(page.jobs.map((job) => String(job.id)), want);
      assert.ok(page.jobs.every((job) => job.steps === undefined));
      assert.equal(page.next_before, more);
    });
  }
});

test("jobs list shows each job's status and times", async (t) => {
  const session = await start(undefined, t);
  const got = await session.run("jobs", "list");
  assert.deepEqual(row(got.stdout, "ID"), ["ID", "STATUS", "CONCLUSION", "CREATED", "QUEUED", "DURATION", "LABEL", "REPOSITORY", "BRANCH", "WORKFLOW", "NAME"]);
  const label = "embody-2vcpu-ubuntu-2404";
  for (const want of [
    ["9005", "queued", "-", iso(session.now - 30_000), "30s", "-", label, "example-org/example-app", "main", "CI", "deploy"],
    ["9004", "in_progress", "-", iso(session.now - 150_000), "30s", "2m0s", label, "example-org/example-app", "feature/login", "CI", "test (linux)"],
    ["9003", "completed", "success", iso(session.now - 3_620_000), "20s", "10m0s", "embody-macos", "example-org/example-app", "main", "CI", "build (mac)"],
    ["9002", "completed", "failure", iso(session.now - 7_210_000), "10s", "5m0s", label, "example-org/example-app", "main", "CI", "lint"],
  ]) {
    assert.deepEqual(row(got.stdout, want[0]), want);
  }
});

test("jobs list of nothing, a page the API does not know, and an org that has not set TestMu Embody Runners up", async (t) => {
  const session = await start(undefined, t);
  assert.equal((await session.run("jobs", "list", "--repo", "other/site")).stdout, "no jobs match\n");
  assert.deepEqual(JSON.parse((await session.run("jobs", "list", "--repo", "other/site", "--json")).stdout), { jobs: [] });
  const bad = await session.run("jobs", "list", "--before", "12345");
  assert.equal(bad.exit, 1);
  assert.equal(bad.stderr, "error: INVALID_ARGUMENT: list jobs: before is not a job of this list\nnext: pass the next_before of the previous page\n");

  Object.assign(session.env, { LT_USERNAME: "bob", LT_ACCESS_KEY: "fake-access-key-bob" });
  const empty = await session.run("jobs", "list");
  assert.equal(empty.exit, 0, empty.stderr);
  assert.equal(
    empty.stdout,
    "no jobs match\nnext: install the TestMu AI Cloud GitHub App on your GitHub organization if you haven't yet, then run a job with runs-on: embody-…; its jobs are listed here once they run (an installation is seen at its first job)\n",
  );
  const view = JSON.parse((await session.run("jobs", "list", "--json")).stdout);
  assert.deepEqual(view.jobs, []);
  assert.equal(view.code, "RUNNERS_NOT_SET_UP");
  assert.match(view.next_step, /^install the TestMu AI Cloud GitHub App/);
});

test("jobs list of no job at all, when the API does not say the org is not set up, says no job has run yet", async (t) => {
  const session = await start(undefined, t);
  session.fake.inject({ path: "/v1/github/jobs", status: 200, body: { jobs: [] }, times: 3 });
  const got = await session.run("jobs", "list");
  assert.equal(got.exit, 0, got.stderr);
  assert.equal(got.stdout, "no job has run on TestMu Embody yet: run a workflow job with\n  runs-on: embody-2vcpu-ubuntu-2604\n");
  assert.deepEqual(JSON.parse((await session.run("jobs", "list", "--json")).stdout), { jobs: [] });
  assert.equal((await session.run("jobs", "list", "--repo", "acme/shop")).stdout, "no jobs match\n");
});

test("jobs need an API that serves them; list works without them", async (t) => {
  const session = await start({}, t);
  session.env.EMBODY_API_URL = (await apiWithoutJobs(t)).url;
  for (const [args, want] of [
    [["jobs", "list"], "error: NOT_FOUND: list jobs: 404 page not found\n"],
    [["jobs", "view", "9001"], "error: NOT_FOUND: get job 9001: 404 page not found\n"],
    [["jobs", "logs", "9004"], "error: NOT_FOUND: read job output: 404 page not found\n"],
    [["jobs", "logs", "9004", "--follow"], "error: NOT_FOUND: read job output: 404 page not found\n"],
    [["jobs", "metrics", "9001"], "error: NOT_FOUND: get job 9001: 404 page not found\n"],
  ]) {
    const got = await session.run(...args);
    assert.equal(got.exit, 1, args.join(" "));
    assert.equal(got.stdout, "");
    assert.equal(got.stderr, want + noJobsNext);
  }
  session.env.EMBODY_API_URL = session.fake.url;
  assert.equal((await session.run("list")).exit, 0);
  const notAvailable = { error: "TestMu Embody Runners is not available here", code: "RUNNERS_NOT_AVAILABLE", next_step: "point embody runners at the default TestMu Embody API URL" };
  session.fake.inject({ path: "/v1/github/jobs", status: 404, body: notAvailable });
  assert.equal(
    (await session.run("jobs", "list")).stderr,
    "error: RUNNERS_NOT_AVAILABLE: list jobs: TestMu Embody Runners is not available here\nnext: point embody runners at the default TestMu Embody API URL\n",
  );
});

test("jobs view shows a job with its steps and their durations", async (t) => {
  const session = await start(undefined, t);
  const [running, , lint] = sessions(session.fake);
  const cases = [
    { id: "9002", want: [["job", "9002 lint"], ["workflow", "CI"], ["repository", "example-org/example-app"], ["branch", `main at ${"232a".padStart(40, "a")}`],
      ["run", "7001, attempt 1"], ["status", "completed (failure)"], ["label", "embody-2vcpu-ubuntu-2404"], ["runner", `embody-runner-9002 in session ${lint}`],
      ["created", iso(session.now - 7_210_000)], ["started", iso(session.now - 7_200_000)], ["completed", iso(session.now - 6_900_000)], ["queued for", "10s"],
      ["ran for", "5m0s"], ["on GitHub", "https://github.com/example-org/example-app/actions/runs/7001/job/9002"]],
      steps: [["STEP", "STATUS", "CONCLUSION", "DURATION", "NAME"], ["1", "completed", "success", "10s", "Set up job"], ["2", "completed", "failure", "4m50s", "Lint"]] },
    { id: "9004", want: [["status", "in_progress"], ["completed", "-"], ["queued for", "30s"], ["ran for", "2m0s"], ["runner", `embody-runner-9004 in session ${running}`]],
      steps: [["1", "completed", "success", "2s", "Set up job"], ["2", "in_progress", "-", "-", "Run tests"]] },
    { id: "9005", want: [["status", "queued"], ["runner", "-"], ["started", "-"], ["queued for", "30s"], ["ran for", "-"]] },
  ];
  for (const { id, want, steps } of cases) {
    const got = await session.run("jobs", "view", id);
    assert.equal(got.exit, 0, got.stderr);
    for (const cells of [...want, ...(steps ?? [])]) assert.deepEqual(row(got.stdout, cells[0]), cells);
    if (!steps) lacks(got.stdout, "STEP");
    const note = "These are the steps as the job started: `embody runners jobs logs 9004 --follow` shows the step it is on.\n";
    assert.equal(got.stdout.endsWith(note), id === "9004");
    const job = JSON.parse((await session.run("jobs", "view", id, "--json")).stdout);
    assert.equal(String(job.id), id);
    assert.equal(Boolean(job.steps?.length), Boolean(steps));
  }
  for (const id of ["4242", "9001"]) {
    if (id === "9001") Object.assign(session.env, { LT_USERNAME: "bob", LT_ACCESS_KEY: "fake-access-key-bob" });
    const got = await session.run("jobs", "view", id);
    assert.equal(got.exit, 1);
    assert.equal(got.stderr, `error: NOT_FOUND: get job ${id}: unknown GitHub job\n${jobNext}`);
  }
});

test("jobs view shows why a job waits, what it cost, the step that failed and its pull request", async (t) => {
  const session = await start(undefined, t);
  const jobs = session.fake.github.jobs;
  jobs.get(9005).view.waiting_reason = { code: "free_minutes_used", message: "the Free plan's 10 hours of runner jobs are used" };
  jobs.get(9002).view.pull_request = { number: 42, url: "https://github.com/example-org/example-app/pull/42" };
  const waiting = await session.run("jobs", "view", "9005");
  assert.equal(waiting.exit, 0, waiting.stderr);
  assert.deepEqual(row(waiting.stdout, "waiting"), ["waiting", "the Free plan's 10 hours of runner jobs are used (free_minutes_used)"]);
  lacks(waiting.stdout, "credits", "failed at", "pull request");
  const failed = await session.run("jobs", "view", "9002");
  assert.deepEqual(row(failed.stdout, "failed at"), ["failed at", "step 2 Lint"]);
  assert.deepEqual(row(failed.stdout, "credits"), ["credits", "0.40 at 0.20 a minute"]);
  assert.deepEqual(row(failed.stdout, "pull request"), ["pull request", "#42 https://github.com/example-org/example-app/pull/42"]);
  lacks(failed.stdout, "waiting");
  const view = JSON.parse((await session.run("jobs", "view", "9005", "--json")).stdout);
  assert.deepEqual(view.waiting_reason, { code: "free_minutes_used", message: "the Free plan's 10 hours of runner jobs are used" });
});

test("jobs list has a WAITING column only when a listed job waits for a reason", async (t) => {
  const session = await start(undefined, t);
  lacks((await session.run("jobs", "list")).stdout, "WAITING");
  session.fake.github.jobs.get(9005).view.waiting_reason = { code: "unknown_label", message: "no TestMu Embody machine has the job's label" };
  const got = await session.run("jobs", "list");
  assert.deepEqual(row(got.stdout, "ID").slice(0, 3), ["ID", "STATUS", "WAITING"]);
  assert.deepEqual(row(got.stdout, "9005").slice(0, 3), ["9005", "queued", "unknown_label"]);
  assert.deepEqual(row(got.stdout, "9004").slice(0, 3), ["9004", "in_progress", "-"]);
});

test("jobs view never shows the signed link to a job's log", async (t) => {
  const session = await start({ github: { logLinks: true } }, t);
  const view = await session.run("jobs", "view", "9003", "--json");
  assert.equal(view.exit, 0);
  lacks(view.stdout, "verify=", "log_url");
});

test("jobs logs of a running job prints its output so far and stops when it goes silent", async (t) => {
  const session = await start(undefined, t);
  session.io.quietMs = 200;
  const got = await session.run("jobs", "logs", "9004");
  assert.equal(got.exit, 0, got.stderr);
  assert.equal(got.stdout, LIVE);
  assert.equal(got.stderr, "");
  assert.equal(session.calls("/logs").length, 1);
});

test("jobs logs --follow reads a running job to its end", async (t) => {
  const session = await start(undefined, t);
  const run = session.spawn("jobs", "logs", "9004", "--follow");
  await waitFor(() => run.out().includes("> example-app"), "the live lines");
  session.fake.appendJobLines(9004, ["\x1b[32mok\x1b[0m 1", "ok 2"], { end: true });
  const got = await run.done;
  assert.equal(got.exit, 0, got.stderr);
  assert.equal(got.stdout, `${LIVE}ok 1\nok 2\n`);
  assert.equal(got.stderr, "");
});

test("jobs logs --follow reads on past a stream that breaks, each line once", async (t) => {
  const session = await start(undefined, t);
  session.io.retryWaitMs = 10;
  const run = session.spawn("jobs", "logs", "9004", "--follow");
  await waitFor(() => run.out().includes("> example-app"), "the live lines");
  session.fake.cutJobStreams(9004);
  await waitFor(() => session.calls("/logs").length === 2 && session.fake.github.jobs.get(9004).streams.size === 1, "the second stream");
  session.fake.appendJobLines(9004, ["after the cut"], { end: true });
  const got = await run.done;
  assert.equal(got.exit, 0, got.stderr);
  assert.equal(got.stdout, `${LIVE}after the cut\n`);
});

test("jobs logs --follow of a job that ends between two streams says its last lines may be missing", async (t) => {
  const session = await start(undefined, t);
  session.io.retryWaitMs = 100;
  const run = session.spawn("jobs", "logs", "9004", "--follow");
  await waitFor(() => run.out().includes("> example-app"), "the live lines");
  session.fake.cutJobStreams(9004);
  session.fake.appendJobLines(9004, ["never shown"], { end: true });
  const got = await run.done;
  assert.equal(got.exit, 0, got.stderr);
  assert.equal(got.stdout, LIVE);
  assert.equal(got.stderr, cutShort);
});

test("jobs logs of a finished job prints its kept log whole, with or without --follow", async (t) => {
  const session = await start(undefined, t);
  const want = "Current runner version: 2.300.0\nBuilding example-app\n\nBuild succeeded\n";
  for (const args of [["9003"], ["9003", "--follow"]]) {
    const got = await session.run("jobs", "logs", ...args);
    assert.equal(got.exit, 0, got.stderr);
    assert.equal(got.stdout, want);
    assert.equal(got.stderr, "");
  }
  assert.equal(session.calls("/logs").length, 2);
  const lines = (await session.run("jobs", "logs", "9003", "--json")).stdout.trim().split("\n");
  assert.equal(lines.length, 4);
  assert.deepEqual(Object.keys(JSON.parse(lines[0])), ["seq", "time", "text"]);
  assert.deepEqual(JSON.parse(lines[0]), { seq: 1, time: JSON.parse(lines[0]).time, text: "Current runner version: 2.300.0" });
  assert.match(JSON.parse(lines[0]).time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z$/);

  session.fake.appendJobLines(9004, ["\x1b[32m✓\x1b[0m 48 tests passed"], { end: true });
  const ended = await session.run("jobs", "logs", "9004");
  assert.equal(ended.exit, 0, ended.stderr);
  has(ended.stdout, "> example-app@1.0.0 test\n✓ 48 tests passed\n");
  lacks(ended.stdout, "\x1b", "== step");
  const raw = (await session.run("jobs", "logs", "9004", "--json")).stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(raw.at(-1).text, "\x1b[32m✓\x1b[0m 48 tests passed");
});

test("jobs logs reads a finished job's log from its signed link, without the credentials", async (t) => {
  const plain = await start(undefined, t);
  const want = await plain.run("jobs", "logs", "9003");
  const session = await start({ github: { logLinks: true } }, t);
  for (const args of [["9003"], ["9003", "--follow"]]) assert.deepEqual(await session.run("jobs", "logs", ...args), want);
  const cdn = session.calls("/cdn/");
  assert.equal(cdn.length, 2);
  assert.ok(cdn.every((request) => request.authorization === ""));
});

test("jobs logs in JSON is one line of the job per line, as the job wrote it", async (t) => {
  const session = await start(undefined, t);
  session.io.quietMs = 200;
  const got = await session.run("jobs", "logs", "9004", "--json");
  assert.equal(got.exit, 0, got.stderr);
  const lines = got.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => [line.seq, line.step, line.step_name]), [[1, 1, "Set up job"], [2, 1, "Set up job"], [3, 2, "Run tests"]]);
  assert.ok(lines.every((line) => line.time));
  lacks(got.stdout, "== step");
});

test("jobs logs says how many earlier lines the API no longer keeps", async (t) => {
  const own = await serve((request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`id: 5\nevent: line\ndata: {"seq":5,"time":"2026-12-24T11:50:00Z","step":3,"step_name":"Build","text":"compiling"}\n\nevent: end\ndata: {}\n\n`);
  }, t);
  const session = await start(undefined, t);
  session.env.EMBODY_API_URL = own.url;
  const got = await session.run("jobs", "logs", "9004");
  assert.equal(got.exit, 0, got.stderr);
  assert.equal(got.stdout, "== step 3: Build ==\ncompiling\n");
  assert.equal(got.stderr, "(4 earlier lines are no longer kept)\n");
});

test("jobs logs fails on a kept log that breaks off", async (t) => {
  const own = await serve((_, response) => {
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-length": "100" });
    response.write("one\n");
    setTimeout(() => response.destroy(), 50);
  }, t);
  const session = await start(undefined, t);
  session.env.EMBODY_API_URL = own.url;
  for (const args of [["9001"], ["9001", "--follow"]]) {
    const got = await session.run("jobs", "logs", ...args);
    assert.equal(got.exit, 1);
    assert.equal(got.stdout, "one\n");
    has(got.stderr, "error: NETWORK: read job output: ", "next: check the network and the API URL, then retry\n");
  }
});

test("jobs logs --follow waits out a machine that does not answer, and gives up after 6 calls in a row", async (t) => {
  const session = await start(undefined, t);
  session.io.retryWaitMs = 1;
  const unavailable = { path: "/v1/github/jobs/9004/logs", status: 503, body: { error: "the job's machine did not answer" } };
  session.fake.inject({ ...unavailable, times: 2 });
  const run = session.spawn("jobs", "logs", "9004", "--follow");
  await waitFor(() => run.out().includes("> example-app"), "the live lines");
  session.fake.appendJobLines(9004, ["done"], { end: true });
  assert.equal((await run.done).stdout, `${LIVE}done\n`);
  assert.equal(session.calls("/logs").length, 3);

  const down = await start(undefined, t);
  down.io.retryWaitMs = 1;
  down.fake.inject({ ...unavailable, times: 100 });
  const got = await down.run("jobs", "logs", "9004", "--follow");
  assert.equal(got.exit, 1);
  assert.equal(got.stdout, "");
  assert.equal(got.stderr, "error: UNAVAILABLE: read job output: the job's machine did not answer\nnext: retry in a few seconds\n");
  assert.equal(down.calls("/logs").length, 6);
});

test("jobs logs --follow of a queued job says why it waits, again when that changes, and gives up at --timeout", async (t) => {
  const session = await start(undefined, t);
  Object.assign(session.io, { retryWaitMs: 20, queuedPollMs: 20 });
  const run = session.spawn("jobs", "logs", "9005", "--follow", "--timeout", "1");
  await waitFor(() => run.err().includes("queued: waiting for a runner\n"), "the first queued line");
  session.fake.github.jobs.get(9005).view.waiting_reason = { code: "free_minutes_used", message: "the Free plan's 10 hours of runner jobs are used" };
  await waitFor(() => run.err().includes("queued: the Free plan's 10 hours of runner jobs are used\n"), "the new reason");
  const got = await run.done;
  assert.equal(got.exit, 1);
  assert.equal(got.stdout, "");
  assert.equal(
    got.stderr,
    "queued: waiting for a runner\nqueued: the Free plan's 10 hours of runner jobs are used\n" +
      "error: TIMEOUT: job 9005 is still queued after 1s\n" +
      "next: the Free plan's 10 hours of runner jobs are used: upgrade the plan, and queued jobs start\n",
  );
});

test("jobs logs of a job that waits for a reason says what to fix, not to follow it", async (t) => {
  const session = await start(undefined, t);
  const fixes = [
    ["no_plan", "the organization's plan does not include TestMu Embody Runners: choose a plan that does"],
    ["unknown_label", "the job's runs-on is not a TestMu Embody label: change it to one, such as embody-2vcpu-ubuntu-2604"],
    ["public_repository_not_allowed",
      "the repository is public: an organization admin allows public repositories in the Default runner group (GitHub organization settings, Actions, Runner groups)"],
    ["something_new", "the job waits: a new reason; `embody runners jobs view 9005` shows it"],
  ];
  for (const [code, fix] of fixes) {
    session.fake.github.jobs.get(9005).view.waiting_reason = { code, message: "a new reason" };
    const got = await session.run("jobs", "logs", "9005");
    assert.equal(got.exit, 1);
    assert.equal(got.stderr, `error: CONFLICT: read job output: the job has no output yet\nnext: ${fix}\n`, code);
  }
});

test("jobs logs --timeout goes with --follow and is a number of seconds", async (t) => {
  const session = await start(undefined, t);
  for (const [args, want] of [[["9005", "--timeout", "5"], "--timeout goes with --follow"], [["9005", "--follow", "--timeout", "-1"], "--timeout is a number of seconds"]]) {
    const got = await session.run("jobs", "logs", ...args);
    assert.equal(got.exit, 2);
    has(got.stderr, want);
  }
});

test("jobs logs says why a job has no output here", async (t) => {
  const session = await start(undefined, t);
  const recent = await start(undefined, t);
  recent.fake.github.jobs.get(9002).view.completed_at = new Date(recent.now - 60_000).toISOString();
  const down = await start(undefined, t);
  down.fake.inject({ path: "/v1/github/jobs/9004/logs", status: 503, body: { error: "the job's machine did not answer" } });
  const gone = { path: "/v1/github/jobs/9002/logs", status: 410, body: { error: "the job is over", next_step: "read the job's log on GitHub" } };
  session.fake.inject(gone);
  recent.fake.inject(gone);
  const cases = [
    { who: session, args: ["9005"], want: "error: CONFLICT: read job output: the job has no output yet\nnext: `embody runners jobs logs 9005 --follow` waits for the job to start\n" },
    { who: session, args: ["9002"],
      want: "error: GONE: read job output: the job is over\nnext: read the job's log on GitHub: https://github.com/example-org/example-app/actions/runs/7001/job/9002\n" },
    { who: recent, args: ["9002", "--follow"],
      want: "error: GONE: read job output: the job is over\nnext: a finished job's log is kept here a few minutes after its end: retry then, or " +
        "read the job's log on GitHub: https://github.com/example-org/example-app/actions/runs/7001/job/9002\n" },
    { who: down, args: ["9004"], want: "error: UNAVAILABLE: read job output: the job's machine did not answer\nnext: retry in a few seconds\n" },
    { who: session, args: ["4242", "--follow"], want: `error: NOT_FOUND: read job output: unknown GitHub job\n${jobNext}` },
  ];
  for (const { who, args, want } of cases) {
    const got = await who.run("jobs", "logs", ...args);
    assert.equal(got.exit, 1, args.join(" "));
    assert.equal(got.stdout, "");
    assert.equal(got.stderr, want);
  }
});

test("jobs logs of a finished job whose log was not kept names the job on GitHub, and keeps the API's own next step", async (t) => {
  const session = await start(undefined, t);
  const notKept = { error: "the job's log was not kept", next_step: "read the job's log on GitHub" };
  session.fake.inject({ path: "/v1/github/jobs/9002/logs", status: 404, body: notKept, times: 2 });
  for (const args of [["9002"], ["9002", "--follow"]]) {
    const got = await session.run("jobs", "logs", ...args);
    assert.equal(got.exit, 1);
    assert.equal(got.stderr, "error: NOT_FOUND: read job output: the job's log was not kept\n" +
      "next: read the job's log on GitHub: https://github.com/example-org/example-app/actions/runs/7001/job/9002\n");
  }
  session.fake.inject({ path: "/v1/github/jobs/9001", status: 404, body: { error: "the job is not here", code: "JOB_MOVED", next_step: "ask the API's owner" } });
  assert.equal((await session.run("jobs", "view", "9001")).stderr, "error: JOB_MOVED: get job 9001: the job is not here\nnext: ask the API's owner\n");
  session.fake.inject({ path: "/v1/github/jobs/9001", status: 404, body: { error: "the job is not here", next_step: "ask the API's owner" } });
  assert.equal((await session.run("jobs", "view", "9001")).stderr, "error: NOT_FOUND: get job 9001: the job is not here\nnext: ask the API's owner\n");
});

// A pipe that takes a few bytes at a time and says how much it ever held.
function slowPipe({ failAfter = Infinity } = {}) {
  let peak = 0;
  let writes = 0;
  const chunks = [];
  const pipe = new Writable({
    highWaterMark: 1024,
    write(chunk, _, done) {
      peak = Math.max(peak, pipe.writableLength);
      if (++writes > failAfter) return done(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      chunks.push(chunk);
      setTimeout(done, 0);
    },
  });
  pipe.on("error", () => {});
  return { pipe, peak: () => peak, text: () => Buffer.concat(chunks).toString() };
}

test("jobs logs waits for a slow reader instead of holding the whole log, and stops quietly when the reader goes", async (t) => {
  const lines = Array.from({ length: 3000 }, (_, index) => `line ${index} ${"x".repeat(80)}`);
  const own = await serve((_, response) => {
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end(`${lines.join("\n")}\n`);
  }, t);
  const session = await start(undefined, t);
  session.env.EMBODY_API_URL = own.url;
  const slow = slowPipe();
  session.io.stdout = slow.pipe;
  const got = await session.run("jobs", "logs", "9001");
  assert.equal(got.exit, 0, got.stderr);
  await new Promise((resolve) => slow.pipe.end(resolve));
  assert.equal(slow.text(), `${lines.join("\n")}\n`);
  assert.ok(slow.peak() < 4096, `the pipe held ${slow.peak()} bytes at once`);

  const gone = slowPipe({ failAfter: 10 });
  session.io.stdout = gone.pipe;
  const stopped = await session.run("jobs", "logs", "9001");
  assert.equal(stopped.exit, 0, stopped.stderr);
  assert.equal(stopped.stderr, "");
});

const GiB = 2 ** 30;
const MiB = 2 ** 20;

function metricsPages(session, leaseId, { disk = true } = {}) {
  const at = (seconds) => new Date(Date.parse("2026-12-24T09:00:12Z") + seconds * 1000).toISOString();
  const sample = (seconds, cpu, mem, diskUsed) => ({
    time: at(seconds), cpu_pct: cpu, mem_used_bytes: mem, mem_total_bytes: 16 * GiB, net_rx_bps: seconds === 0 ? 1_200_000 : 100_000, net_tx_bps: 80_000,
    ...(disk ? { disk_used_bytes: diskUsed, disk_total_bytes: 80 * GiB } : {}),
  });
  const page = (samples, next, complete) => ({ lease_id: leaseId, machine_kind: "github-runner", interval_seconds: 60, complete, minutes: [], samples, next });
  session.fake.inject({ path: `/v1/leases/${leaseId}/metrics`, status: 200, body: page([sample(0, 10, GiB, 20 * GiB), sample(5, 83.5, 4160 * MiB, 21 * GiB)], at(60), false) });
  session.fake.inject({ path: `/v1/leases/${leaseId}/metrics`, status: 200, body: page([sample(245, 47, 2560 * MiB, 21 * GiB)], null, true) });
}

test("jobs metrics summarizes a job's samples over every page", async (t) => {
  const session = await start(undefined, t);
  const mac = sessions(session.fake)[1];
  metricsPages(session, mac);
  const got = await session.run("jobs", "metrics", "9003");
  assert.equal(got.exit, 0, got.stderr);
  assert.equal(
    got.stdout,
    "job      9003 example-org/example-app · CI · build (mac)\n" +
      "samples  3, from 2026-12-24T09:00:12Z to 2026-12-24T09:04:17Z\n" +
      "cpu      average 46.8%, peak 83.5%\n" +
      "memory   average 2.5 GiB, peak 4.1 GiB, of 16.0 GiB\n" +
      "disk     peak 21.0 GiB, of 80.0 GiB\n" +
      "network  peak 1.2 Mbit/s in, 0.1 Mbit/s out\n",
  );
  assert.equal(session.calls("/metrics").length, 2);

  metricsPages(session, mac);
  const view = JSON.parse((await session.run("jobs", "metrics", "9003", "--json")).stdout);
  assert.equal(view.job_id, 9003);
  assert.equal(view.lease_id, mac);
  assert.equal(view.complete, true);
  assert.equal(view.samples.length, 3);
  assert.deepEqual(view.summary, {
    samples: 3, from: "2026-12-24T09:00:12.000Z", to: "2026-12-24T09:04:17.000Z", cpu_avg_pct: 46.83, cpu_peak_pct: 83.5, mem_avg_bytes: Math.floor((1024 + 4160 + 2560) * MiB / 3),
    mem_peak_bytes: 4160 * MiB, mem_total_bytes: 16 * GiB, disk_peak_bytes: 21 * GiB, disk_total_bytes: 80 * GiB, net_rx_peak_bps: 1_200_000, net_tx_peak_bps: 80_000,
  });
});

test("jobs metrics leaves out the disk of a machine that does not report it", async (t) => {
  const session = await start(undefined, t);
  const mac = sessions(session.fake)[1];
  metricsPages(session, mac, { disk: false });
  const got = await session.run("jobs", "metrics", "9003");
  lacks(got.stdout, "disk");
  has(got.stdout, "network  peak 1.2 Mbit/s in");
  metricsPages(session, mac, { disk: false });
  lacks((await session.run("jobs", "metrics", "9003", "--json")).stdout, "disk");
});

test("jobs metrics says why a job has none", async (t) => {
  const session = await start(undefined, t);
  const cases = [
    ["9005", 1, "", "error: NOT_FOUND: job 9005 has no runner session, so it has no metrics\nnext: metrics start when a runner takes the job; `embody runners jobs view` shows whether one has\n"],
    ["4242", 1, "", `error: NOT_FOUND: get job 4242: unknown GitHub job\n${jobNext}`],
    ["9003", 0, "job 9003 has no samples\n", ""],
    ["9004", 0, "job 9004 has no samples yet\n", ""],
  ];
  for (const [id, exit, stdout, stderr] of cases) {
    const got = await session.run("jobs", "metrics", id);
    assert.deepEqual(got, { exit, stdout, stderr }, id);
  }
});
