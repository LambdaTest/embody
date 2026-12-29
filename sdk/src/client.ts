import { classifyConflict } from './conflicts.ts';
import { AgentInfraError } from './errors.ts';
import { GitHubAPI } from './github.ts';
import { Lease, type DeviceLogs, type LeaseHost, type WaitOptions } from './lease.ts';
import { sleep, Transport, type RetryOptions } from './transport.ts';
import type {
  ActivityEntry,
  CreateLeaseRequest,
  LeaseActivity,
  LeaseAppInstalled,
  LeaseClient,
  LeaseList,
  LeaseListStatus,
  LeaseMetrics,
  LeaseView,
  Recording,
  RecordingStarted,
  ScreenTarget,
  TemplateCatalog,
  Usage,
} from './types.ts';

export interface ClientOptions {
  baseUrl?: string;
  username?: string;
  accessKey?: string;
  token?: string;
  fetch?: typeof fetch;
  retry?: RetryOptions;
  timeoutMs?: number;
  notReadyTimeoutMs?: number;
  env?: Record<string, string | undefined>;
}

export interface CreateLeaseOptions {
  template: string;
  osVersion?: string;
  ttlSeconds?: number;
  idleTimeoutSeconds?: number;
  labels?: Record<string, string>;
  device?: string;
  app?: string;
  enable?: string[];
  region?: string;
  client?: LeaseClient;
  name?: string;
  deviceLogs?: boolean;
  idempotencyKey?: string;
  wait?: boolean;
  waitTimeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (view: LeaseView) => void;
}

export interface ListLeasesOptions {
  before?: string;
  limit?: number;
  scope?: 'mine' | 'org';
  status?: LeaseListStatus | LeaseListStatus[];
  agent?: string | string[];
  q?: string;
  // Browser and GitHub runner sessions are left out without it.
  browser?: boolean;
}

export interface LeasePage {
  leases: Lease[];
  nextBefore?: string;
  total?: number;
}

export const version = '0.1.0';
// The Embody API in production; EMBODY_API_URL or baseUrl points elsewhere (for example stage).
export const defaultBaseUrl = 'https://embody-api.lambdatest.com';
const defaultWaitTimeoutMs = 15 * 60_000;
// A token goes into the Authorization header as it is; a username and an access key are base64 there.
const bearerCharacter = /[^\x21-\x7e]/;
const controlCharacter = /[\x00-\x1f\x7f]/;
const maxInFlightRetries = 5;

export class Client {
  readonly leases: LeasesAPI;
  readonly github: GitHubAPI;
  readonly transport: Transport;
  private readonly tracked = new Set<Lease>();
  private exitHookInstalled = false;

  constructor(options: ClientOptions = {}) {
    const env = options.env ?? (typeof process === 'undefined' ? {} : process.env);
    // AGENT_INFRA_API_URL and LT_AGENT_TOKEN are the names before Embody, still read.
    const baseUrl = (options.baseUrl ?? env.EMBODY_API_URL ?? env.AGENT_INFRA_API_URL ?? defaultBaseUrl).replace(/\/+$/, '');
    if (!baseUrl) throw new AgentInfraError('INVALID_ARGUMENT', 'no base URL', { nextStep: `pass baseUrl to new Client() or leave it out for ${defaultBaseUrl}` });
    const token = credential('token', options.token ?? (options.username ? undefined : (env.EMBODY_TOKEN ?? env.LT_AGENT_TOKEN)), bearerCharacter);
    const username = credential('username', options.username ?? (token ? undefined : env.LT_USERNAME), controlCharacter);
    const accessKey = credential('access key', options.accessKey ?? (token ? undefined : env.LT_ACCESS_KEY), controlCharacter);
    let authorization: string;
    if (token) authorization = `Bearer ${token}`;
    else if (username && accessKey) authorization = `Basic ${btoa(`${username}:${accessKey}`)}`;
    else throw new AgentInfraError('NO_CREDENTIALS', 'no LambdaTest credentials');
    this.transport = new Transport({
      baseUrl,
      authorization,
      fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
      retry: { maxRetries: 4, maxDelayMs: 10_000, baseDelayMs: 250, ...options.retry },
      timeoutMs: options.timeoutMs ?? 60_000,
      userAgent: `lambdatest-agent-sdk-ts/${version}`,
    });
    this.leases = new LeasesAPI(this, this.transport, options.notReadyTimeoutMs ?? 30_000);
    this.github = new GitHubAPI(this.transport, this.leases);
  }

