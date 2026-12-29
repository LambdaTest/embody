import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configPath, save } from "../../lib/runners/config.js";
import { ALICE_KEY, ALICE_TOKEN, has, lacks, row, start } from "./helpers.js";

const savedPath = (session) => join(session.home, ".config", "embody", "config.json");
const signInNext = "next: check the username and access key, then run `embody runners auth login`\n";
const needs =
  "error: USAGE: auth login needs --username (or LT_USERNAME), and the access key on standard input with --access-key-stdin (or in LT_ACCESS_KEY)\n" +
  "next: embody runners auth login --help\n";

test("auth login checks the key and saves it for its owner only", async (t) => {
  const cases = [
    { name: "the key on standard input", stdin: `${ALICE_KEY}\r\n`, args: ["--username", "alice", "--access-key-stdin"] },
    { name: "the username and key of the environment", vars: { LT_USERNAME: "alice", LT_ACCESS_KEY: ALICE_KEY }, args: [] },
    { name: "the flag's username over the environment's", vars: { LT_USERNAME: "bob", LT_ACCESS_KEY: ALICE_KEY }, args: ["--username", "alice"] },
    { name: "whatever token the environment has", vars: { EMBODY_TOKEN: "fake-token-nobody-has" }, stdin: ALICE_KEY, args: ["--access-key-stdin", "--username", "alice"] },
  ];
  for (const { name, vars = {}, stdin = "", args } of cases) {
    await t.test(name, async (t) => {
      const session = await start(undefined, t);
      session.signOut();
      Object.assign(session.env, vars);
      const path = savedPath(session);
      const got = await session.runWith(stdin, "auth", "login", ...args);
      assert.equal(got.exit, 0, got.stderr);
      assert.equal(got.stdout, `signed in as alice at ${session.env.EMBODY_API_URL}\nsaved to ${path}\n`);
      lacks(got.stdout + got.stderr, ALICE_KEY);
      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { username: "alice", access_key: ALICE_KEY, api_url: session.env.EMBODY_API_URL });
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(statSync(join(session.home, ".config", "embody")).mode & 0o777, 0o700);

      for (const key of Object.keys(session.env)) if (key !== "HOME") delete session.env[key];
      const status = await session.run("auth", "status");
      assert.equal(status.exit, 0, status.stderr);
      assert.equal(row(status.stdout, "signed in as")[1], "alice");
      assert.equal(row(status.stdout, "credentials from")[1], path);
      assert.equal(row(status.stdout, "api")[1], session.fake.url);
    });
  }
});

test("auth login saves nothing it could not check", async (t) => {
  const cases = [
    { name: "a wrong key", stdin: "fake-access-key-wrong", args: ["--username", "alice", "--access-key-stdin"], exit: 3,
      want: `error: UNAUTHORIZED: check the credentials: unknown API key\n${signInNext}` },
    { name: "a user the API does not know", stdin: ALICE_KEY, args: ["--username", "mallory", "--access-key-stdin"], exit: 3,
      want: `error: UNAUTHORIZED: check the credentials: unknown API key\n${signInNext}` },
    { name: "no key", args: ["--username", "alice"], exit: 2, want: needs },
    { name: "an empty key", stdin: "\n", args: ["--username", "alice", "--access-key-stdin"], exit: 2, want: needs },
    { name: "no username", stdin: ALICE_KEY, args: ["--access-key-stdin"], exit: 2, want: needs },
    { name: "an API that is down", down: true, stdin: ALICE_KEY, args: ["--username", "alice", "--access-key-stdin"], exit: 1,
      want: "error: UNAVAILABLE: check the credentials: the service is unavailable\nnext: retry in a few seconds\n" },
  ];
  for (const { name, down, stdin = "", args, exit, want } of cases) {
    await t.test(name, async (t) => {
      const session = await start(undefined, t);
      if (down) session.fake.inject({ path: "/v1/templates", status: 503, body: { error: "the service is unavailable" } });
      session.signOut();
      const got = await session.runWith(stdin, "auth", "login", ...args);
      assert.equal(got.exit, exit);
      assert.equal(got.stdout, "");
      assert.equal(got.stderr, want);
      assert.equal(existsSync(join(session.home, ".config")), false);
    });
  }
});

