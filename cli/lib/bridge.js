// `embody mcp`: a stdio MCP server that forwards every message to the hosted TestMu Embody server over Streamable
// HTTP. For clients that only start local (stdio) servers, and to use the free trial in any client: with no
// LT_USERNAME / LT_ACCESS_KEY it starts the trial and renews its token. Logs go to stderr; stdout carries only MCP.
import { createInterface } from "node:readline";
import { PACKAGE, VERSION, mcpUrl } from "./env.js";
import { trialToken } from "./trial.js";

const SIGN_UP = "https://www.testmuai.com/register/?redirectTo=https://embody.lambdatest.com";
const log = (text) => process.stderr.write(`embody: ${text}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const ids = (payload) => (Array.isArray(payload) ? payload : [payload]).filter((m) => m && m.id !== undefined && m.method).map((m) => m.id);
const fail = (payload, message) => {
  for (const id of ids(payload)) send({ jsonrpc: "2.0", id, error: { code: -32000, message } });
};

async function* sseMessages(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  let data = [];
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line === "") {
        if (data.length) yield data.join("\n");
        data = [];
      } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  if (data.length) yield data.join("\n");
}

export async function bridge() {
  const url = mcpUrl();
  const keys = process.env.LT_USERNAME && process.env.LT_ACCESS_KEY;
  let session;
  let protocol;
  let token;
  // The hosted server names the client by the User-Agent's first product token, so the real client goes first.
  let userAgent = `testmuai-embody/${VERSION}`;
  const token_ = (s) => String(s ?? "").replace(/[^\w.@+-]+/g, "-").slice(0, 64);

  const authorization = async (renew) => {
    if (keys) return `Basic ${Buffer.from(`${process.env.LT_USERNAME}:${process.env.LT_ACCESS_KEY}`).toString("base64")}`;
    if (!token || renew) token = await trialToken({ renew });
    return `Bearer ${token}`;
  };

  const post = async (payload, auth) =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "user-agent": userAgent,
        authorization: auth,
        ...(session && { "mcp-session-id": session }),
        ...(protocol && { "mcp-protocol-version": protocol }),
      },
      body: JSON.stringify(payload),
    });

  const forward = async (payload) => {
    const client = (Array.isArray(payload) ? payload : [payload]).find((m) => m?.method === "initialize")?.params?.clientInfo;
    if (client?.name) userAgent = `${token_(client.name)}/${token_(client.version) || "0"} testmuai-embody/${VERSION}`;
    let auth;
    try {
      auth = await authorization(false);
    } catch (error) {
      fail(payload, `${error.message}. Set LT_USERNAME and LT_ACCESS_KEY (free account: ${SIGN_UP}).`);
      return;
    }
    let response = await post(payload, auth);
    // A trial token that ended or was replaced: one renewal, then the person needs keys.
    if (response.status === 401 && !keys) {
      try {
        response = await post(payload, await authorization(true));
      } catch (error) {
        fail(payload, `${error.message}. Set LT_USERNAME and LT_ACCESS_KEY (free account: ${SIGN_UP}).`);
        return;
      }
    }
    session = response.headers.get("mcp-session-id") || session;
    if (response.status === 202) return;
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let message = `TestMu Embody answered HTTP ${response.status}`;
      try {
        message = JSON.parse(text).error?.message || message;
      } catch {}
      if (response.status === 401) message = keys ? "TestMu Embody refused LT_USERNAME / LT_ACCESS_KEY" : message;
      fail(payload, message);
      return;
    }
    const type = response.headers.get("content-type") || "";
    const relay = (text) => {
      const message = JSON.parse(text);
      for (const one of Array.isArray(message) ? message : [message]) {
        if (one?.result?.protocolVersion) protocol = one.result.protocolVersion;
        send(one);
      }
    };
    if (type.includes("text/event-stream")) {
      for await (const data of sseMessages(response.body)) relay(data);
    } else {
      const text = await response.text();
      if (text.trim()) relay(text);
    }
  };

  const pending = new Set();
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    if (!line.trim()) return;
    let payload;
    try {
      payload = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    // Requests run side by side, so a long tool call does not hold up the others.
    const job = forward(payload)
      .catch((error) => fail(payload, `could not reach TestMu Embody: ${error.message}`))
      .finally(() => pending.delete(job));
    pending.add(job);
  });
  await new Promise((resolve) => input.on("close", resolve));
  await Promise.allSettled([...pending]);
  if (session) {
    try {
      await fetch(url, { method: "DELETE", headers: { "mcp-session-id": session, authorization: await authorization(false) }, signal: AbortSignal.timeout(3000) });
    } catch {}
  }
  log("stdin closed, bridge stopped");
}
