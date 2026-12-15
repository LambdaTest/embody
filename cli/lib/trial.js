// The no-account free trial (docs/free-trial.md): a proof-of-work challenge, then a 60-minute token. The token is
// kept in a 0600 file next to the trial's state and never printed.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import { PACKAGE, VERSION, authUrl, stateDir } from "./env.js";

const statePath = () => join(stateDir(), "trial.json");
const tokenPath = () => join(stateDir(), "trial-token");
const lockPath = () => join(stateDir(), "trial.lock");
// A token this close to its end counts as ended, so a session does not start with seconds left.
const endMarginMs = 2 * 60 * 1000;

const ensureDir = () => mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
const writePrivate = (path, text) => {
  ensureDir();
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
};

export function readState() {
  try {
    return JSON.parse(readFileSync(statePath(), "utf8"));
  } catch {
    return undefined;
  }
}
const writeState = (state) => writePrivate(statePath(), JSON.stringify(state, null, 2));
const loadToken = () => {
  try {
    return readFileSync(tokenPath(), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
};

export function deviceId() {
  if (process.env.EMBODY_DEVICE_ID) return process.env.EMBODY_DEVICE_ID;
  try {
    if (platform() === "darwin") return /"IOPlatformUUID" = "([^"]+)"/.exec(execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]).toString())?.[1];
    if (platform() === "win32") return execFileSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_ComputerSystemProduct).UUID"]).toString().trim();
    for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) if (existsSync(path)) return readFileSync(path, "utf8").trim();
  } catch {}
  return undefined;
}

function leadingZeroBits(buffer) {
  let bits = 0;
  for (const byte of buffer) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

export function solve(challenge, difficulty) {
  let nonce = 0;
  while (leadingZeroBits(createHash("sha256").update(`${challenge}:${nonce}`).digest()) < difficulty) nonce++;
  return String(nonce);
}

async function post(path, body) {
  const answer = await fetch(`${authUrl()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": `testmuai-embody/${VERSION}` },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(15_000),
  });
  const json = await answer.json().catch(() => ({}));
  if (!answer.ok) throw Object.assign(new Error(json.message || `HTTP ${answer.status}`), { status: answer.status });
  return json;
}

const live = (state) => Boolean(state?.expires_at && Date.parse(state.expires_at) - endMarginMs > Date.now());
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One start at a time: two clients starting together must not each use up a trial for this device.
async function withLock(fn) {
  ensureDir();
  for (const deadline = Date.now() + 20_000; ; ) {
    try {
      mkdirSync(lockPath());
      break;
    } catch {
      try {
        if (Date.now() - statSync(lockPath()).mtimeMs > 30_000) rmSync(lockPath(), { recursive: true, force: true });
      } catch {}
      if (Date.now() > deadline) throw new Error("another embody process is starting the trial; try again");
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lockPath(), { recursive: true, force: true });
  }
}

// The live trial's token, or a new trial's. Throws with a message for the person when none can be had.
export async function trialToken({ renew = false } = {}) {
  if (process.env.EMBODY_TRIAL === "0") throw new Error("the free trial is turned off (EMBODY_TRIAL=0)");
  return withLock(async () => {
    const state = readState();
    if (state?.status === "claimed") throw new Error("this trial was claimed into an account; set LT_USERNAME and LT_ACCESS_KEY");
    if (!renew && live(state) && loadToken()) return loadToken();
    if (state?.refused_until && Date.parse(state.refused_until) > Date.now()) throw new Error(`no free trial: ${state.refused}`);
    const device = deviceId();
    if (!device) throw new Error("no free trial: this machine has no stable device id");
    try {
      const challenge = await post("/api/agentic/trial/challenge");
      const nonce = solve(challenge.challenge, challenge.difficulty);
      const trial = await post("/api/agentic/trial", { device_id: device, client_name: PACKAGE, challenge: challenge.challenge, nonce });
      writePrivate(tokenPath(), trial.access_token);
      writeState({ status: "active", started_at: new Date().toISOString(), expires_at: trial.expires_at, claim_url: trial.claim_url, claim_expires_at: trial.claim_expires_at });
      process.stderr.write(`embody: free trial started, ends ${trial.expires_at}. Keep your work: ${trial.claim_url}\n`);
      return trial.access_token;
    } catch (error) {
      // 429 (this device had its trial, or today's ran out) and 503 (trials off) do not change within minutes.
      const refused = `${error.status ?? ""} ${error.message}`.trim();
      const until = new Date(Date.now() + (error.status === 429 ? 6 * 3600e3 : error.status === 503 ? 10 * 60e3 : 0)).toISOString();
      writeState({ ...state, refused, refused_until: until });
      throw new Error(`no free trial: ${refused}`);
    }
  });
}
