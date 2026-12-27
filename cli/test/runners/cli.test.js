import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { commands } from "../../lib/runners/commands.js";
import { ALICE_KEY, has, lacks, serve, sessions, start } from "./helpers.js";

const bin = fileURLToPath(new URL("../../bin/embody.js", import.meta.url));
const VERSION = JSON.parse((await import("node:fs")).readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

test("help lists every command and calls no API", async (t) => {
  const session = await start(undefined, t);
  for (const args of [[], ["help"], ["--help"], ["-h"]]) {
    const got = await session.run(...args);
    assert.equal(got.exit, 0, got.stderr);
    assert.equal(got.stderr, "");
    has(got.stdout, `embody runners ${VERSION}: `, "runs-on", "embody runners setup");
    for (const known of commands) has(got.stdout, `  embody runners ${known.name} `);
  }
  for (const args of [["jobs"], ["jobs", "--help"], ["jobs", "-h"], ["help", "jobs"]]) {
    const got = await session.run(...args);
    assert.equal(got.exit, 0, got.stderr);
    has(got.stdout, "embody runners jobs list ", "embody runners jobs view ", "embody runners jobs logs ", "embody runners jobs metrics ");
    lacks(got.stdout, "embody runners usage", "embody runners list ");
  }
  has((await session.run("auth")).stdout, "embody runners auth login ", "embody runners auth status ", "embody runners auth logout ");
  for (const args of [["list", "--help"], ["help", "list"]]) {
    const got = await session.run(...args);
    assert.equal(got.exit, 0);
    has(got.stdout, "usage: embody runners list [--org]", "Example: embody runners list ", "--org ", "--state VALUE", "--search VALUE", "--limit VALUE",
      "--before VALUE", "--json ", "--api-url VALUE");
  }
  assert.deepEqual(session.fake.requests, []);
});

test("the examples in help work", async (t) => {
  const session = await start({ github: true, orgScope: true }, t);
  for (const known of commands) {
    if (!known.example) continue;
    const [words, input] = known.example.replace(/^embody runners /, "").split(" < ");
    const args = words.split(" ").map((word) => (word.startsWith("lse-github-runner-") ? sessions(session.fake)[0] : word));
    assert.ok(words.startsWith(known.name), known.example);
    if (known.name === "jobs logs") session.fake.appendJobLines(9004, ["done"], { end: true });
    const got = await session.runWith(input ? `${ALICE_KEY}\n` : "", ...args);
    assert.equal(got.exit, 0, `${known.example}: ${got.stderr}`);
  }
});

test("version", async (t) => {
  const session = await start(undefined, t);
  for (const args of [["version"], ["--version"]]) assert.equal((await session.run(...args)).stdout, `embody runners ${VERSION}\n`);
  assert.deepEqual(JSON.parse((await session.run("version", "--json")).stdout), { version: VERSION });
});

test("a command line the CLI cannot read is a usage error, and calls no API", async (t) => {
  const cases = [
    [["nope"], 'unknown command "nope"'],
    [["--json", "usage"], "--json is not a command: flags go after the command"],
    [["jobs", "nope"], 'unknown command "jobs nope"'],
    [["help", "nope"], 'unknown command "nope"'],
    [["help", "jobs", "nope"], 'unknown command "jobs nope"'],
    [["usage", "--nope"], "flag provided but not defined: -nope"],
    [["usage", "extra"], "usage takes 0 argument(s), not 1"],
    [["get"], "get takes 1 argument(s), not 0"],
    [["list", "--state", "done"], '--state is queued, running or ended, not "done"'],
    [["list", "--limit", "0"], "--limit is 1 to 50"],
    [["list", "--limit", "51"], "--limit is 1 to 50"],
    [["list", "--limit"], "flag needs an argument: -limit"],
    [["jobs", "list", "--status", "done"], '--status is queued, in_progress, completed, not "done"'],
    [["jobs", "list", "--conclusion", "passed"], '--conclusion is success, failure, neutral, cancelled, skipped, timed_out, action_required, not "passed"'],
    [["jobs", "list", "--repo", "shop"], '--repo is OWNER/NAME, not "shop"'],
    [["jobs", "list", "--limit", "51"], "--limit is 1 to 50"],
    [["jobs", "list", "--run", "-1"], "--run and --before take GitHub's IDs"],
    [["jobs", "list", "--before", "abc"], 'invalid value "abc" for flag -before'],
    [["jobs", "list", "--json=maybe"], 'invalid boolean value "maybe" for -json'],
    [["jobs", "view", "abc"], '"abc" is not a job ID'],
    [["jobs", "logs", "0"], '"0" is not a job ID'],
    [["jobs", "metrics", "1.5"], '"1.5" is not a job ID'],
    [["jobs", "logs"], "jobs logs takes 1 argument(s), not 0"],
  ];
  const session = await start(undefined, t);
  for (const [args, want] of cases) {
    const got = await session.run(...args);
    assert.equal(got.exit, 2, `${args.join(" ")}: ${got.stderr}`);
    assert.equal(got.stdout, "");
    let next = "next: embody runners --help\n";
    for (const known of commands) if (`${args.join(" ")} `.startsWith(`${known.name} `)) next = `next: embody runners ${known.name} --help\n`;
    has(got.stderr, "error: USAGE: ", want, next);
  }
  assert.deepEqual(session.fake.requests, []);
});

test("with --json an error is JSON on stdout", async (t) => {
  const session = await start(undefined, t);
  const cases = [
    { args: ["usage", "--json", "extra"], exit: 2, want: { code: "USAGE", message: "usage takes 0 argument(s), not 1", next_step: "embody runners usage --help" } },
    { args: ["get", "lse-github-runner-none", "--json"], exit: 1,
      want: { code: "NOT_FOUND", message: "get lease lse-github-runner-none: lease not found",
        next_step: "`embody runners list` shows your sessions. A session can be read only by the user its GitHub App installation is connected to" } },
    { signedOut: true, args: ["usage", "--json"], exit: 3,
      want: { code: "NO_CREDENTIALS", message: "not signed in", next_step: "run `embody runners auth login`, or set LT_USERNAME and LT_ACCESS_KEY" } },
  ];
  for (const { args, exit, want, signedOut } of cases) {
    if (signedOut) session.signOut();
    const got = await session.run(...args);
    assert.equal(got.exit, exit);
    assert.equal(got.stderr, "");
    assert.deepEqual(JSON.parse(got.stdout).error, want);
  }
});

test("--json makes a usage error JSON wherever it stands among the flags", async (t) => {
  const session = await start(undefined, t);
  for (const args of [["usage", "--json", "--nope"], ["usage", "--nope", "--json"], ["jobs", "list", "--json", "--limit"], ["usage", "-json=true", "--nope"]]) {
    const got = await session.run(...args);
    assert.equal(got.exit, 2, args.join(" "));
    assert.equal(got.stderr, "");
    assert.equal(JSON.parse(got.stdout).error.code, "USAGE", args.join(" "));
  }
  const plain = await session.run("usage", "--json=false", "--nope");
  assert.equal(plain.stdout, "");
  has(plain.stderr, "error: USAGE: flag provided but not defined: -nope\n");
  assert.deepEqual(session.fake.requests, []);
});

test("a network error says why, without a proxy's password", async (t) => {
  const session = await start(undefined, t);
  const port = await new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
  session.env.EMBODY_API_URL = `http://127.0.0.1:${port}`;
  for (const args of [["usage"], ["usage", "--json"]]) {
    const got = await session.run(...args);
    assert.equal(got.exit, 1);
    has(got.stdout + got.stderr, `read usage: fetch failed (ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:${port})`);
  }
  delete session.env.EMBODY_API_URL;
  session.io.fetch = async () => {
    const reason = Object.assign(new Error("Proxy response (407) from http://proxyuser:proxy-secret@proxy.example:3128 !== 200"), { code: "UND_ERR_ABORTED" });
    throw new TypeError("fetch failed", { cause: reason });
  };
  const got = await session.run("usage");
  has(got.stderr, "read usage: fetch failed (UND_ERR_ABORTED: Proxy response (407) from http://proxy.example:3128 !== 200)");
  lacks(got.stderr, "proxyuser", "proxy-secret");
});

test("the API URL must be https, or http on localhost, and the flag wins over the environment", async (t) => {
  const session = await start(undefined, t);
  const api = session.env.EMBODY_API_URL;
  let got = await session.run("usage", "--api-url", "http://api.example");
  assert.equal(got.exit, 1);
  has(got.stderr, "error: FAILED: the API URL must be https; http is allowed for localhost only");
  got = await session.run("usage", "--api-url", "https://user:pass@api.example");
  has(got.stderr, "error: FAILED: the API URL must be a URL like https://embody-api.lambdatest.com, without a username, query or fragment");
  assert.deepEqual(session.fake.requests, []);

  session.env.EMBODY_API_URL = "http://localhost:1";
  got = await session.run("usage");
  assert.equal(got.exit, 1);
  has(got.stderr, "error: NETWORK: read usage: ", "next: check the network and the API URL, then retry\n");
  got = await session.run("usage", "--api-url", `${api}/`);
  assert.equal(got.exit, 0, got.stderr);
});

test("an API that is down says so, after one call", async (t) => {
  const session = await start(undefined, t);
  session.fake.inject({ path: "/v1/usage", status: 503, body: { error: "the service is unavailable" } });
  const got = await session.run("usage");
  assert.equal(got.exit, 1);
  assert.equal(got.stdout, "");
  assert.equal(got.stderr, "error: UNAVAILABLE: read usage: the service is unavailable\nnext: retry in a few seconds\n");
  assert.equal(session.calls("/v1/usage").length, 1);
});

test("a redirect is not followed, so the credentials reach no other host", async (t) => {
  const other = await serve((_, response) => response.end("{}"), t);
  const redirecting = await serve((_, response) => {
    response.writeHead(302, { location: `${other.url}/v1/usage` });
    response.end();
  }, t);
  const session = await start(undefined, t);
  session.env.EMBODY_API_URL = redirecting.url;
  const got = await session.run("usage");
  assert.equal(got.exit, 1);
  has(got.stderr, "read usage: HTTP 302", "next: the API URL redirects, and the CLI does not follow a redirect with your credentials: set the URL it leads to\n");
  assert.equal(other.requests.length, 0);
});

test("every call is a GET with the caller's own credentials and the CLI's user agent", async (t) => {
  const session = await start(undefined, t);
  session.fake.appendJobLines(9004, ["done"], { end: true });
  for (const args of [["auth", "status"], ["usage"], ["setup"], ["list"], ["get", sessions(session.fake)[0]], ["jobs", "list"], ["jobs", "view", "9003"],
    ["jobs", "logs", "9004", "--follow"], ["jobs", "metrics", "9003"]]) {
    const got = await session.run(...args);
    assert.equal(got.exit, 0, `${args.join(" ")}: ${got.stderr}`);
  }
  for (const request of session.fake.requests) {
    assert.equal(request.method, "GET", request.path);
    assert.equal(request.authorization, `Basic ${Buffer.from(`alice:${ALICE_KEY}`).toString("base64")}`, request.path);
  }
  const own = await serve((_, response) => response.end('{"credits":{"available":1,"used_today":0},"concurrency":{"running":0,"queued":0,"limit":1}}'), t);
  session.env.EMBODY_API_URL = own.url;
  assert.equal((await session.run("usage")).exit, 0);
  assert.equal(own.requests[0].headers["user-agent"], `embody-runners/${VERSION}`);
});

// Async: the fake answers on this process's event loop.
function runBin(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, "runners", ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

test("the bin runs on its own and exits once done", async (t) => {
  const session = await start(undefined, t);
  const env = { PATH: process.env.PATH, HOME: session.home, EMBODY_API_URL: session.fake.url, LT_USERNAME: "alice", LT_ACCESS_KEY: ALICE_KEY };
  const started = Date.now();
  const r = await runBin(["usage"], env);
  assert.equal(r.status, 0, r.stderr);
  has(r.stdout, "credits available         250.50\n");
  assert.ok(Date.now() - started < 10_000, "the process lingered after its answer");
  const signedOut = await runBin(["usage"], { PATH: process.env.PATH, HOME: session.home, EMBODY_API_URL: session.fake.url });
  assert.equal(signedOut.status, 3);
  has(signedOut.stderr, "error: NO_CREDENTIALS: not signed in\n");
});
