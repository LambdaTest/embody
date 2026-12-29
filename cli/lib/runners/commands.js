import { once } from "node:events";
import { NOT_SET_UP, RunnerError, call, checkKey, connect, explain, hints, jobMetrics } from "./api.js";
import { NAME, UsageError, parse } from "./args.js";
import * as config from "./config.js";
import { NO_VALUE, byteCount, cell, credits, elapsed, json, seconds, stamp, table, terminalText } from "./output.js";

const PAGE_SIZE = 50;
const MAX_KEY_BYTES = 4096;
// The API keeps a finished job's log for 10 minutes after its runner ends: later, a log that is not there will not come.
const LOGS_KEPT_WITHIN_MS = 15 * 60_000;
const JOB_STATUSES = ["queued", "in_progress", "completed"];
const JOB_CONCLUSIONS = ["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required"];
// A runner session's state in the words --state takes, and the API's list statuses for each. A session whose job
// finished ends as stopped.
const RUNNER_STATES = { queued: ["queued"], running: ["running"], ended: ["completed", "idle_timeout", "stopped", "error"] };
// The runs-on line and labels to show when the API does not answer GET /v1/github/labels (an older build).
export const RUNS_ON = "embody-2vcpu-ubuntu-2604";
const LABELS = "Linux: embody-2vcpu-ubuntu-2604, embody-2vcpu-ubuntu-2404 and their -arm forms (larger sizes: see the labels list), macOS: embody-macos-latest";
const LABELS_TIMEOUT_MS = 5000;
// How often a followed job that is queued is read again, for its waiting reason.
const QUEUED_POLL_MS = 30_000;
// The lease fields a runner session shows: never its token or its toolbox.
const RUNNER_FIELDS = ["id", "name", "state", "result", "template", "os_version", "region", "user_id", "created_at", "ready_at", "released_at", "release_reason",
  "waiting_reason", "failure_reason", "end_remark", "credits_used", "credits_per_min"];
const ALWAYS = new Set(["id", "state", "template", "created_at", "credits_used", "credits_per_min"]);

const logsCutShort = (id) =>
  `(the job is over, and its last lines may be missing here: \`${NAME} jobs logs ${id}\` prints the whole log, which is kept a few minutes after the end)\n`;
// The API gets a job's steps when it starts and when it ends.
const stepsNote = (id) => `These are the steps as the job started: \`${NAME} jobs logs ${id} --follow\` shows the step it is on.\n`;
// For an API without GET /v1/github/usage, which shows only the leases.
const runnersNote = `GitHub runner jobs spend these credits, but are not among these leases: \`${NAME} list --state running\` lists them.\n`;

// What ubuntu-latest moves to and the labels that run, in the API's environment's spelling (stage-embody-… on stage),
// from the one mapping the API serves; the constants above when it does not answer.
async function runnerLabels(client) {
  const { transport } = client;
  try {
    const response = await transport.request({
      method: "GET",
      url: `${transport.options.baseUrl}/v1/github/labels`,
      context: "read the runner labels",
      idempotent: true,
      signal: AbortSignal.timeout(LABELS_TIMEOUT_MS),
    });
    const { machines, from_github: moves } = await response.json();
    const runsOn = moves?.find((move) => move.from === "ubuntu-latest")?.to;
    const running = (machines ?? []).filter((machine) => machine.available);
    if (!runsOn || running.length === 0) return { runsOn: RUNS_ON, labels: LABELS };
    const linux = running.filter((machine) => machine.os === "ubuntu" && machine.vcpus === 2).map((machine) => machine.label);
    const mac = running.filter((machine) => machine.os === "macos" && !machine.vcpus).map((machine) => machine.label);
    const sizes = [...new Set(running.filter((machine) => machine.os === "ubuntu" && machine.vcpus !== 2).map((machine) => machine.vcpus))].sort((a, b) => a - b);
    const parts = [`Linux: ${linux.join(", ")}${sizes.length ? ` (also ${sizes.join(", ")} vcpu)` : ""}`];
    if (mac.length) parts.push(`macOS: ${mac.join(", ")}`);
    return { runsOn, labels: parts.join(", ") };
  } catch {
    return { runsOn: RUNS_ON, labels: LABELS };
  }
}

function settingsOf(inv) {
  return config.resolve(inv.io.env, inv.apiUrl);
}

