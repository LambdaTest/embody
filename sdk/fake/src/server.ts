import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GitHubService, runnersNotAvailable, type FakeJobLog, type GitHubFakeOptions } from './github.ts';
import { apiError, header, json, readBody, send, sendHalf, type Reply } from './http.ts';
import { defaultTimings, LeaseService, type Catalog, type EndReason, type FakeLease, type FakeUser, type Principal, type Timings } from './leases.ts';
import { DeviceMachine } from './machines/device.ts';
import type { Machine } from './machines/machine.ts';
import { devClient, devResourceServer, OAuthServer, type OAuthClient, type ResourceServer } from './oauth.ts';

export const fullCatalog: Catalog = {
  macos_templates: ['macos-sequoia-xcode-16'],
  ubuntu: true,
  ios_simulator_versions: ['26.0', '18.4'],
  ios_real_device_versions: ['18'],
  android_emulator_versions: ['15', '14'],
  android_real_device_versions: ['14'],
};

export const emptyCatalog: Catalog = {
  macos_templates: [],
  ubuntu: false,
  ios_simulator_versions: [],
  ios_real_device_versions: [],
  android_emulator_versions: [],
  android_real_device_versions: [],
};

export const defaultUsers: FakeUser[] = [
  { username: 'alice', accessKey: 'fake-access-key-alice', orgId: 101, userId: 1001, catalog: fullCatalog, credits: { available: 250.5, usedToday: 12.25 }, concurrencyLimit: 5 },
  { username: 'bob', accessKey: 'fake-access-key-bob', orgId: 102, userId: 1002, catalog: emptyCatalog, credits: { available: 0, usedToday: null }, concurrencyLimit: 1 },
];

export interface Fault {
  method?: string;
  path: string | RegExp;
  status?: number;
  body?: object;
  headers?: Record<string, string>;
  drop?: 'before' | 'after' | 'mid_body';
  delayMs?: number;
  stallBodyMs?: number;
  times?: number;
}

export interface FakeOptions {
  port?: number;
  host?: string;
  timings?: Partial<Timings>;
  users?: FakeUser[];
  codes?: boolean;
  idempotencyMismatch?: boolean;
  failures?: Record<string, EndReason>;
  recoveringRetryAfter?: string;
  region?: string;
  clients?: OAuthClient[];
  resourceServers?: ResourceServer[];
  allowHttpClientMetadata?: boolean;
  deviceLogPageBytes?: number;
  // Serves the GitHub job routes, with made-up jobs and runner sessions of the first user's org; without it they
  // answer a plain 404, as a service without GitHub runners does.
  github?: boolean | GitHubFakeOptions;
  // LIST_ORG_SCOPE: GET /v1/leases?scope=org lists the org's leases instead of answering 403.
  orgScope?: boolean;
}

const unauthorizedNextStep = 'send base64 of your LambdaTest username:access_key as a bearer token';

export class Fake {
  readonly service: LeaseService;
  readonly github: GitHubService | undefined;
  readonly oauth: OAuthServer;
  readonly users: FakeUser[];
  readonly timings: Timings;
  readonly faults: Fault[] = [];
  readonly requests: { method: string; path: string; authorization: string; idempotencyKey: string }[] = [];
  recoveringRetryAfter: string;
  url = '';
  port = 0;
  private offsetMs = 0;
  private readonly server: Server;
  private readonly agentKeys = new Map<string, FakeUser>();
  private readonly agentKeyIndex = new Map<string, string>();
  private readonly oauthAgentKeys = new Set<string>();
  readonly resourceServers: ResourceServer[];
  private readonly options: FakeOptions;

  constructor(options: FakeOptions = {}) {
    this.options = options;
    this.users = options.users ?? defaultUsers;
    this.timings = { ...defaultTimings, ...options.timings };
    this.recoveringRetryAfter = options.recoveringRetryAfter ?? '5';
    this.resourceServers = [...(options.resourceServers ?? [devResourceServer])];
    const clock = { now: () => Date.now() + this.offsetMs };
    this.service = new LeaseService({
      clock,
      timings: this.timings,
      publicUrl: () => this.url,
      machineToken: randomBytes(16).toString('hex'),
      deviceToken: randomBytes(16).toString('hex'),
      codes: options.codes ?? false,
      orgScope: options.orgScope ?? false,
      idempotencyMismatch: options.idempotencyMismatch ?? false,
      failures: options.failures ?? {},
      region: options.region ?? 'us-east-1',
      deviceLogPageBytes: options.deviceLogPageBytes ?? 8 * 1024 * 1024,
    });
    this.github = options.github
      ? new GitHubService({ clock, github: options.github === true ? {} : options.github, publicUrl: () => this.url, leases: this.service, owner: this.users[0]! })
      : undefined;
    this.oauth = new OAuthServer({
      clock,
      issuer: () => this.url,
      users: this.users,
      clients: options.clients ?? [devClient],
      resourceServers: this.resourceServers,
      agentKeyFor: (user, audience) => this.agentKey(user.username, audience, true),
      revokeAgentKeys: () => this.revokeOAuthAgentKeys(),
      allowHttpClientMetadata: options.allowHttpClientMetadata ?? false,
    });
    this.server = createServer((request, response) => {
      this.serve(request, response).catch((error: Error) => {
        if (!response.headersSent) send(response, json(500, { error: `fake: ${error.message}` }));
        else response.destroy();
      });
    });
  }