  async templates(): Promise<TemplateCatalog> {
    const response = await this.transport.request({ method: 'GET', url: `${this.transport.options.baseUrl}/v1/templates`, context: 'list templates', idempotent: true });
    return response.json<TemplateCatalog>();
  }

  // The org's credits and its leases against its plan's limit; runner sessions are not counted.
  async usage(): Promise<Usage> {
    const response = await this.transport.request({ method: 'GET', url: `${this.transport.options.baseUrl}/v1/usage`, context: 'read usage', idempotent: true });
    return response.json<Usage>();
  }

  track(lease: Lease): void {
    this.tracked.add(lease);
  }

  forget(lease: Lease): void {
    this.tracked.delete(lease);
  }

  get activeLeases(): Lease[] {
    return [...this.tracked];
  }

  async releaseAll(): Promise<void> {
    await Promise.allSettled([...this.tracked].map((lease) => lease.release()));
  }

  // A convenience only: the lease's TTL and idle timeout are what really free an abandoned machine.
  releaseOnExit(): () => void {
    if (this.exitHookInstalled || typeof process === 'undefined') return () => {};
    this.exitHookInstalled = true;
    const onSignal = (signal: NodeJS.Signals) => {
      void this.releaseAll().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
    };
    const onBeforeExit = () => {
      if (this.tracked.size > 0) void this.releaseAll();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    process.once('beforeExit', onBeforeExit);
    return () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.off('beforeExit', onBeforeExit);
      this.exitHookInstalled = false;
    };
  }
}

function withKey(error: unknown, idempotencyKey: string, leaseId?: string): unknown {
  if (!(error instanceof AgentInfraError)) {
    return new AgentInfraError('INTERNAL', (error as Error)?.message ?? String(error), { cause: error, details: { idempotencyKey, ...(leaseId ? { leaseId } : {}) } });
  }
  error.details.idempotencyKey = idempotencyKey;
  if (leaseId) error.details.leaseId ??= leaseId;
  return error;
}

function transient(error: unknown): boolean {
  if (!(error instanceof AgentInfraError)) return false;
  return error.code === 'NETWORK' || error.code === 'TIMEOUT' || error.status === 429 || error.status >= 500;
}

export class LeasesAPI implements LeaseHost {
  readonly transport: Transport;
  readonly notReadyTimeoutMs: number;
  private readonly client: Client;

  constructor(client: Client, transport: Transport, notReadyTimeoutMs: number) {
    this.client = client;
    this.transport = transport;
    this.notReadyTimeoutMs = notReadyTimeoutMs;
  }

  private url(path: string): string {
    return this.transport.options.baseUrl + path;
  }