function clientOf(inv) {
  const settings = settingsOf(inv);
  if (settings.savedFor) {
    throw new RunnerError("NO_CREDENTIALS", `not signed in at ${settings.apiUrl}: the saved sign-in is for ${settings.savedFor}`, {
      nextStep: `run \`${NAME} auth login --api-url ${settings.apiUrl}\`, or set ${config.ENV_USERNAME} and ${config.ENV_ACCESS_KEY}`,
    });
  }
  if (!config.signedIn(settings)) {
    throw new RunnerError("NO_CREDENTIALS", "not signed in", { nextStep: `run \`${NAME} auth login\`, or set ${config.ENV_USERNAME} and ${config.ENV_ACCESS_KEY}` });
  }
  return { client: connect(settings, inv.io), settings };
}

function runnerView(lease) {
  const view = {};
  for (const field of RUNNER_FIELDS) {
    const value = lease.view[field];
    if (value !== undefined && value !== null && value !== "") view[field] = value;
    else if (ALWAYS.has(field)) view[field] = value ?? null;
  }
  return view;
}

// A job as the API sends it, without the signed link to its log.
function jobView(job) {
  const { log_url: _link, ...view } = job;
  return view;
}

function runnerState(state) {
  if (state === "provisioning") return "queued";
  if (["ready", "recovering", "releasing"].includes(state)) return "running";
  return state;
}

function jobId(text) {
  if (!/^\d+$/.test(text) || Number(text) <= 0 || !Number.isSafeInteger(Number(text))) {
    throw new UsageError(`"${text}" is not a job ID: it is GitHub's number of the job, as \`${NAME} jobs list\` shows it`);
  }
  return Number(text);
}

async function readKey(stdin) {
  let text = "";
  for await (const chunk of stdin) {
    text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (Buffer.byteLength(text) >= MAX_KEY_BYTES) break;
  }
  return Buffer.from(text).subarray(0, MAX_KEY_BYTES).toString("utf8").trim();
}

const login = {
  name: "auth login",
  usage: "auth login [--username NAME] [--access-key-stdin]",
  about: "Check a username and access key, and save them",
  example: `${NAME} auth login --username alice --access-key-stdin < access-key.txt`,
  flags: [
    { name: "username", kind: "string", usage: `your TestMu AI username (default: ${config.ENV_USERNAME})` },
    { name: "access-key-stdin", kind: "bool", usage: `read the access key from standard input (default: ${config.ENV_ACCESS_KEY})` },
  ],
  // The key never comes as an argument.
  async run(inv, args) {
    const { flags } = parse(inv, this, args);
    // New credentials: they go to the URL asked for or the default, never to the saved sign-in's.
    const settings = { path: config.configPath(inv.io.env), apiUrl: config.askedUrl(inv.io.env, inv.apiUrl) || config.DEFAULT_API_URL };
    settings.username = config.oneLine(flags.username || inv.io.env[config.ENV_USERNAME], flags.username ? "--username" : config.ENV_USERNAME);
    settings.accessKey = flags["access-key-stdin"] ? config.oneLine(await readKey(inv.io.stdin), "the access key") : config.oneLine(inv.io.env[config.ENV_ACCESS_KEY], config.ENV_ACCESS_KEY);
    if (!settings.username || !settings.accessKey) {
      throw new UsageError(
        `auth login needs --username (or ${config.ENV_USERNAME}), and the access key on standard input with --access-key-stdin (or in ${config.ENV_ACCESS_KEY})`,
      );
    }
    await checkKey(connect(settings, inv.io));
    const saved = { username: settings.username, access_key: settings.accessKey };
    if (settings.apiUrl !== config.DEFAULT_API_URL) saved.api_url = settings.apiUrl;
    config.save(settings.path, saved);
    if (inv.json) return inv.out(json({ username: settings.username, api_url: settings.apiUrl, saved_to: settings.path }));
    inv.out(`signed in as ${settings.username} at ${settings.apiUrl}\nsaved to ${settings.path}\n`);
  },
};

const status = {
  name: "auth status",
  usage: "auth status",
  about: "Show who is signed in, and check the key",
  async run(inv, args) {
    parse(inv, this, args);
    const { client, settings } = clientOf(inv);
    await checkKey(client);
    if (inv.json) {
      const view = settings.username ? { username: settings.username } : {};
      return inv.out(json({ ...view, api_url: settings.apiUrl, source: settings.source }));
    }
    inv.out(
      table([
        ["signed in as", settings.username || `the token in ${config.ENV_TOKEN}`],
        ["api", settings.apiUrl],
        ["credentials from", settings.source === config.SOURCE_FILE ? settings.path : settings.source],
      ]),
    );
  },
};

