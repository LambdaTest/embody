// The TestMu Embody API through @testmuai/embody-sdk, with the caller's own credentials and the CLI's own next steps.
import { AgentInfraError, Client } from "@testmuai/embody-sdk";

export const REQUEST_TIMEOUT_MS = 30_000;
// A job may run for five days, and a page of its metrics is an hour.
const MAX_METRICS_PAGES = 150;
export const NOT_SET_UP = "RUNNERS_NOT_SET_UP";

export const hints = {
  signIn: "check the username and access key, then run `embody runners auth login`",
  session: "`embody runners list` shows your sessions. A session can be read only by the user its GitHub App installation is connected to",
  job: "`embody runners jobs list` shows the jobs you can see",
  orgScope: "leave --org out to list your own sessions",
  noJobs: "the TestMu Embody API at this URL does not serve GitHub jobs; `embody runners list` works without them",
  network: "check the network and the API URL, then retry",
  redirect: "the API URL redirects, and the CLI does not follow a redirect with your credentials: set the URL it leads to",
  notSetUp:
    "install the TestMu AI Cloud GitHub App on your GitHub organization if you haven't yet, then run a job with runs-on: embody-…; its jobs are listed here once they run (an installation is seen at its first job)",
  noJobYet: "no job has run on TestMu Embody yet: run a workflow job with runs-on: embody-2vcpu-ubuntu-2604, then `embody runners jobs list` shows it",
};

export class RunnerError extends Error {
  constructor(code, message, { nextStep = "", status = 0 } = {}) {
    super(message);
    this.code = code;
    this.nextStep = nextStep;
    this.status = status;
  }
}

// A client that follows no redirect, so the credentials reach only the API URL. The SDK reads no environment here:
// the CLI has resolved the credentials already.
export function connect(settings, { version, fetch = globalThis.fetch }) {
  const userAgent = `embody-runners/${version}`;
  const basic = settings.token ? "" : btoa(`${settings.username}:${settings.accessKey}`);
  const secrets = settings.token ? [`Bearer ${settings.token}`, settings.token] : [`Basic ${basic}`, basic, settings.accessKey];
  // fetch's error for a header it refuses quotes the header.
  const noRedirect = async (url, init = {}) => {
    try {
      const headers = new Headers(init.headers);
      headers.set("user-agent", userAgent);
      return await fetch(url, { ...init, headers, redirect: init.redirect ?? "manual" });
    } catch (error) {
      throw redact(error, secrets);
    }
  };
  const credentials = settings.token ? { token: settings.token } : { username: settings.username, accessKey: settings.accessKey };
  return new Client({ ...credentials, baseUrl: settings.apiUrl, env: {}, fetch: noRedirect, retry: { maxRetries: 0 }, timeoutMs: REQUEST_TIMEOUT_MS });
}

// Defined, not assigned: a DOMException's message has no setter.
function redact(error, secrets) {
  for (let at = error; at instanceof Error; at = at.cause) {
    const message = secrets.reduce((text, secret) => (secret ? text.replaceAll(secret, "[redacted]") : text), String(at.message));
    if (message !== at.message) Object.defineProperty(at, "message", { value: message, configurable: true, writable: true });
  }
  return error;
}

const sdkHint = /client\.|new Client\(/;

// The next step the API itself sent, or "": the SDK words its own when the API sends none.
function sentNextStep(error) {
  let root = error;
  while (root.cause instanceof AgentInfraError) root = root.cause;
  if (!root.nextStep || sdkHint.test(root.nextStep) || root.nextStep === new AgentInfraError(root.code, "").nextStep) return "";
  return root.nextStep;
}

// What the network said under fetch's "fetch failed", without a URL's username and password.
function networkReason(error) {
  let reason = error.cause;
  for (let depth = 0; reason?.cause instanceof Error && depth < 5; depth++) reason = reason.cause;
  if (!(reason instanceof Error)) return "";
  const text = [reason.code, reason.message].filter(Boolean).join(": ").replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1");
  return text && !error.message.endsWith(text) ? ` (${text})` : "";
}

// The API's error with the CLI's next step: the SDK words its own for code that calls it. A 404 without the API's own
// code or next step gets missing for a path the API does not serve and found for anything else.
export function explain(error, { missing = "", found = "", fallback = "" } = {}) {
  if (error instanceof RunnerError || !(error instanceof AgentInfraError)) return error;
  const serverCode = error.details?.serverCode ?? "";
  let nextStep = sdkHint.test(error.nextStep) ? fallback : error.nextStep;
  if (error.status === 404 && (missing || found) && !serverCode && !sentNextStep(error)) {
    nextStep = /page not found$|HTTP 404$/.test(error.message) ? missing || found : found || missing;
  }
  if (error.status === 401) nextStep = hints.signIn;
  else if (error.status >= 300 && error.status < 400) nextStep = hints.redirect;
  else if (error.code === "NETWORK" || (error.code === "TIMEOUT" && error.status === 0)) nextStep = hints.network;
  if (serverCode === "ORG_SCOPE_DISABLED") nextStep = hints.orgScope;
  const message = error.code === "NETWORK" ? error.message + networkReason(error) : error.message;
  return new RunnerError(error.code, message, { nextStep, status: error.status });
}

export async function call(promise, how) {
  try {
    return await promise;
  } catch (error) {
    throw explain(error, how);
  }
}

// The API answers 401 for credentials it does not know.
export async function checkKey(client) {
  await call(client.transport.request({ method: "GET", url: `${client.transport.options.baseUrl}/v1/templates`, context: "check the credentials", idempotent: true }));
}

// Every sample of a job's machine by its session's ID, and whether the session has ended.
export async function jobMetrics(client, leaseId) {
  const samples = [];
  let from;
  for (let page = 0; page < MAX_METRICS_PAGES; page++) {
    const metrics = await call(client.leases.metrics(leaseId, from ? { from } : {}), { found: hints.job, fallback: hints.job });
    samples.push(...(metrics.samples ?? []));
    if (!metrics.next) return { samples, complete: Boolean(metrics.complete) };
    from = metrics.next;
  }
  throw new RunnerError("INTERNAL", `read metrics: more than ${MAX_METRICS_PAGES} pages`);
}
