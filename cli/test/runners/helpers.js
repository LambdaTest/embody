// Shared by the runners-*.test.js files: the SDK's fake TestMu Embody API, and embody runners run in process against it.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { startFake } from "@testmuai/embody-sdk/fake";
import { run } from "../../lib/runners/cli.js";

export const ALICE_KEY = "fake-access-key-alice";
export const ALICE_TOKEN = Buffer.from(`alice:${ALICE_KEY}`).toString("base64");

// Serves the fake, after change, and signs Alice in through the environment. now is the fake's own clock at its start,
// so durations print exactly.
export async function start(options = { github: true }, t) {
  const fake = await startFake(options);
  t?.after(() => fake.close());
  const home = mkdtempSync(join(tmpdir(), "embody-runners-home-"));
  const env = { HOME: home, EMBODY_API_URL: fake.url, LT_USERNAME: "alice", LT_ACCESS_KEY: ALICE_KEY };
  const seeded = fake.github?.jobs.get(9005);
  const now = seeded ? Date.parse(seeded.view.created_at) + 30_000 : Date.now();
  const session = {
    fake,
    env,
    home,
    now,
    io: {},
    signOut() {
      delete env.LT_USERNAME;
      delete env.LT_ACCESS_KEY;
    },
    run: (...args) => runWith(session, "", args),
    runWith: (stdin, ...args) => runWith(session, stdin, args),
    // Runs in the background: out() and err() are what it has printed so far.
    spawn: (...args) => {
      const out = capture();
      const err = capture();
      const done = run(args, { stdin: Readable.from([]), stdout: out, stderr: err, env, now: () => session.now, ...session.io }).then((exit) => ({
        exit,
        stdout: out.text,
        stderr: err.text,
      }));
      return { done, out: () => out.text, err: () => err.text };
    },
    calls: (part) => fake.requests.filter((request) => request.path.includes(part)),
  };
  return session;
}

function capture() {
  const sink = { text: "", write: (chunk) => ((sink.text += chunk), true) };
  return sink;
}

async function runWith(session, stdin, args) {
  const out = capture();
  const err = capture();
  const exit = await run(args, { stdin: Readable.from(stdin ? [stdin] : []), stdout: out, stderr: err, env: session.env, now: () => session.now, ...session.io });
  return { exit, stdout: out.text, stderr: err.text };
}

export function has(text, ...parts) {
  for (const part of parts) assert.ok(text.includes(part), `${JSON.stringify(part)} is missing from:\n${text}`);
}

export function lacks(text, ...parts) {
  for (const part of parts) assert.ok(!text.includes(part), `${JSON.stringify(part)} should not be in:\n${text}`);
}

// The cells of the table row whose first cell is first; cells are two or more spaces apart.
export function row(table, first) {
  for (const line of table.split("\n")) {
    const cells = line.split(/ {2,}/).map((text) => text.trim()).filter(Boolean);
    if (cells[0] === first) return cells;
  }
  assert.fail(`no row ${JSON.stringify(first)} in:\n${table}`);
}

// The first cell of every row that is a session's ID or a job's.
export function firstCells(table) {
  return table
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((first) => /^\d+$/.test(first) || first?.startsWith("lse-"));
}

export async function waitFor(check, what = "the condition") {
  for (let tries = 0; !check(); tries++) {
    assert.ok(tries < 500, `${what} never held`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// A server of its own, for answers the fake does not give.
export async function serve(handler, t) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    handler(request, response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t?.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

// A TestMu Embody API from before TestMu Embody Runners: it checks no key, and answers every GitHub route with its router's plain 404.
export async function apiWithoutJobs(t) {
  return serve((request, response) => {
    if (request.url === "/v1/templates") return response.end("{}");
    if (request.url === "/v1/usage") return response.end('{"credits":{"available":1,"used_today":0},"concurrency":{"running":0,"queued":0,"limit":1}}');
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("404 page not found\n");
  }, t);
}

// The runner sessions the fake seeds for Alice, newest first: running, the Mac one, lint's and an older one.
export function sessions(fake) {
  return [...fake.service.leases.values()].filter((lease) => lease.template.startsWith("github-runner")).sort((a, b) => (a.id < b.id ? 1 : -1)).map((lease) => lease.id);
}