const logout = {
  name: "auth logout",
  usage: "auth logout",
  about: "Remove the saved sign-in",
  async run(inv, args) {
    parse(inv, this, args);
    const path = config.configPath(inv.io.env);
    const removed = config.remove(path);
    if (inv.json) return inv.out(json({ removed }));
    inv.out(removed ? `removed the saved sign-in ${path}\n` : "no saved sign-in\n");
  },
};

// Reads only: it never touches an AI client's configuration or a workflow.
const setup = {
  name: "setup",
  usage: "setup",
  about: "Check the sign-in and whether TestMu Embody Runners is set up, and say what to do next",
  async run(inv, args) {
    parse(inv, this, args);
    const { client, settings } = clientOf(inv);
    await checkKey(client);
    const used = await call(client.usage());
    const page = await call(client.github.jobs.list({ limit: 1 }), { missing: hints.noJobs, found: hints.noJobs, fallback: hints.noJobs });
    let runners = page.jobs.length;
    if (runners === 0 && page.code !== NOT_SET_UP) runners = (await call(client.github.runners.list({ limit: 1 }), { fallback: hints.session })).leases.length;
    // Only the API knows whether the GitHub App is installed: without its code, no job has run yet is all that is known.
    const notSetUp = page.code === NOT_SET_UP;
    const setUp = !notSetUp && runners > 0;
    const nextStep = page.nextStep || (notSetUp ? hints.notSetUp : hints.noJobYet);
    const who = settings.username || `the token in ${config.ENV_TOKEN}`;
    const labels = setUp ? undefined : await runnerLabels(client);
    if (inv.json) {
      const view = { username: settings.username || undefined, api_url: settings.apiUrl, source: settings.source, credits_available: used.credits.available, set_up: setUp };
      if (setUp && page.jobs[0]) view.latest_job = jobView(page.jobs[0]);
      if (!setUp) Object.assign(view, { code: page.code || undefined, next_step: nextStep, runs_on: labels.runsOn });
      return inv.out(json(view));
    }
    inv.out(`signed in as ${who} at ${settings.apiUrl} (credentials from ${settings.source === config.SOURCE_FILE ? settings.path : settings.source})\n`);
    inv.out(`credits available ${credits(used.credits.available)}\n\n`);
    if (setUp) {
      inv.out("TestMu Embody Runners is set up for this organization.\n");
      const latest = page.jobs[0];
      if (latest) inv.out(`latest job: ${latest.id} ${cell(latest.status)} ${cell([latest.repository, latest.workflow, latest.name].join(" · "))}\n`);
      inv.out(`next: \`${NAME} jobs list\` lists the jobs, \`${NAME} list\` the runner sessions\n`);
      return;
    }
    inv.out(
      (notSetUp
        ? "TestMu Embody Runners is not set up for this organization yet:\n  1. Install the TestMu AI Cloud GitHub App on your GitHub organization.\n"
        : "No job has run on TestMu Embody yet:\n  1. If the TestMu AI Cloud GitHub App is not on your GitHub organization yet, install it.\n") +
        "  2. In a GitHub Actions workflow, run a job on TestMu Embody:\n" +
        `       runs-on: ${labels.runsOn}\n` +
        `     Labels: ${labels.labels}\n` +
        `  3. Once the workflow runs, \`${NAME} jobs list\` shows the job.\n` +
        `next: ${terminalText(nextStep)}\n`,
    );
  },
};

// The runner jobs' minutes and credits this month and how many run now, or null from an API that does not serve them.
async function runnerUsage(client) {
  const { transport } = client;
  try {
    const response = await transport.request({ method: "GET", url: `${transport.options.baseUrl}/v1/github/usage`, context: "read the runner usage", idempotent: true });
    return await response.json();
  } catch (error) {
    const failure = explain(error);
    if (failure.status === 404) return null;
    throw failure;
  }
}

const minutes = (count) => (typeof count !== "number" ? NO_VALUE : Number.isInteger(count) ? String(count) : count.toFixed(1));
const known = (amount) => (typeof amount === "number" ? credits(amount) : "unknown");

