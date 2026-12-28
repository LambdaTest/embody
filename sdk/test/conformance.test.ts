import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import { startFake, type Fake, type FakeOptions, type Fault } from '../fake/src/index.ts';
import { AgentInfraError, Client, type ClientOptions, type InputAction, type Lease, type LeaseView } from '../src/index.ts';
import { match, show } from './match.ts';

type Args = Record<string, any>;

interface Step {
  do: string;
  as?: string;
  lease?: string;
  args?: Args;
  expect?: { result?: unknown; error?: unknown; max_elapsed_ms?: number };
}

interface Scenario {
  name: string;
  fake?: Args;
  steps: Step[];
}

const file = JSON.parse(readFileSync(new URL('../conformance/scenarios.json', import.meta.url), 'utf8')) as {
  defaults: { fake: Args; client: Args };
  scenarios: Scenario[];
};

function merge(base: Args = {}, override: Args = {}): Args {
  const merged: Args = { ...base };
  for (const [key, value] of Object.entries(override)) {
    merged[key] = value && typeof value === 'object' && !Array.isArray(value) && merged[key] && typeof merged[key] === 'object' ? merge(merged[key], value) : value;
  }
  return merged;
}

const canonical = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

function canonicalLease(lease: Lease): Args {
  return { ...(canonical(lease.view) as Args), kind: lease.kind };
}

function canonicalError(error: AgentInfraError): unknown {
  const source = error.details;
  const details: Args = {
    lease_id: source.leaseId,
    idempotency_key: source.idempotencyKey,
    release_reason: source.releaseReason,
    step: source.step,
    allowed: source.allowed,
    server_code: source.serverCode,
    retry_after_seconds: source.retryAfterSeconds,
  };
  for (const key of Object.keys(details)) if (details[key] === undefined || details[key] === '') delete details[key];
  return canonical({ code: error.code, status: error.status, message: error.message, next_step: error.nextStep, details });
}

let shared: Promise<Fake> | undefined;
after(async () => {
  if (shared) await (await shared).close();
});

class Runner {
  client!: Client;
  readonly leases = new Map<string, Lease>();
  private mark: { set: boolean; leases: number; requests: number; calls: Map<string, number> } = { set: false, leases: 0, requests: 0, calls: new Map() };
  private readonly fake: Fake;

  constructor(fake: Fake) {
    this.fake = fake;
  }

  newClient(args: Args = {}): Client {
    const spec = merge(file.defaults.client, args);
    const options: ClientOptions = { baseUrl: this.fake.url, env: {} };
    if (spec.retry) options.retry = { maxRetries: 4, baseDelayMs: spec.retry.base_delay_ms, maxDelayMs: spec.retry.max_delay_ms };
    if (spec.not_ready_timeout_ms !== undefined) options.notReadyTimeoutMs = spec.not_ready_timeout_ms;
    if (spec.timeout_ms !== undefined) options.timeoutMs = spec.timeout_ms;
    if (spec.auth === 'none') {
      // no credentials
    } else if (spec.auth === 'env') {
      const creds = this.fake.credentials(spec.user);
      delete options.baseUrl;
      options.env = { AGENT_INFRA_API_URL: this.fake.url, LT_USERNAME: creds.username, LT_ACCESS_KEY: creds.accessKey };
    } else if (spec.token !== undefined) {
      const token = String(spec.token);
      options.token = token.startsWith('agent-key:') ? this.fake.agentKey(token.slice('agent-key:'.length)) : token;
    } else {
      const creds = this.fake.credentials(spec.user);
      options.username = creds.username;
      options.accessKey = spec.access_key || creds.accessKey;
    }
    return new Client(options);
  }

