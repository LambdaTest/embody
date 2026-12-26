import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { save } from "../lib/config.js";
import { ALICE_KEY, ALICE_TOKEN, lacks, row, start } from "./helpers.js";

const savedPath = (session) => join(session.home, ".config", "embody", "config.json");
const signInNext = "next: check the username and access key, then run `embody-runners auth login`\n";
const needs =
  "error: USAGE: auth login needs --username (or LT_USERNAME), and the access key on standard input with --access-key-stdin (or in LT_ACCESS_KEY)\n" +
  "next: embody-runners auth login --help\n";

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
    { name: "nobody", exit: 3, error: "error: NO_CREDENTIALS: not signed in\nnext: run `embody-runners auth login`, or set LT_USERNAME and LT_ACCESS_KEY\n" },
    { name: "a saved key that no longer works", saved: { username: "alice", access_key: "fake-access-key-old" }, exit: 3,
      error: `error: UNAUTHORIZED: check the credentials: unknown API key\n${signInNext}` },
    { name: "a token that does not work", vars: { EMBODY_TOKEN: "fake-token-nobody-has" }, exit: 3, error: `error: UNAUTHORIZED: check the credentials: unknown API key\n${signInNext}` },
  ];
  for (const { name, saved, vars = {}, exit = 0, user, source, error = "" } of cases) {
    await t.test(name, async (t) => {
      const session = await start(undefined, t);
      session.signOut();
      Object.assign(session.env, vars);
      if (saved) save(savedPath(session), saved);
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