const usage = {
  name: "usage",
  usage: "usage",
  about: "Show the organization's credits, and its runner jobs' minutes and credits this month and how many run",
  async run(inv, args) {
    parse(inv, this, args);
    const { client } = clientOf(inv);
    const used = await call(client.usage());
    const runners = await runnerUsage(client);
    if (inv.json) return inv.out(json({ ...used, runners }));
    const rows = [["credits available", credits(used.credits.available)], ["credits used today (UTC)", known(used.credits.used_today)]];
    if (!runners) {
      rows.push(["leases running", String(used.concurrency.running)], ["leases queued", String(used.concurrency.queued)],
        ["leases at once, at most", String(used.concurrency.limit)]);
      return inv.out(`${table(rows)}${runnersNote}runner usage is not available from this API\n`);
    }
    const { month = {}, concurrency = {} } = runners;
    rows.push(["runner minutes this month", `${minutes(month.minutes)}${month.since ? ` (since ${stamp(month.since)})` : ""}`],
      ["runner credits this month", known(month.credits)]);
    for (const machine of month.machines ?? []) {
      let text = `${minutes(machine.minutes)} minutes`;
      if (typeof machine.credits === "number") text += `, ${credits(machine.credits)} credits`;
      if (typeof machine.credits_per_min === "number") text += ` at ${credits(machine.credits_per_min)} a minute`;
      rows.push([`  ${cell(machine.machine)}`, text]);
    }
    rows.push(["runner jobs running", String(concurrency.running ?? 0)], ["runner jobs queued", String(concurrency.queued ?? 0)]);
    if (typeof concurrency.limit === "number") rows.push(["runner jobs at once, at most", String(concurrency.limit)]);
    inv.out(table(rows));
  },
};

const runnersList = {
  name: "list",
  usage: "list [--org] [--state STATE] [--search TEXT] [--limit N] [--before ID]",
  about: "List runner sessions, newest first",
  example: `${NAME} list --org --state running,queued`,
  flags: [
    { name: "org", kind: "bool", usage: "list the whole organization's sessions, not only yours" },
    { name: "state", kind: "string", usage: "queued, running or ended; several with commas" },
    { name: "search", kind: "string", usage: "text in the session's name (repository · workflow · job) or ID" },
    { name: "limit", kind: "int", default: PAGE_SIZE, usage: `sessions per page, 1 to ${PAGE_SIZE}` },
    { name: "before", kind: "string", usage: "only sessions older than this one: a full page ends with the ID to give" },
  ],
  async run(inv, args) {
    const { flags } = parse(inv, this, args);
    if (flags.limit < 1 || flags.limit > PAGE_SIZE) throw new UsageError(`--limit is 1 to ${PAGE_SIZE}`);
    const statuses = [];
    for (const state of flags.state.split(",").filter(Boolean)) {
      if (!Object.hasOwn(RUNNER_STATES, state)) throw new UsageError(`--state is queued, running or ended, not "${state}"`);
      statuses.push(...RUNNER_STATES[state]);
    }
    const { client } = clientOf(inv);
    const query = { limit: flags.limit, q: flags.search };
    if (flags.org) query.scope = "org";
    if (statuses.length) query.status = statuses;
    if (flags.before) query.before = flags.before;
    const page = await call(client.github.runners.list(query), { fallback: hints.session });
    const runners = page.leases.map(runnerView);
    if (inv.json) return inv.out(json(page.nextBefore ? { runners, next_before: page.nextBefore } : { runners }));
    const now = inv.io.now();
    if (runners.length > 0) {
      const rows = [["ID", "STATE", "RESULT", "IMAGE", "CREATED", "DURATION", "CREDITS", "NAME"]];
      for (const runner of runners) {
        rows.push([cell(runner.id), cell(runnerState(runner.state)), cell(runner.result), cell(runner.os_version), stamp(runner.created_at),
          elapsed(runner.ready_at, runner.released_at, now), credits(runner.credits_used), cell(runner.name)]);
      }
      inv.out(table(rows));
    } else {
      inv.out(flags.org ? "no runner sessions match\n" : "no runner sessions of yours match; --org lists the organization's\n");
    }
    if (page.nextBefore) inv.out(`older sessions: --before ${page.nextBefore}\n`);
  },
};

const runnersGet = {
  name: "get",
  usage: "get ID",
  about: "Show one runner session",
  example: `${NAME} get lse-github-runner-01JG0000000000000000000002`,
  async run(inv, args) {
    const { rest } = parse(inv, this, args, 1);
    const { client } = clientOf(inv);
    let lease;
    try {
      lease = await client.github.runners.get(rest[0]);
    } catch (error) {
      const failure = explain(error, { found: hints.session, fallback: hints.session });
      if (failure.code === "NOT_FOUND") failure.nextStep = hints.session;
      throw failure;
    }
    const runner = runnerView(lease);
    if (inv.json) return inv.out(json(runner));
    let state = runnerState(runner.state);
    if (state !== runner.state) state += ` (${runner.state})`;
    const rows = [["id", cell(runner.id)], ["name", cell(runner.name)], ["state", cell(state)]];
    for (const [label, value] of [["result", runner.result], ["waiting for", runner.waiting_reason], ["failure", runner.failure_reason], ["ended by", runner.release_reason],
      ["remark", runner.end_remark], ["template", runner.template], ["image", runner.os_version], ["region", runner.region]]) {
      if (value) rows.push([label, cell(value)]);
    }
    const now = inv.io.now();
    rows.push(["created", stamp(runner.created_at)], ["ready", stamp(runner.ready_at)], ["ended", stamp(runner.released_at)],
      ["duration", elapsed(runner.ready_at, runner.released_at, now)], ["credits used", credits(runner.credits_used)],
      ["credits per minute", credits(runner.credits_per_min)]);
    inv.out(table(rows));
  },
};