  expand(value: unknown): unknown {
    if (typeof value === 'string') {
      return value.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
        const lease = this.leases.get(name);
        assert.ok(lease, `no lease named ${name}`);
        return lease.id;
      });
    }
    if (Array.isArray(value)) return value.map((item) => this.expand(item));
    if (value && typeof value === 'object') {
      const object = value as Args;
      if (typeof object.$repeat === 'string') return object.$repeat.repeat(object.times);
      return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, this.expand(item)]));
    }
    return value;
  }

  lease(step: Step): Lease {
    const lease = this.leases.get(step.lease ?? '');
    assert.ok(lease, `step ${step.do}: no lease named ${step.lease}`);
    return lease;
  }

  async run(index: number, step: Step): Promise<void> {
    const label = `step ${index} (${step.do})`;
    const args = (step.args ? this.expand(step.args) : {}) as Args;
    const started = Date.now();
    let result: unknown;
    let error: unknown;
    try {
      result = await this.execute(step, args);
    } catch (caught) {
      error = caught;
    }
    const elapsed = Date.now() - started;
    const problems: string[] = [];
    if (step.expect?.max_elapsed_ms && elapsed > step.expect.max_elapsed_ms) problems.push(`${label} took ${elapsed} ms, want at most ${step.expect.max_elapsed_ms} ms`);
    if (step.expect?.error !== undefined) {
      if (error === undefined) assert.fail(`${label} succeeded with ${show(canonical(result))}, want an error matching ${show(step.expect.error)}`);
      if (!(error instanceof AgentInfraError)) throw error;
      problems.push(...match('error', this.expand(step.expect.error), canonicalError(error)).map((problem) => `${label}: ${problem} (${error.message})`));
    } else {
      if (error !== undefined) throw new Error(`${label}: ${(error as Error).message}`, { cause: error });
      if (step.expect?.result !== undefined) problems.push(...match('result', this.expand(step.expect.result), canonical(result)).map((problem) => `${label}: ${problem}`));
    }
    assert.deepEqual(problems, []);
  }

  async execute(step: Step, args: Args): Promise<unknown> {
    const [op, rest = ''] = splitOnce(step.do);
    switch (op) {
      case 'client':
        return this.clientOp(rest, args);
      case 'templates':
        return this.client.templates();
      case 'usage':
        return this.client.usage();
      case 'github':
        return this.githubOp(rest, args);
      case 'leases':
        return this.leasesOp(step, rest, args);
      case 'lease':
        return this.leaseOp(step, rest, args);
      case 'screen': {
        const lease = this.lease(step);
        if (rest === 'size') return lease.screen.size();
        if (rest === 'rotate') return { orientation: await lease.screen.rotate(args.orientation) };
        if (rest === 'set_posture') return lease.screen.setPosture(defined({ fold: args.fold, orientation: args.orientation }));
        const shot = await lease.screen.screenshot(defined({ target: args.target, maxWidth: args.max_width }));
        return defined({ mime_type: shot.mimeType, width: shot.width, height: shot.height, screen: shot.screen });
      }
      case 'input': {
        const action = defined({ action: rest, x: args.x, y: args.y, x2: args.x2, y2: args.y2, duration_ms: args.duration_ms, amount: args.amount, text: args.text, key: args.key }) as InputAction;
        await this.lease(step).input.send(action, defined({ target: args.target }));
        return undefined;
      }
      case 'process':
        return this.lease(step).process.exec(args.command, defined({ env: args.env, cwd: args.cwd }));
      case 'fs': {
        const fs = this.lease(step).fs;
        if (rest === 'read') return { text: await fs.readText(args.path) };
        if (rest === 'write') return fs.write(args.path, args.text ?? '');
        if (rest === 'list') return fs.list(args.path);
        break;
      }
      case 'ui': {
        const ui = this.lease(step).ui;
        if (rest === 'snapshot') return ui.snapshot(defined({ image: args.image === true, target: args.target }));
        if (rest === 'act') return ui.act(args.steps, defined({ target: args.target }));
        if (rest === 'wait') return ui.wait(defined({ text: args.text, gone: args.gone, timeout_ms: args.timeout_ms }), defined({ target: args.target }));
        break;
      }
      case 'apps': {
        const apps = this.lease(step).apps;
        if (rest === 'launch') return apps.launch(args.app_id);
        if (args.source) return apps.install(args.source);
        const data = new Uint8Array(args.zip_bytes || args.raw_bytes || 0);
        if (args.zip_bytes) data.set([0x50, 0x4b, 0x03, 0x04]);
        return apps.install({ data, filename: args.filename });
      }
      case 'simulator': {
        const simulator = this.lease(step).simulator;
        switch (rest) {
          case 'list':
            return simulator.list();
          case 'boot':
            return simulator.boot(defined({ device: args.device, osVersion: args.os_version, udid: args.udid }));
          case 'install':
            return simulator.install(args.path);
          case 'launch':
            return simulator.launch(args.bundle_id);
          case 'open_url':
            return simulator.openUrl(args.url);
          case 'shutdown':
            return simulator.shutdown();
        }
        break;
      }
      case 'fake':
        return this.fakeOp(step, rest, args);
      case 'check':
        return this.checkOp(step, rest, args);
    }
    assert.fail(`unknown op ${step.do}`);
  }

  async clientOp(name: string, args: Args): Promise<unknown> {
    switch (name) {
      case 'new':
        this.client = this.newClient(args);
        return undefined;
      case 'release_all':
        return this.client.releaseAll();
      case 'active_leases':
        return { count: this.client.activeLeases.length };
    }
    assert.fail(`unknown op client.${name}`);
  }

  async leasesOp(step: Step, name: string, args: Args): Promise<unknown> {
    switch (name) {
      case 'create': {
        const progress: string[] = [];
        const signal = typeof args.abort_after_ms === 'number' ? AbortSignal.timeout(args.abort_after_ms) : undefined;
        const lease = await this.client.leases.create(
          defined({
            template: args.template,
            osVersion: args.os_version,
            device: args.device,
            ttlSeconds: args.ttl_seconds,
            idleTimeoutSeconds: args.idle_timeout_seconds,
            app: args.app,
            idempotencyKey: args.idempotency_key,
            wait: args.wait === false ? false : undefined,
            waitTimeoutMs: args.wait_timeout_ms,
            onProgress: args.track_progress === true ? (view: LeaseView) => progress.push(view.state) : undefined,
            signal,
          }),
        );
        if (step.as) this.leases.set(step.as, lease);
        const result = canonicalLease(lease);
        if (args.track_progress === true) result.progress = progress;
        return result;
      }
      case 'get':
        return canonicalLease(await this.client.leases.get(this.lease(step).id));
      case 'metrics':
        return this.client.leases.metrics(this.lease(step).id);
      case 'list': {
        const listed = (await this.client.leases.list()).leases;
        const picked = listed.find((lease) => lease.id === args.id);
        if (step.as && picked) this.leases.set(step.as, picked);
        return { lease_ids: listed.map((lease) => lease.id) };
      }
    }
    assert.fail(`unknown op leases.${name}`);
  }

  async githubOp(name: string, args: Args): Promise<unknown> {
    switch (name) {
      case 'jobs.list': {
        const page = await this.client.github.jobs.list(defined({ limit: args.limit, before: args.before, status: args.status, machine: args.machine }));
        return { jobs: page.jobs, next_before: page.nextBefore };
      }
      case 'jobs.get':
        return this.client.github.jobs.get(args.id);
      case 'jobs.logs': {
        const logs = this.client.github.jobs.logs(args.id, defined({ after: args.after, follow: args.follow, quietMs: args.quiet_ms, retryWaitMs: args.retry_wait_ms }));
        const lines = await logs.lines();
        return defined({ lines, stop: logs.stop, next_step: logs.nextStep });
      }
      case 'runners.list': {
        const page = await this.client.github.runners.list(defined({ limit: args.limit, before: args.before }));
        return { lease_ids: page.leases.map((lease) => lease.id), next_before: page.nextBefore };
      }
    }
    assert.fail(`unknown op github.${name}`);
  }

  async leaseOp(step: Step, name: string, args: Args): Promise<unknown> {
    const lease = this.lease(step);
    switch (name) {
      case 'refresh':
        await lease.refresh();
        break;
      case 'release':
        await lease.release();
        break;
      case 'close':
        await lease[Symbol.asyncDispose]();
        break;
      case 'wait_until_ready':
        await lease.waitUntilReady(defined({ timeoutMs: args.timeout_ms }));
        break;
      case 'extend': {
        const before = lease.expiresAt?.getTime() ?? 0;
        await lease.extend(args.seconds);
        return { ...canonicalLease(lease), expiry_moved_ms: (lease.expiresAt?.getTime() ?? 0) - before };
      }
      case 'capabilities':
        return lease.capabilities;
      case 'start_recording':
        return lease.startRecording(defined({ view: args.view }));
      case 'activity': {
        const read = await lease.activity(defined({ offset: args.offset }));
        return { entries: read.entries, next_offset: read.nextOffset, size: read.size };
      }
      case 'stop_recording':
        return lease.stopRecording();
      case 'look': {
        const look = await lease.look(defined({ target: args.target, maxEdge: args.max_edge, tree: args.tree === false ? false : undefined }));
        return defined({ mime_type: look.mimeType, width: look.width, height: look.height, scale: look.scale, screen: look.screen, target: look.target, tree: look.tree, tree_error: look.treeError });
      }
      default:
        assert.fail(`unknown op lease.${name}`);
    }
    return canonicalLease(lease);
  }

  fakeOp(step: Step, name: string, args: Args): undefined {
    switch (name) {
      case 'inject': {
        const { path_pattern: pattern, ...fault } = args;
        this.fake.inject({ ...fault, path: typeof pattern === 'string' ? new RegExp(pattern) : fault.path } as Fault);
        return undefined;
      }
      case 'recovering':
        this.fake.setRecovering(this.lease(step).id, args.ms);
        return undefined;
      case 'expire':
        this.fake.expire(this.lease(step).id);
        return undefined;
      case 'exhaust_credits':
        this.fake.exhaustCredits(this.lease(step).id);
        return undefined;
      case 'never_prepare':
        this.fake.lease(this.lease(step).id).prepareDueAt = Number.MAX_SAFE_INTEGER;
        return undefined;
      case 'advance':
        this.fake.advance(args.ms);
        return undefined;
      case 'mark':
        this.mark = { set: true, leases: this.fake.service.leases.size, requests: this.fake.requests.length, calls: new Map() };
        for (const lease of this.leases.values()) this.mark.calls.set(lease.id, this.fake.machine(lease.id).calls.length);
        return undefined;
    }
    assert.fail(`unknown op fake.${name}`);
  }

  checkOp(step: Step, name: string, args: Args): unknown {
    switch (name) {
      case 'machine_calls':
      case 'typed': {
        const id = this.lease(step).id;
        let calls = this.fake.machine(id).calls;
        if (args.since_mark === true) calls = calls.slice(this.mark.calls.get(id) ?? 0);
        const picked = calls.filter((call) => !args.path || call.path === args.path);
        const bodies = picked.map((call) => canonical(call.body));
        if (name === 'machine_calls') return { count: bodies.length, bodies, content_types: picked.map((call) => call.contentType) };
        const typed = bodies.filter((body) => (body as Args)?.action === 'type').map((body) => String((body as Args).text ?? ''));
        return { char_lengths: typed.map((text) => [...text].length), byte_lengths: typed.map((text) => Buffer.byteLength(text)), joined: typed.join('') };
      }
      case 'requests': {
        const requests = this.fake.requests.slice(this.mark.set ? this.mark.requests : 0).filter((request) => (!args.method || request.method === args.method) && request.path === args.path);
        const keys = new Set(requests.map((request) => request.idempotencyKey));
        return { count: requests.length, same_idempotency_key: keys.size === 1 && !keys.has(''), credentials: requests.map((request) => credentialKind(request.authorization)) };
      }
      case 'lease_count': {
        const created = [...this.fake.service.leases.values()].slice(this.mark.leases);
        return { created: created.length, states: created.map((lease) => lease.state) };
      }
      case 'fake_lease': {
        const lease = this.fake.lease(this.lease(step).id);
        return { id: lease.id, state: lease.state, release_reason: lease.endReason ?? '' };
      }
    }
    assert.fail(`unknown op check.${name}`);
  }
}

function credentialKind(authorization: string): string {
  if (!authorization) return 'none';
  if (/^Bearer ltl_/.test(authorization)) return 'lease_token';
  if (/^Bearer lta_/.test(authorization)) return 'agent_key';
  return 'account';
}

function splitOnce(text: string): [string, string?] {
  const index = text.indexOf('.');
  return index < 0 ? [text] : [text.slice(0, index), text.slice(index + 1)];
}

function defined<T extends Args>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

describe('conformance/scenarios.json', () => {
  for (const scenario of file.scenarios) {
    it(scenario.name, async () => {
      const own = scenario.fake !== undefined;
      const options = merge(file.defaults.fake, scenario.fake ?? {}) as FakeOptions;
      const fake = own ? await startFake(options) : await (shared ??= startFake(options));
      const runner = new Runner(fake);
      try {
        runner.client = runner.newClient();
        for (const [index, step] of scenario.steps.entries()) await runner.run(index, step);
      } finally {
        await runner.client?.releaseAll().catch(() => undefined);
        if (own) await fake.close();
      }
    });
  }
});