test("auth login answers in JSON", async (t) => {
  const session = await start(undefined, t);
  const got = await session.run("auth", "login", "--json");
  assert.equal(got.exit, 0, got.stderr);
  assert.deepEqual(JSON.parse(got.stdout), { username: "alice", api_url: session.env.EMBODY_API_URL, saved_to: savedPath(session) });
  lacks(got.stdout, ALICE_KEY);
});

test("auth status says who is signed in and from where", async (t) => {
  const cases = [
    { name: "the environment's username and key", vars: { LT_USERNAME: "alice", LT_ACCESS_KEY: ALICE_KEY }, user: "alice", source: "environment" },
    { name: "the environment over the saved sign-in", saved: { username: "bob", access_key: "fake-access-key-bob" }, vars: { LT_USERNAME: "alice", LT_ACCESS_KEY: ALICE_KEY },
      user: "alice", source: "environment" },
    { name: "a token", vars: { EMBODY_TOKEN: ALICE_TOKEN }, user: "the token in EMBODY_TOKEN", source: "environment" },
    { name: "nobody", exit: 3, error: "error: NO_CREDENTIALS: not signed in\nnext: run `embody runners auth login`, or set LT_USERNAME and LT_ACCESS_KEY\n" },
    { name: "a saved key that no longer works", saved: { username: "alice", access_key: "fake-access-key-old" }, savedForApi: true, exit: 3,
      error: `error: UNAUTHORIZED: check the credentials: unknown API key\n${signInNext}` },
    { name: "a token that does not work", vars: { EMBODY_TOKEN: "fake-token-nobody-has" }, exit: 3, error: `error: UNAUTHORIZED: check the credentials: unknown API key\n${signInNext}` },
  ];
  for (const { name, saved, savedForApi, vars = {}, exit = 0, user, source, error = "" } of cases) {
    await t.test(name, async (t) => {
      const session = await start(undefined, t);
      session.signOut();
      Object.assign(session.env, vars);
      if (saved) save(savedPath(session), savedForApi ? { ...saved, api_url: session.fake.url } : saved);
      const got = await session.run("auth", "status");
      assert.equal(got.exit, exit);
      assert.equal(got.stderr, error);
      lacks(got.stdout + got.stderr, ALICE_KEY, ALICE_TOKEN, "fake-access-key-old", "fake-token-nobody-has");
      if (exit) return;
      assert.equal(row(got.stdout, "signed in as")[1], user);
      assert.equal(row(got.stdout, "credentials from")[1], source);
      const view = JSON.parse((await session.run("auth", "status", "--json")).stdout);
      assert.deepEqual(view, { ...(vars.LT_USERNAME ? { username: vars.LT_USERNAME } : {}), api_url: session.env.EMBODY_API_URL, source });
    });
  }
});

test("auth logout removes the saved sign-in", async (t) => {
  const session = await start(undefined, t);
  const path = savedPath(session);
  assert.equal((await session.run("auth", "login")).exit, 0);
  assert.equal((await session.run("auth", "logout")).stdout, `removed the saved sign-in ${path}\n`);
  assert.equal(existsSync(path), false);
  assert.equal((await session.run("auth", "logout")).stdout, "no saved sign-in\n");
  assert.deepEqual(JSON.parse((await session.run("auth", "logout", "--json")).stdout), { removed: false });
  session.signOut();
  assert.equal((await session.run("auth", "status")).exit, 3);
});