  // Blocks until ready by default, within waitTimeoutMs; past it the lease comes back still provisioning.
  async create(options: CreateLeaseOptions): Promise<Lease> {
    const body: CreateLeaseRequest = {
      template: options.template,
      os_version: options.osVersion,
      ttl_seconds: options.ttlSeconds,
      idle_timeout_seconds: options.idleTimeoutSeconds,
      labels: options.labels,
      device: options.device,
      app: options.app,
      enable: options.enable,
      region: options.region,
      client: options.client,
      name: options.name,
      device_logs: options.deviceLogs,
    };
    const idempotencyKey = options.idempotencyKey ?? crypto.randomUUID();
    let view: LeaseView | undefined;
    for (let attempt = 0; !view; attempt++) {
      try {
        const response = await this.transport.request({
          method: 'POST',
          url: this.url('/v1/leases'),
          context: `create ${options.template} lease`,
          json: body,
          headers: { 'Idempotency-Key': idempotencyKey },
          idempotent: true,
          signal: options.signal,
        });
        view = response.json<LeaseView>();
      } catch (error) {
        // The first request with this key is still inserting its lease; the same key returns it once stored.
        const inFlight = error instanceof AgentInfraError && classifyConflict(error) === 'idempotency_in_flight';
        if (!inFlight || attempt >= maxInFlightRetries) throw withKey(error, idempotencyKey);
        await sleep(200 * (attempt + 1), options.signal);
      }
    }
    const lease = new Lease(this, view);
    this.client.track(lease);
    options.onProgress?.(lease.view);
    if (options.wait === false) return lease;
    try {
      const wait: WaitOptions = { timeoutMs: options.waitTimeoutMs ?? defaultWaitTimeoutMs };
      if (options.signal) wait.signal = options.signal;
      if (options.onProgress) wait.onProgress = options.onProgress;
      return await lease.waitUntilReady(wait);
    } catch (error) {
      // A transient failure says nothing about the lease, which may still become ready: keep it (and keep tracking it
      // for releaseAll) and name it. An abandoned wait or a lasting failure must not leave a queued machine behind.
      if (!options.signal?.aborted && transient(error)) {
        const { code, message, status, details } = error as AgentInfraError;
        throw new AgentInfraError(code, message, {
          status,
          cause: error,
          nextStep: `lease ${lease.id} was not released and may still become ready: get it with client.leases.get('${lease.id}', { wait: 60 }), or release it`,
          details: { ...details, idempotencyKey, leaseId: lease.id },
        });
      }
      this.client.forget(lease);
      if (!(error instanceof AgentInfraError && (error.code === 'LEASE_FAILED' || error.code === 'LEASE_ENDED'))) {
        await this.releaseView(lease.id).catch(() => undefined);
      }
      throw withKey(error, idempotencyKey, lease.id);
    }
  }

  async get(id: string, options: { wait?: number; signal?: AbortSignal } = {}): Promise<Lease> {
    return new Lease(this, await this.fetchView(id, options.wait ?? 0, options.signal));
  }

  // A day of minutes a page, oldest first; pass the page's `next` as `from` for the next one.
  async metrics(id: string, options: { from?: string } = {}): Promise<LeaseMetrics> {
    const query = options.from ? `?from=${encodeURIComponent(options.from)}` : '';
    const url = this.url(`/v1/leases/${encodeURIComponent(id)}/metrics${query}`);
    return (await this.transport.request({ method: 'GET', url, context: 'read lease metrics', idempotent: true })).json<LeaseMetrics>();
  }

  // Live, through the lease's toolbox, at most 8 MB a call: pass nextOffset as offset while it is below size.
  async deviceLogs(id: string, options: { offset?: number } = {}): Promise<DeviceLogs> {
    return (await this.get(id)).deviceLogs(options);
  }

  // The whole capture kept at release: 409 while the lease runs, 404 when none was kept.
  async endedDeviceLogs(id: string): Promise<string> {
    const url = this.url(`/v1/leases/${encodeURIComponent(id)}/device-logs`);
    return (await this.transport.request({ method: 'GET', url, context: 'read lease device logs', idempotent: true, timeoutMs: 5 * 60_000 })).text();
  }