  async listen(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(this.options.port ?? 0, this.options.host ?? '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
    this.url = `http://${this.options.host ?? '127.0.0.1'}:${this.port}`;
    return this;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  advance(ms: number): void {
    this.offsetMs += ms;
  }

  credentials(username = 'alice'): { username: string; accessKey: string } {
    const user = this.user(username);
    return { username: user.username, accessKey: user.accessKey };
  }

  agentKey(username = 'alice', audience = 'ci', viaOAuth = false): string {
    const index = `${username}|${audience}`;
    const existing = this.agentKeyIndex.get(index);
    if (existing) return existing;
    const key = 'lta_' + randomBytes(24).toString('base64url');
    this.agentKeys.set(key, this.user(username));
    this.agentKeyIndex.set(index, key);
    if (viaOAuth) this.oauthAgentKeys.add(key);
    return key;
  }

  registerResourceServer(server: ResourceServer): void {
    this.resourceServers.push(server);
  }

  private revokeOAuthAgentKeys(): void {
    for (const key of this.oauthAgentKeys) this.agentKeys.delete(key);
    for (const [index, key] of this.agentKeyIndex) if (this.oauthAgentKeys.has(key)) this.agentKeyIndex.delete(index);
    this.oauthAgentKeys.clear();
  }

  inject(fault: Fault): void {
    this.faults.push({ times: 1, ...fault });
  }

  lease(id: string): FakeLease {
    const lease = this.service.find(id);
    if (!lease) throw new Error(`no lease ${id}`);
    return lease;
  }

  machine<T extends Machine = Machine>(id: string): T {
    return this.lease(id).machine as T;
  }

  setRecovering(id: string, durationMs: number): void {
    this.service.setRecovering(this.lease(id), durationMs);
  }

  expire(id: string): void {
    this.service.expire(this.lease(id));
  }

  appendDeviceLogs(id: string, text: string): void {
    this.service.appendDeviceLogs(this.lease(id), text);
  }

  exhaustCredits(id: string): void {
    this.service.exhaustCredits(this.lease(id));
  }

  appendJobLines(id: number, texts: string[], options: { end?: boolean; log?: FakeJobLog } = {}): void {
    this.gitHub().appendLines(id, texts, options.end, options.log);
  }

  setJobLog(id: number, log: FakeJobLog): void {
    this.gitHub().setLog(id, log);
  }

  cutJobStreams(id: number): void {
    this.gitHub().cutStreams(id);
  }

  private gitHub(): GitHubService {
    if (!this.github) throw new Error('the fake was started without github');
    return this.github;
  }

  private user(username: string): FakeUser {
    const user = this.users.find((item) => item.username === username);
    if (!user) throw new Error(`no fake user ${username}`);
    return user;
  }

  private authenticate(authorization: string): Principal | undefined {
    const match = /^(Basic|Bearer) (.+)$/.exec(authorization.trim());
    if (!match) return undefined;
    const credential = match[2]!.trim();
    if (credential.startsWith('lta_')) {
      const user = this.agentKeys.get(credential);
      return user ? { user, actor: `key:${credential.slice(4, 12)}` } : undefined;
    }
    const [username, accessKey] = Buffer.from(credential, 'base64').toString('utf8').split(':');
    const user = this.users.find((item) => item.username === username && item.accessKey === accessKey);
    return user ? { user, actor: `user:${user.username}` } : undefined;
  }

  private takeFault(method: string, path: string): Fault | undefined {
    const index = this.faults.findIndex(
      (fault) => (!fault.method || fault.method === method) && (typeof fault.path === 'string' ? path.startsWith(fault.path) : fault.path.test(path)),
    );
    if (index < 0) return undefined;
    const fault = this.faults[index]!;
    fault.times = (fault.times ?? 1) - 1;
    if (fault.times <= 0) this.faults.splice(index, 1);
    return fault;
  }

  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', this.url || 'http://fake');
    const method = request.method ?? 'GET';
    const body = await readBody(request);
    const authorization = header(request.headers, 'authorization');
    this.requests.push({ method, path: url.pathname, authorization, idempotencyKey: header(request.headers, 'idempotency-key') });
    const fault = this.takeFault(method, url.pathname);
    if (fault?.delayMs) await new Promise((resolve) => setTimeout(resolve, fault.delayMs));
    if (fault?.drop === 'before') {
      response.destroy();
      return;
    }
    if (fault && !fault.drop && (fault.status !== undefined || fault.body !== undefined || (!fault.delayMs && !fault.stallBodyMs))) {
      send(response, json(fault.status ?? 500, fault.body ?? { error: 'injected fault' }, fault.headers ?? {}));
      return;
    }
    const reply = await this.route(method, url, request, body);
    if (fault?.drop === 'after') {
      response.destroy();
      return;
    }
    if (fault?.drop === 'mid_body') return sendHalf(response, reply);
    if (fault?.stallBodyMs) return sendHalf(response, reply, fault.stallBodyMs);
    send(response, reply);
  }

  private async route(method: string, url: URL, request: IncomingMessage, body: Buffer): Promise<Reply> {
    const path = url.pathname;
    if (method === 'GET' && path === '/healthz') return { status: 200 };
    if (method === 'GET' && path === '/.well-known/oauth-authorization-server') return this.oauth.metadata();
    if (method === 'GET' && path === '/oauth/authorize') return this.oauth.authorize(url.searchParams);
    if (method === 'POST' && path === '/oauth/token') return this.oauth.token(new URLSearchParams(body.toString('utf8')));
    if (method === 'POST' && path === '/oauth/introspect') {
      return this.oauth.introspect(header(request.headers, 'authorization'), new URLSearchParams(body.toString('utf8')));
    }

    const toolbox = /^\/v1\/leases\/([^/]+)\/toolbox\/(.*)$/.exec(path);
    if (toolbox) return this.proxy(method, decodeURIComponent(toolbox[1]!), toolbox[2]!, url.searchParams, request, body);

    if (this.github && method === 'GET' && path.startsWith('/cdn/')) {
      const reply = this.github.cdn(path, url.searchParams, header(request.headers, 'authorization'));
      if (reply) return reply;
    }
    if (!this.github && path.startsWith('/v1/github/')) return runnersNotAvailable();
    const gitHubRoute = /^\/v1\/github\/jobs(?:\/([^/]+)(\/logs)?)?$/.exec(path);
    if (method === 'GET' && (path === '/v1/usage' || (gitHubRoute && this.github))) {
      const principal = this.authenticate(header(request.headers, 'authorization'));
      if (!principal) {
        const reason = header(request.headers, 'authorization') ? 'unknown API key' : 'missing credential';
        return apiError(401, reason, unauthorizedNextStep, this.options.codes ? 'UNAUTHORIZED' : '');
      }
      if (!gitHubRoute) return this.service.usage(principal);
      const [, id, logs] = gitHubRoute;
      if (!id) return this.github!.list(principal, url.searchParams);
      if (!logs) return this.github!.get(principal, decodeURIComponent(id));
      return this.github!.logs(principal, decodeURIComponent(id), url.searchParams, header(request.headers, 'last-event-id'));
    }

    const leaseRoute = /^\/v1\/(templates|leases)(?:\/([^/]+))?(\/extend|\/metrics|\/device-logs|\/activity|\/recording\/start|\/recording\/stop|\/recordings\/[^/]+|\/apps\/install)?$/.exec(path);
    if (!leaseRoute) return { status: 404, headers: { 'content-type': 'text/plain' }, body: '404 page not found' };
    const principal = this.authenticate(header(request.headers, 'authorization'));
    if (!principal) {
      const reason = header(request.headers, 'authorization') ? 'unknown API key' : 'missing credential';
      return apiError(401, reason, unauthorizedNextStep, this.options.codes ? 'UNAUTHORIZED' : '');
    }
    const [, collection, id, suffix] = leaseRoute;
    if (collection === 'templates' && !id && method === 'GET') return this.service.templates(principal);
    if (collection === 'leases' && id && suffix === '/metrics' && method === 'GET') return this.service.metrics(principal, decodeURIComponent(id));
    if (collection === 'leases' && id && suffix === '/device-logs' && method === 'GET') return this.service.endedDeviceLogs(principal, decodeURIComponent(id));
    if (collection === 'leases' && id && suffix === '/activity' && method === 'GET') return this.service.activityLog(principal, decodeURIComponent(id), url.searchParams.get('offset'));
    if (collection === 'leases' && !id && method === 'POST') return this.service.create(principal, body, header(request.headers, 'idempotency-key'));
    if (collection === 'leases' && !id && method === 'GET') return this.service.list(principal, url.searchParams);
    if (collection === 'leases' && id && !suffix && method === 'GET') return this.service.get(principal, decodeURIComponent(id), url.searchParams.get('wait'));
    if (collection === 'leases' && id && !suffix && method === 'DELETE') return this.service.release(principal, decodeURIComponent(id));
    if (collection === 'leases' && id && suffix === '/extend' && method === 'POST') return this.service.extend(principal, decodeURIComponent(id), body);
    if (collection === 'leases' && id && suffix === '/recording/start' && method === 'POST') return this.service.startRecording(principal, decodeURIComponent(id), body);
    if (collection === 'leases' && id && suffix === '/recording/stop' && method === 'POST') return this.service.stopRecording(principal, decodeURIComponent(id));
    if (collection === 'leases' && id && suffix === '/apps/install' && method === 'POST') return this.service.installApp(principal, decodeURIComponent(id), body);
    if (collection === 'leases' && id && suffix?.startsWith('/recordings/') && method === 'GET') {
      return this.service.recordingVideo(principal, decodeURIComponent(id), decodeURIComponent(suffix.slice('/recordings/'.length)));
    }
    return { status: 405, headers: { 'content-type': 'text/plain' }, body: 'Method Not Allowed' };
  }

  private async proxy(method: string, leaseId: string, subpath: string, query: URLSearchParams, request: IncomingMessage, body: Buffer): Promise<Reply> {
    const authorization = header(request.headers, 'authorization');
    const credential = authorization.replace(/^(Bearer|Basic) /, '').trim();
    let owner: FakeUser | undefined;
    if (credential.startsWith('ltl_')) {
      if (this.service.verifyToken(credential) !== leaseId) return this.proxyUnauthorized();
    } else {
      const principal = this.authenticate(authorization);
      if (!principal) return this.proxyUnauthorized();
      owner = principal.user;
    }
    const lease = this.service.find(leaseId);
    if (!lease || (owner && lease.user !== owner)) return apiError(404, 'lease not found', 'list your leases with GET /v1/leases');
    if (lease.state === 'recovering') {
      return json(
        503,
        {
          error: 'lease is recovering: the phone is temporarily unusable; retry shortly',
          code: 'LEASE_RECOVERING',
          next_step: 'retry in a few seconds; the lease is not billed while it recovers',
        },
        { 'retry-after': this.recoveringRetryAfter },
      );
    }
    if (lease.endReason === 'credits_exhausted') {
      return apiError(402, 'the lease ended because credits ran out', 'add credits to the LambdaTest account, then create a new lease', 'INSUFFICIENT_CREDITS');
    }
    if (lease.state !== 'ready') return apiError(409, `lease is ${lease.state}`, 'create a new lease');
    if (this.service.expiredUnswept(lease)) return apiError(409, 'lease has expired', 'create a new lease');
    this.service.touch(lease);
    if (method === 'GET' && subpath === 'device-logs') return this.service.readDeviceLogs(lease, query.get('offset'));
    const headers: Record<string, string | string[] | undefined> = { ...request.headers };
    delete headers.authorization;
    headers['x-lt-toolbox-token'] = this.service.options.machineToken;
    headers['x-lt-lease-id'] = lease.id;
    if (lease.machine instanceof DeviceMachine) {
      headers['x-toolbox-token'] = this.service.options.deviceToken;
      headers['x-lease-id'] = lease.id;
      headers['x-lease-epoch'] = String(lease.epoch);
    }
    const reply = await lease.machine.handle({ method, path: '/' + subpath, query, headers, body });
    this.service.recordActivity(lease, method, '/' + subpath, query, reply.status, body);
    return reply;
  }

  private proxyUnauthorized(): Reply {
    return apiError(401, 'this credential cannot use this lease', "use the lease token from create_lease, or base64 of the owner's LambdaTest username:access_key");
  }
}

export async function startFake(options: FakeOptions = {}): Promise<Fake> {
  return new Fake(options).listen();
}