// How long a job waited for a runner, or has waited so far.
function queued(job, now) {
  return job.status === "queued" ? elapsed(job.created_at, null, now) : seconds(job.queued_seconds);
}

const jobsList = {
  name: "jobs list",
  usage: "jobs list [--repo OWNER/NAME] [--status STATUS] [--conclusion RESULT] [--run ID] [--lease ID] [--limit N] [--before ID]",
  about: "List GitHub jobs, newest first",
  example: `${NAME} jobs list --repo acme/shop --conclusion failure`,
  flags: [
    { name: "repo", kind: "string", usage: "only this repository's jobs, as OWNER/NAME" },
    { name: "status", kind: "string", usage: JOB_STATUSES.join(", ") },
    { name: "conclusion", kind: "string", usage: JOB_CONCLUSIONS.join(", ") },
    { name: "run", kind: "int", usage: "only this workflow run's jobs, by GitHub's run ID" },
    { name: "lease", kind: "string", usage: "only the job that ran in this runner session" },
    { name: "limit", kind: "int", default: PAGE_SIZE, usage: `jobs per page, 1 to ${PAGE_SIZE}` },
    { name: "before", kind: "int", usage: "only jobs older than this job: a full page ends with the ID to give" },
  ],
  async run(inv, args) {
    const { flags } = parse(inv, this, args);
    if (flags.repo && flags.repo.split("/").length !== 2) throw new UsageError(`--repo is OWNER/NAME, not "${flags.repo}"`);
    if (flags.limit < 1 || flags.limit > PAGE_SIZE) throw new UsageError(`--limit is 1 to ${PAGE_SIZE}`);
    if (flags.status && !JOB_STATUSES.includes(flags.status)) throw new UsageError(`--status is ${JOB_STATUSES.join(", ")}, not "${flags.status}"`);
    if (flags.conclusion && !JOB_CONCLUSIONS.includes(flags.conclusion)) {
      throw new UsageError(`--conclusion is ${JOB_CONCLUSIONS.join(", ")}, not "${flags.conclusion}"`);
    }
    if (flags.run < 0 || flags.before < 0) throw new UsageError("--run and --before take GitHub's IDs, which are positive numbers");
    const { client } = clientOf(inv);
    const query = { limit: flags.limit, status: flags.status || undefined, conclusion: flags.conclusion, repository: flags.repo || undefined, runId: flags.run,
      leaseId: flags.lease, before: flags.before };
    const page = await call(client.github.jobs.list(query), { missing: hints.noJobs, found: hints.noJobs, fallback: hints.noJobs });
    if (inv.json) {
      const view = { jobs: page.jobs.map(jobView) };
      if (page.nextBefore) view.next_before = page.nextBefore;
      if (page.code) view.code = page.code;
      if (page.nextStep) view.next_step = page.nextStep;
      return inv.out(json(view));
    }
    if (page.jobs.length === 0) {
      const filtered = flags.repo || flags.status || flags.conclusion || flags.run || flags.lease || flags.before;
      inv.out(filtered || page.code ? "no jobs match\n" : `no job has run on TestMu Embody yet: run a workflow job with\n  runs-on: ${(await runnerLabels(client)).runsOn}\n`);
      if (page.nextStep) inv.out(`next: ${terminalText(page.nextStep)}\n`);
      return;
    }
    const now = inv.io.now();
    // The WAITING column only when a job has a reason, so the usual table stays narrow.
    const waits = page.jobs.some((job) => job.waiting_reason);
    const rows = [["ID", "STATUS", ...(waits ? ["WAITING"] : []), "CONCLUSION", "CREATED", "QUEUED", "DURATION", "LABEL", "REPOSITORY", "BRANCH", "WORKFLOW", "NAME"]];
    for (const job of page.jobs) {
      rows.push([String(job.id), cell(job.status), ...(waits ? [cell(job.waiting_reason?.code)] : []), cell(job.conclusion), stamp(job.created_at), queued(job, now),
        elapsed(job.started_at, job.completed_at, now), cell(job.label), cell(job.repository), cell(job.branch), cell(job.workflow), cell(job.name)]);
    }
    inv.out(table(rows));
    if (page.nextBefore) inv.out(`older jobs: --before ${page.nextBefore}\n`);
  },
};