test("the sign-in lives under XDG_CONFIG_HOME when it is set, with its API URL, and a broken file says so", async (t) => {
  const session = await start(undefined, t);
  const xdg = join(session.home, "xdg");
  session.env.XDG_CONFIG_HOME = xdg;
  assert.equal((await session.run("auth", "login")).exit, 0);
  const path = join(xdg, "embody", "config.json");
  assert.equal(JSON.parse(readFileSync(path, "utf8")).api_url, session.fake.url);
  assert.deepEqual(readdirSync(join(xdg, "embody")), ["config.json"]);
  session.signOut();
  delete session.env.EMBODY_API_URL;
  const got = await session.run("usage");
  assert.equal(got.exit, 0, got.stderr);

  mkdirSync(join(session.home, "broken", "embody"), { recursive: true });
  writeFileSync(join(session.home, "broken", "embody", "config.json"), "{not json");
  session.env.XDG_CONFIG_HOME = join(session.home, "broken");
  const broken = await session.run("usage");
  assert.equal(broken.exit, 1);
  assert.match(broken.stderr, /^error: FAILED: read the saved sign-in .*config\.json: /);
});

test("a token or key with a line break inside is refused without showing it; one with spaces around it is trimmed", async (t) => {
  const session = await start(undefined, t);
  session.signOut();
  // Linux base64 wraps at 76 characters.
  const [head, tail] = [ALICE_TOKEN.slice(0, 20), ALICE_TOKEN.slice(20)];
  const cases = [
    { vars: { EMBODY_TOKEN: `${head}\n${tail}` }, want: "error: NO_CREDENTIALS: EMBODY_TOKEN has a line break inside\n" +
      "next: set it on one line: on Linux, `base64 -w0` does not wrap it at 76 characters\n" },
    { vars: { EMBODY_TOKEN: `${head}\r\n${tail}` }, want: "error: NO_CREDENTIALS: EMBODY_TOKEN has a line break inside\n" },
    { vars: { LT_USERNAME: "alice", LT_ACCESS_KEY: `fake-access-\nkey-alice` }, login: true,
      want: "error: NO_CREDENTIALS: LT_ACCESS_KEY has a line break inside\nnext: set it on one line\n" },
    { vars: { LT_USERNAME: "ali\nce", LT_ACCESS_KEY: ALICE_KEY }, login: true, want: "error: NO_CREDENTIALS: LT_USERNAME has a line break inside\n" },
  ];
  for (const { vars, login, want } of cases) {
    for (const key of ["EMBODY_TOKEN", "LT_USERNAME", "LT_ACCESS_KEY"]) delete session.env[key];
    Object.assign(session.env, vars);
    for (const args of [["usage"], ["usage", "--json"], ...(login ? [["auth", "login"]] : [])]) {
      const got = await session.run(...args);
      assert.equal(got.exit, 3, args.join(" "));
      lacks(got.stdout + got.stderr, head, tail, "fake-access-", "key-alice");
    }
    assert.ok((await session.run("usage")).stderr.startsWith(want));
    assert.equal(JSON.parse((await session.run("usage", "--json")).stdout).error.code, "NO_CREDENTIALS");
  }
  const stdin = await session.runWith("fake-access-\nkey-alice\n", "auth", "login", "--username", "alice", "--access-key-stdin");
  assert.equal(stdin.stderr, "error: NO_CREDENTIALS: the access key has a line break inside\nnext: set it on one line\n");
  assert.deepEqual(session.fake.requests, []);
  assert.equal(existsSync(join(session.home, ".config")), false);

  for (const vars of [{ EMBODY_TOKEN: ` ${ALICE_TOKEN}\n` }, { LT_USERNAME: " alice\n", LT_ACCESS_KEY: `${ALICE_KEY}\r\n` }]) {
    for (const key of ["EMBODY_TOKEN", "LT_USERNAME", "LT_ACCESS_KEY"]) delete session.env[key];
    Object.assign(session.env, vars);
    const got = await session.run("usage");
    assert.equal(got.exit, 0, got.stderr);
  }
  assert.equal((await session.run("auth", "login")).exit, 0);
  assert.deepEqual(JSON.parse(readFileSync(savedPath(session), "utf8")), { username: "alice", access_key: ALICE_KEY, api_url: session.fake.url });
});