  // What agents did on the lease, one entry per toolbox call whichever client made it: live while it is ready, the copy
  // kept at release once it ended. Whole lines only: nextOffset is where the next read starts.
  async activity(id: string, options: { offset?: number } = {}): Promise<LeaseActivity> {
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const url = this.url(`/v1/leases/${encodeURIComponent(id)}/activity?offset=${offset}`);
    const response = await this.transport.request({ method: 'GET', url, context: `read the activity of lease ${id}`, idempotent: true, timeoutMs: 5 * 60_000 });
    const whole = response.body.lastIndexOf(0x0a) + 1;
    const entries = new TextDecoder().decode(response.body.subarray(0, whole)).split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as ActivityEntry);
    const reported = Number(response.headers.get('x-activity-size') ?? NaN);
    return { entries, nextOffset: offset + whole, size: Number.isFinite(reported) ? reported : offset + whole };
  }

  async startRecording(id: string, view?: ScreenTarget): Promise<RecordingStarted> {
    const response = await this.transport.request({
      method: 'POST',
      url: this.url(`/v1/leases/${encodeURIComponent(id)}/recording/start`),
      context: `start recording lease ${id}`,
      json: view ? { view } : {},
    });
    return response.json<RecordingStarted>();
  }

  // Answers once the machine finished the MP4 and the service stored it, which can take minutes for a long recording.
  async stopRecording(id: string): Promise<Recording> {
    const response = await this.transport.request({
      method: 'POST',
      url: this.url(`/v1/leases/${encodeURIComponent(id)}/recording/stop`),
      context: `stop recording lease ${id}`,
      timeoutMs: 15 * 60_000,
    });
    return response.json<Recording>();
  }

  // Resolves lt:// as this account and re-signs an iPhone build, so it takes the account's credentials, not the lease token.
  async installApp(id: string, source: string): Promise<LeaseAppInstalled> {
    const response = await this.transport.request({
      method: 'POST',
      url: this.url(`/v1/leases/${encodeURIComponent(id)}/apps/install`),
      context: `install ${source} on lease ${id}`,
      json: { source },
      timeoutMs: 15 * 60_000,
    });
    return response.json<LeaseAppInstalled>();
  }

  async list(options: ListLeasesOptions = {}): Promise<LeasePage> {
    const query = new URLSearchParams();
    if (options.before) query.set('before', options.before);
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    if (options.scope) query.set('scope', options.scope);
    for (const status of options.status === undefined ? [] : [options.status].flat()) query.append('status', status);
    for (const agent of options.agent === undefined ? [] : [options.agent].flat()) query.append('agent', agent);
    if (options.q) query.set('q', options.q);
    if (options.browser !== undefined) query.set('browser', String(options.browser));
    const search = query.size > 0 ? `?${query}` : '';
    const page = (await this.transport.request({ method: 'GET', url: this.url(`/v1/leases${search}`), context: 'list leases', idempotent: true })).json<LeaseList>();
    const result: LeasePage = { leases: page.leases.map((view) => new Lease(this, view)) };
    if (page.next_before) result.nextBefore = page.next_before;
    if (page.total !== undefined) result.total = page.total;
    return result;
  }

  async extend(id: string, seconds: number): Promise<Lease> {
    return new Lease(this, await this.extendView(id, seconds));
  }

  async release(id: string): Promise<Lease> {
    return new Lease(this, await this.releaseView(id));
  }

  async fetchView(id: string, waitSeconds: number, signal?: AbortSignal): Promise<LeaseView> {
    const wait = Math.max(0, Math.min(60, Math.floor(waitSeconds)));
    const query = wait > 0 ? `?wait=${wait}` : '';
    const response = await this.transport.request({
      method: 'GET',
      url: this.url(`/v1/leases/${encodeURIComponent(id)}${query}`),
      context: `get lease ${id}`,
      idempotent: true,
      timeoutMs: (wait + 15) * 1000,
      signal,
    });
    return response.json<LeaseView>();
  }

  async extendView(id: string, seconds: number): Promise<LeaseView> {
    const response = await this.transport.request({
      method: 'POST',
      url: this.url(`/v1/leases/${encodeURIComponent(id)}/extend`),
      context: `extend lease ${id}`,
      json: { seconds },
    });
    return response.json<LeaseView>();
  }

  async releaseView(id: string): Promise<LeaseView> {
    const release = () =>
      this.transport.request({
        method: 'DELETE',
        url: this.url(`/v1/leases/${encodeURIComponent(id)}`),
        context: `release lease ${id}`,
        idempotent: true,
      });
    // A release that got no answer may not have arrived, and the machine would run on: ask once more.
    const response = await release().catch((error: unknown) => {
      if (error instanceof AgentInfraError && error.code === 'TIMEOUT') return release();
      throw error;
    });
    return response.json<LeaseView>();
  }

  forget(lease: Lease): void {
    for (const tracked of this.client.activeLeases) if (tracked.id === lease.id) this.client.forget(tracked);
  }
}

// Trimmed. A line break or another character a header cannot carry is refused before any request, as fetch's error for
// such a header shows its value; this error never does.
function credential(name: string, value: string | undefined, refused: RegExp): string | undefined {
  const trimmed = value?.trim();
  if (trimmed && refused.test(trimmed)) {
    throw new AgentInfraError('INVALID_ARGUMENT', `the ${name} has a line break or another character an HTTP header cannot carry`, {
      nextStep: `check the ${name} given to new Client() or in the environment; it is not shown here`,
    });
  }
  return trimmed || undefined;
}