async function getJob(client, id) {
  return call(client.github.jobs.get(id), { missing: hints.noJobs, found: hints.job, fallback: hints.job });
}

const jobsView = {
  name: "jobs view",
  usage: "jobs view JOB_ID",
  about: "Show one job with its run, runner and steps (as of its start while it runs)",
  example: `${NAME} jobs view 9003`,
  async run(inv, args) {
    const { rest } = parse(inv, this, args, 1);
    const id = jobId(rest[0]);
    const { client } = clientOf(inv);
    const job = await getJob(client, id);
    if (inv.json) return inv.out(json(jobView(job)));
    const now = inv.io.now();
    const conclusion = job.conclusion ? ` (${job.conclusion})` : "";
    const runner = (job.runner?.name ?? "") + (job.runner?.lease_id ? ` in session ${job.runner.lease_id}` : "");
    const rows = [
      ["job", `${job.id} ${cell(job.name)}`],
      ["workflow", cell(job.workflow)],
      ["repository", cell(job.repository)],
      ["branch", `${cell(job.branch)} at ${cell(job.commit)}`],
    ];
    if (job.pull_request) rows.push(["pull request", cell([job.pull_request.number ? `#${job.pull_request.number}` : "", job.pull_request.url].filter(Boolean).join(" "))]);
    rows.push(["run", `${job.run?.id ?? 0}, attempt ${job.run?.attempt ?? 0}`], ["status", cell(job.status + conclusion)]);
    const waiting = job.waiting_reason;
    if (waiting) rows.push(["waiting", waiting.message ? `${cell(waiting.message)} (${cell(waiting.code)})` : cell(waiting.code)]);
    if (job.failed_step) rows.push(["failed at", cell(`step ${job.failed_step.number} ${job.failed_step.name ?? ""}`)]);
    rows.push(
      ["label", cell(job.label)],
      ["runner", cell(runner)],
      ["created", stamp(job.created_at)],
      ["started", stamp(job.started_at)],
      ["completed", stamp(job.completed_at)],
      ["queued for", queued(job, now)],
      ["ran for", elapsed(job.started_at, job.completed_at, now)],
    );
    if (typeof job.credits_used === "number") {
      rows.push(["credits", credits(job.credits_used) + (typeof job.credits_per_min === "number" ? ` at ${credits(job.credits_per_min)} a minute` : "")]);
    }
    rows.push(["on GitHub", cell(job.url)]);
    inv.out(table(rows));
    if (!job.steps?.length) return;
    const steps = [["STEP", "STATUS", "CONCLUSION", "DURATION", "NAME"]];
    for (const step of job.steps) {
      steps.push([String(step.number), cell(step.status), cell(step.conclusion), step.completed_at ? elapsed(step.started_at, step.completed_at, now) : NO_VALUE, cell(step.name)]);
    }
    inv.out(`\n${table(steps)}`);
    if (job.status === "in_progress") inv.out(stepsNote(id));
  },
};

// Prints a job's output as it comes, and says how many earlier lines the API no longer keeps.
function printer(inv) {
  let last = 0;
  let step = 0;
  return (line) => {
    if (inv.json) {
      const view = { seq: line.seq, time: line.time ?? "" };
      if (line.step) view.step = line.step;
      if (line.step_name) view.step_name = line.step_name;
      inv.out(`${JSON.stringify({ ...view, text: line.text ?? "" })}\n`);
    } else {
      const missing = line.seq - last - 1;
      if (missing > 0) inv.err(`(${missing} earlier lines are no longer kept)\n`);
      if ((line.step ?? 0) !== step && line.step_name) inv.out(`== step ${line.step}: ${cell(line.step_name)} ==\n`);
      inv.out(`${terminalText(line.text)}\n`);
    }
    last = line.seq;
    step = line.step ?? 0;
  };
}

// What to do about the reason a queued job waits: following it would only wait.
const WAITING_FIXES = {
  free_minutes_used: "the Free plan's 10 hours of runner jobs are used: upgrade the plan, and queued jobs start",
  no_plan: "the organization's plan does not include TestMu Embody Runners: choose a plan that does",
  unknown_label: `the job's runs-on is not a TestMu Embody label: change it to one, such as ${RUNS_ON}`,
  public_repository_not_allowed:
    "the repository is public: an organization admin allows public repositories in the Default runner group (GitHub organization settings, Actions, Runner groups)",
};

