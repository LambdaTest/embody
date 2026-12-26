// The Embody API through @testmuai/embody-sdk, with the caller's own credentials and the CLI's own next steps.
import { AgentInfraError, Client } from "@testmuai/embody-sdk";

export const REQUEST_TIMEOUT_MS = 30_000;
// A job may run for five days, and a page of its metrics is an hour.
const MAX_METRICS_PAGES = 150;
export const NOT_SET_UP = "RUNNERS_NOT_SET_UP";

export const hints = {
  signIn: "check the username and access key, then run `embody-runners auth login`",
  session: "`embody-runners list` shows your sessions. A session can be read only by the user its GitHub App installation is connected to",
  job: "`embody-runners jobs list` shows the jobs you can see",
  orgScope: "leave --org out to list your own sessions",
  noJobs: "the Embody API at this URL does not serve GitHub jobs; `embody-runners list` works without them",
  network: "check the network and the API URL, then retry",
  redirect: "the API URL redirects, and the CLI does not follow a redirect with your credentials: set the URL it leads to",
  notSetUp:
    "install the Embody GitHub App on your GitHub organization, then run `embody-runners setup`; jobs with runs-on: embody-… are listed here once they run",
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
  const noRedirect = (url, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("user-agent", userAgent);
    return fetch(url, { ...init, headers, redirect: init.redirect ?? "manual" });
  };
  const credentials = settings.token ? { token: settings.token } : { username: settings.username, accessKey: settings.accessKey };
  return new Client({ ...credentials, baseUrl: settings.apiUrl, env: {}, fetch: noRedirect, retry: { maxRetries: 0 }, timeoutMs: REQUEST_TIMEOUT_MS });
}

// The API's error with the CLI's next step: the SDK words its own for code that calls it. A 404 gets missing for a path
// the API does not serve and found for anything else.
export function explain(error, { missing = "", found = "", fallback = "" } = {}) {
  if (error instanceof RunnerError || !(error instanceof AgentInfraError)) return error;
  const serverCode = error.details?.serverCode ?? "";
  let nextStep = /client\.|new Client\(/.test(error.nextStep) ? fallback : error.nextStep;
  if (error.status === 404 && (missing || found) && serverCode !== "RUNNERS_NOT_AVAILABLE") {
    nextStep = /page not found$|HTTP 404$/.test(error.message) ? missing || found : found || missing;
  }
  if (error.status === 401) nextStep = hints.signIn;
  else if (error.status >= 300 && error.status < 400) nextStep = hints.redirect;
  else if (error.code === "NETWORK" || (error.code === "TIMEOUT" && error.status === 0)) nextStep = hints.network;
  if (serverCode === "ORG_SCOPE_DISABLED") nextStep = hints.orgScope;
  return new RunnerError(error.code, error.message, { nextStep, status: error.status });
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
