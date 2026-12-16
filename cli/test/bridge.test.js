import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/embody.js", import.meta.url));

const listen = (handler) =>
  new Promise((resolve) => {
    const server = createServer(handler).listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
const body = (request) =>
  new Promise((resolve) => {
    let text = "";
    request.on("data", (c) => (text += c));
    request.on("end", () => resolve(text ? JSON.parse(text) : undefined));
  });

// A fake hosted MCP server: initialize gets a session id, tools/call answers as SSE, notifications get 202.
async function fakeMcp({ accept }) {
  const seen = [];
  const { server, url } = await listen(async (request, response) => {
    const message = request.method === "POST" ? await body(request) : undefined;
    seen.push({ method: request.method, ua: request.headers["user-agent"], auth: request.headers.authorization, session: request.headers["mcp-session-id"], protocol: request.headers["mcp-protocol-version"], message });
    if (!accept(request.headers.authorization)) {
      response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Authentication required" } }));
      return;
    }
    if (request.method === "DELETE") return response.writeHead(200).end();
    if (message.id === undefined) return response.writeHead(202).end();
    if (message.method === "initialize") {
      response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s-1" });
      return response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "embody" } } }));
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\n`);
    response.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { echo: message.method } })}\n\n`);
  });
  return { server, url: `${url}/mcp`, seen };
}

// A fake trial service with a low proof-of-work difficulty; `refuse` makes it answer 429.
async function fakeAuth({ refuse = false } = {}) {
  let started = 0;
  const { server, url } = await listen(async (request, response) => {
    const message = await body(request);
    const json = (status, value) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (request.url === "/api/agentic/trial/challenge") return json(200, { challenge: "c1", algorithm: "sha256", difficulty: 8 });
    if (refuse) return json(429, { message: "this device already started a trial" });
    const digest = createHash("sha256").update(`${message.challenge}:${message.nonce}`).digest();
    if (digest[0] !== 0 || !message.device_id) return json(403, { message: "bad proof" });
    started++;
    json(200, { access_token: `trial-${started}`, expires_at: new Date(Date.now() + 3600e3).toISOString(), claim_url: "https://claim.example/?code=x", claim_expires_at: new Date(Date.now() + 3600e3).toISOString() });
  });
  return { server, url, started: () => started };
}

function bridge(env, lines) {
  return new Promise((resolve) => {
    const state = mkdtempSync(join(tmpdir(), "embody-state-"));
    const child = spawn(process.execPath, [cli, "mcp"], {
      env: { ...process.env, LT_USERNAME: "", LT_ACCESS_KEY: "", EMBODY_STATE_DIR: state, EMBODY_DEVICE_ID: "device-1", ...env },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => resolve({ code, err, state, messages: out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) }));
    (async () => {
      for (const line of lines) {
        child.stdin.write(`${JSON.stringify(line)}\n`);
        await new Promise((r) => setTimeout(r, 150));
      }
      child.stdin.end();
    })();
  });
}

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
const call = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lease_get", arguments: {} } };

test("forwards with Basic auth from LT_USERNAME / LT_ACCESS_KEY, keeps the session, relays SSE", async () => {
  const basic = `Basic ${Buffer.from("user:key").toString("base64")}`;
  const mcp = await fakeMcp({ accept: (auth) => auth === basic });
  const result = await bridge({ EMBODY_MCP_URL: mcp.url, LT_USERNAME: "user", LT_ACCESS_KEY: "key", EMBODY_AUTH_URL: "http://127.0.0.1:9" }, [init, initialized, call]);
  mcp.server.close();

  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.messages.map((m) => m.id ?? m.method), [1, "notifications/progress", 2]);
  assert.deepEqual(result.messages[2].result, { echo: "tools/call" });
  const posts = mcp.seen.filter((s) => s.method === "POST");
  assert.ok(posts.every((s) => s.auth === basic));
  assert.equal(posts[0].session, undefined);
  assert.equal(posts[2].session, "s-1");
  assert.equal(posts[2].protocol, "2025-06-18");
  assert.ok(mcp.seen.some((s) => s.method === "DELETE" && s.session === "s-1"));
  assert.ok(!result.err.includes("key"), "the access key is never logged");
  assert.match(posts[0].ua, /^t\/1 testmuai-embody\/\d+\.\d+\.\d+$/, "the real client comes first in the User-Agent");
  assert.ok(posts.every((s) => s.ua === posts[0].ua));
});

test("with no keys it starts the free trial, keeps the token private, and reuses it", async () => {
  const auth = await fakeAuth();
  const mcp = await fakeMcp({ accept: (a) => a === "Bearer trial-1" });
  const result = await bridge({ EMBODY_MCP_URL: mcp.url, EMBODY_AUTH_URL: auth.url }, [init, call]);

  assert.equal(result.code, 0, result.err);
  assert.equal(result.messages.at(-1).result.echo, "tools/call");
  assert.equal(auth.started(), 1);
  assert.match(result.err, /free trial started, ends .* Keep your work: https:\/\/claim\.example/);
  assert.ok(!result.err.includes("trial-1"), "the token is never logged");
  const token = join(result.state, "trial-token");
  assert.equal(readFileSync(token, "utf8"), "trial-1");
  assert.equal(statSync(token).mode & 0o777, 0o600);

  const again = await bridge({ EMBODY_MCP_URL: mcp.url, EMBODY_AUTH_URL: auth.url, EMBODY_STATE_DIR: result.state }, [init]);
  assert.equal(again.messages[0].id, 1);
  assert.equal(auth.started(), 1, "a live trial is reused, not restarted");
  mcp.server.close();
  auth.server.close();
});

test("a trial token the server refuses is renewed once", async () => {
  const auth = await fakeAuth();
  const mcp = await fakeMcp({ accept: (a) => a === "Bearer trial-2" });
  const result = await bridge({ EMBODY_MCP_URL: mcp.url, EMBODY_AUTH_URL: auth.url }, [init]);
  mcp.server.close();
  auth.server.close();
  assert.equal(result.messages[0].id, 1);
  assert.ok(result.messages[0].result, JSON.stringify(result.messages[0]));
  assert.equal(auth.started(), 2);
});

test("when no trial can be had, requests get an error that says how to sign in", async () => {
  const auth = await fakeAuth({ refuse: true });
  const mcp = await fakeMcp({ accept: () => true });
  const result = await bridge({ EMBODY_MCP_URL: mcp.url, EMBODY_AUTH_URL: auth.url }, [init, initialized]);
  mcp.server.close();
  auth.server.close();
  assert.equal(result.messages.length, 1, "notifications get no answer");
  assert.equal(result.messages[0].id, 1);
  assert.match(result.messages[0].error.message, /no free trial: 429 this device already started a trial\. Set LT_USERNAME and LT_ACCESS_KEY \(free account: https:\/\/www\.testmuai\.com\/register/);
  assert.equal(mcp.seen.length, 0);
});

test("wrong keys give an error, not a retry loop", async () => {
  const mcp = await fakeMcp({ accept: () => false });
  const result = await bridge({ EMBODY_MCP_URL: mcp.url, LT_USERNAME: "user", LT_ACCESS_KEY: "bad" }, [init]);
  mcp.server.close();
  assert.equal(result.messages[0].error.message, "TestMu Embody refused LT_USERNAME / LT_ACCESS_KEY");
  assert.equal(mcp.seen.filter((s) => s.method === "POST").length, 1);
});