function waitingFix(id, reason) {
  return WAITING_FIXES[reason.code] ?? `the job waits: ${terminalText(reason.message || reason.code)}; \`${NAME} jobs view ${id}\` shows it`;
}

// While a followed job is queued, says why on stderr, and again when the reason changes. Best effort: the log is
// what matters, so a failed read is let be.
function watchQueued(inv, client, id) {
  const seen = { status: "", reason: null };
  let stopped = false;
  let timer;
  let said = "";
  const check = async () => {
    try {
      const job = await client.github.jobs.get(id);
      if (stopped) return;
      seen.status = job.status;
      seen.reason = job.waiting_reason ?? null;
      if (job.status !== "queued") return;
      const line = `queued: ${terminalText(job.waiting_reason?.message || "waiting for a runner")}\n`;
      if (line !== said) inv.err(line);
      said = line;
    } catch {
      // The log's own read says what is wrong.
    }
    if (stopped) return;
    timer = setTimeout(check, inv.io.queuedPollMs ?? QUEUED_POLL_MS);
    timer.unref?.();
  };
  check();
  return {
    seen,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

// A job without output here gets the CLI's own next step: how to wait for it, or where else to read it. A finished job
// whose log is not kept answers 410, or 404 from a newer API.
async function logsHint(inv, client, id, failure) {
  if (!(failure instanceof RunnerError)) return failure;
  if (failure.status === 409) {
    failure.nextStep = `\`${NAME} jobs logs ${id} --follow\` waits for the job to start`;
    try {
      const job = await client.github.jobs.get(id);
      if (job.waiting_reason) failure.nextStep = waitingFix(id, job.waiting_reason);
    } catch {
      // Without the job, following it is still the way to wait.
    }
    return failure;
  }
  if (failure.status !== 410 && !(failure.status === 404 && failure.code === "NOT_FOUND")) return failure;
  let job;
  try {
    job = await client.github.jobs.get(id);
  } catch {
    return failure;
  }
  if (!job.url || (failure.status === 404 && job.status !== "completed")) return failure;
  failure.nextStep = `read the job's log on GitHub: ${job.url}`;
  if (!job.completed_at || inv.io.now() - Date.parse(job.completed_at) < LOGS_KEPT_WITHIN_MS) {
    failure.nextStep = `a finished job's log is kept here a few minutes after its end: retry then, or ${failure.nextStep}`;
  }
  return failure;
}

// seen is what the watch last read of a job that printed nothing, or null once it has.
function timedOut(id, timeout, seen) {
  if (seen?.status === "queued") {
    const nextStep = seen.reason ? waitingFix(id, seen.reason) : `\`${NAME} jobs view ${id}\` shows the job; follow it again with a longer --timeout`;
    return new RunnerError("TIMEOUT", `job ${id} is still queued after ${seconds(timeout)}`, { nextStep });
  }
  return new RunnerError("TIMEOUT", `job ${id} is still running after ${seconds(timeout)}`, { nextStep: `\`${NAME} jobs logs ${id} --follow\` reads on` });
}

const jobsLogs = {
  name: "jobs logs",
  usage: "jobs logs JOB_ID [--follow] [--timeout SECONDS]",
  about: "Print a finished job's log, or a running job's output",
  example: `${NAME} jobs logs 9004 --follow --timeout 1800`,
  flags: [
    { name: "follow", kind: "bool", usage: "read until the job ends, waiting for a job that has not started" },
    { name: "timeout", kind: "int", usage: "with --follow, give up after this many seconds (default: 0, no limit)" },
  ],
  // A finished job's whole log, or a running job's so far; with --follow, on until the job ends. A stream that closes
  // before that is read on from the last line printed.
  async run(inv, args) {
    const { flags, rest } = parse(inv, this, args, 1);
    const id = jobId(rest[0]);
    if (flags.timeout < 0) throw new UsageError("--timeout is a number of seconds, 0 for no limit");
    if (flags.timeout && !flags.follow) throw new UsageError("--timeout goes with --follow");
    const { client } = clientOf(inv);
    const options = { follow: flags.follow };
    if (inv.io.quietMs !== undefined) options.quietMs = inv.io.quietMs;
    if (inv.io.retryWaitMs !== undefined) options.retryWaitMs = inv.io.retryWaitMs;
    const deadline = new AbortController();
    const timer = flags.timeout ? setTimeout(() => deadline.abort(), flags.timeout * 1000) : undefined;
    if (timer) options.signal = deadline.signal;
    const watch = flags.follow ? watchQueued(inv, client, id) : undefined;
    const logs = client.github.jobs.logs(id, options);
    const print = printer(inv);
    const { stdout } = inv.io;
    let read = false;
    try {
      for await (const line of logs) {
        if (!read) watch?.stop();
        read = true;
        print(line);
        if (stdout.writableNeedDrain) await once(stdout, "drain");
      }
    } catch (error) {
      // The reader is gone, as with `| head`: nothing is left to print to.
      if (error?.code === "EPIPE") return;
      if (deadline.signal.aborted) throw timedOut(id, flags.timeout, read ? null : watch.seen);
      throw await logsHint(inv, client, id, explain(error, { missing: hints.noJobs, found: hints.job, fallback: hints.job }));
    } finally {
      clearTimeout(timer);
      watch?.stop();
    }
    if (logs.stop === "cut_short") inv.err(logsCutShort(id));
  },
};

export function summarize(samples) {
  const summary = { samples: samples.length };
  const peak = (field) => Math.max(0, ...samples.map((sample) => sample[field] ?? 0));
  if (samples.length > 0) {
    summary.from = samples[0].time;
    summary.to = samples.at(-1).time;
  }
  const count = samples.length || 1;
  summary.cpu_avg_pct = samples.length ? Math.round((samples.reduce((sum, sample) => sum + (sample.cpu_pct ?? 0), 0) / count) * 100) / 100 : 0;
  summary.cpu_peak_pct = peak("cpu_pct");
  summary.mem_avg_bytes = samples.length ? Math.floor(samples.reduce((sum, sample) => sum + (sample.mem_used_bytes ?? 0), 0) / count) : 0;
  summary.mem_peak_bytes = peak("mem_used_bytes");
  summary.mem_total_bytes = peak("mem_total_bytes");
  if (peak("disk_used_bytes")) summary.disk_peak_bytes = peak("disk_used_bytes");
  if (peak("disk_total_bytes")) summary.disk_total_bytes = peak("disk_total_bytes");
  summary.net_rx_peak_bps = peak("net_rx_bps");
  summary.net_tx_peak_bps = peak("net_tx_bps");
  return summary;
}

const jobsMetrics = {
  name: "jobs metrics",
  usage: "jobs metrics JOB_ID",
  about: "Show how much CPU, memory, disk and network a job used",
  example: `${NAME} jobs metrics 9003`,
  async run(inv, args) {
    const { rest } = parse(inv, this, args, 1);
    const id = jobId(rest[0]);
    const { client } = clientOf(inv);
    const job = await getJob(client, id);
    const leaseId = job.runner?.lease_id;
    if (!leaseId) {
      throw new RunnerError("NOT_FOUND", `job ${id} has no runner session, so it has no metrics`, {
        nextStep: `metrics start when a runner takes the job; \`${NAME} jobs view\` shows whether one has`,
      });
    }
    const { samples, complete } = await jobMetrics(client, leaseId);
    const summary = summarize(samples);
    if (inv.json) return inv.out(json({ job_id: id, lease_id: leaseId, complete, summary, samples }));
    if (samples.length === 0) return inv.out(`job ${id} has no samples${complete ? "" : " yet"}\n`);
    const soFar = complete ? "" : " (so far: the job's session has not ended)";
    const rows = [
      ["job", `${id} ${cell([job.repository, job.workflow, job.name].join(" · "))}`],
      ["samples", `${summary.samples}, from ${stamp(summary.from)} to ${stamp(summary.to)}${soFar}`],
      ["cpu", `average ${summary.cpu_avg_pct.toFixed(1)}%, peak ${summary.cpu_peak_pct.toFixed(1)}%`],
      ["memory", `average ${byteCount(summary.mem_avg_bytes)}, peak ${byteCount(summary.mem_peak_bytes)}, of ${byteCount(summary.mem_total_bytes)}`],
    ];
    if (summary.disk_total_bytes) rows.push(["disk", `peak ${byteCount(summary.disk_peak_bytes ?? 0)}, of ${byteCount(summary.disk_total_bytes)}`]);
    rows.push(["network", `peak ${(summary.net_rx_peak_bps / 1e6).toFixed(1)} Mbit/s in, ${(summary.net_tx_peak_bps / 1e6).toFixed(1)} Mbit/s out`]);
    inv.out(table(rows));
  },
};

const version = {
  name: "version",
  usage: "version",
  about: "Print the version",
  async run(inv, args) {
    parse(inv, this, args);
    inv.out(inv.json ? json({ version: inv.io.version }) : `${NAME} ${inv.io.version}\n`);
  },
};

// Every command, in the order help lists them.
export const commands = [login, status, logout, setup, usage, runnersList, runnersGet, jobsList, jobsView, jobsLogs, jobsMetrics, version];