test("no error shows the Authorization header's value, nor what fetch said about it", async (t) => {
  const session = await start(undefined, t);
  session.io.fetch = async (_url, init) => {
    const authorization = new Headers(init.headers).get("authorization");
    throw new TypeError(`Headers.append: "${authorization}" is an invalid header value`, { cause: Object.assign(new Error(`bad ${authorization}`), { code: "EBAD" }) });
  };
  for (const vars of [{}, { EMBODY_TOKEN: ALICE_TOKEN }]) {
    Object.assign(session.env, vars);
    for (const args of [["usage"], ["usage", "--json"], ["auth", "login"]]) {
      const got = await session.run(...args);
      assert.equal(got.exit, 1, args.join(" "));
      lacks(got.stdout + got.stderr, ALICE_TOKEN, ALICE_KEY, "Basic ", "Bearer ");
      has(got.stdout + got.stderr, "is an invalid header value");
    }
  }
});

test("a saved key goes only to the API it was saved for, and a key from the environment never to the saved API", async (t) => {
  const session = await start(undefined, t);
  const testApi = session.fake.url;
  const path = savedPath(session);
  delete session.env.EMBODY_API_URL;
  assert.equal((await session.run("auth", "login", "--api-url", testApi)).exit, 0);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).api_url, testApi);
  const sent = [];
  const record = async (url, init) => {
    sent.push({ url: String(url), authorization: new Headers(init.headers).get("authorization") });
    throw new TypeError("fetch failed");
  };
  const bob = `Basic ${Buffer.from("bob:fake-access-key-bob").toString("base64")}`;

  // The environment's key goes to EMBODY_API_URL, --api-url or the default: never to the saved sign-in's API.
  Object.assign(session.env, { LT_USERNAME: "bob", LT_ACCESS_KEY: "fake-access-key-bob" });
  session.io.fetch = record;
  for (const args of [["usage"], ["auth", "status"], ["auth", "login"]]) {
    sent.length = 0;
    assert.equal((await session.run(...args)).exit, 1, args.join(" "));
    assert.deepEqual(sent.map((request) => [new URL(request.url).origin, request.authorization]), [["https://embody-api.lambdatest.com", bob]], args.join(" "));
  }
  delete session.io.fetch;
  const before = session.fake.requests.length;
  session.env.EMBODY_API_URL = testApi;
  await session.run("usage");
  assert.ok(session.fake.requests.length > before);
  assert.ok(session.fake.requests.slice(before).every((request) => request.authorization === bob));
  delete session.env.EMBODY_API_URL;

  // The saved key goes to its own API only: another URL is not signed in.
  session.signOut();
  const otherApi = "https://other-api.example";
  for (const [args, vars] of [[["usage", "--api-url", otherApi], {}], [["usage"], { EMBODY_API_URL: otherApi }], [["usage", "--api-url", "https://embody-api.lambdatest.com"], {}]]) {
    Object.assign(session.env, vars);
    session.io.fetch = record;
    sent.length = 0;
    const got = await session.run(...args);
    delete session.io.fetch;
    delete session.env.EMBODY_API_URL;
    assert.equal(got.exit, 3, args.join(" "));
    assert.deepEqual(sent, []);
    const url = args[2] ?? otherApi;
    assert.equal(got.stderr, `error: NO_CREDENTIALS: not signed in at ${url}: the saved sign-in is for ${testApi}\n` +
      `next: run \`embody runners auth login --api-url ${url}\`, or set LT_USERNAME and LT_ACCESS_KEY\n`);
  }
  for (const args of [["usage"], ["usage", "--api-url", `${testApi}/`]]) {
    const got = await session.run(...args);
    assert.equal(got.exit, 0, got.stderr);
  }
  const status = await session.run("auth", "status", "--json");
  assert.deepEqual(JSON.parse(status.stdout), { username: "alice", api_url: testApi, source: "file" });
});

test("without HOME the sign-in lives in the user's home directory, as on Windows", () => {
  assert.equal(configPath({}), join(homedir(), ".config", "embody", "config.json"));
  assert.equal(configPath({ USERPROFILE: "C:\\Users\\alice" }), join(homedir(), ".config", "embody", "config.json"));
  assert.equal(configPath({ HOME: "/home/alice" }), join("/home/alice", ".config", "embody", "config.json"));
  assert.equal(configPath({ XDG_CONFIG_HOME: "/xdg", HOME: "/home/alice" }), join("/xdg", "embody", "config.json"));
});
