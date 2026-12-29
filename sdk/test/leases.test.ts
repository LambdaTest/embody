import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Fake, LnrcMachine } from '../fake/src/index.ts';
import { AgentInfraError, Client } from '../src/index.ts';
import { machineCalls, setup } from './helpers.ts';

let fake: Fake;
let client: (extra?: ConstructorParameters<typeof Client>[0]) => Client;

before(async () => {
  ({ fake, client } = await setup());
});

after(() => fake.close());

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<AgentInfraError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof AgentInfraError, `expected AgentInfraError, got ${error}`);
    assert.equal(error.code, code, error.message);
    return error;
  }
  assert.fail(`expected ${code}`);
}

describe('auth', () => {
  it('lists templates with Basic credentials', async () => {
    const catalog = await client().templates();
    assert.ok(catalog.templates.includes('real-ios'));
    assert.deepEqual(catalog.versions['android-emulator'], ['15', '14']);
  });

  it('refuses a wrong access key with UNAUTHORIZED and a next step', async () => {
    const error = await rejectsWith(client({ accessKey: 'wrong' }).templates(), 'UNAUTHORIZED');
    assert.equal(error.status, 401);
    assert.match(error.nextStep, /base64/);
  });

  it('needs credentials before any request', () => {
    assert.throws(() => new Client({ baseUrl: fake.url, env: {} }), (error: AgentInfraError) => error.code === 'NO_CREDENTIALS');
  });

  it('uses a scoped agent key as a bearer token', async () => {
    const agent = new Client({ baseUrl: fake.url, token: fake.agentKey('alice'), env: {} });
    assert.ok((await agent.templates()).templates.length > 0);
    await rejectsWith(new Client({ baseUrl: fake.url, token: 'lta_unknown', env: {} }).templates(), 'UNAUTHORIZED');
  });

  it('sends toolbox calls only the lease token, fetching it once for a listed lease', async () => {
    const c = client();
    const lease = await c.leases.create({ template: 'ubuntu' });
    const listed = (await c.leases.list()).leases.find((item) => item.id === lease.id)!;
    assert.equal(listed.view.token, undefined);
    const mark = fake.requests.length;
    assert.deepEqual(await listed.screen.size(), { width: 1920, height: 1080 });
    const since = fake.requests.slice(mark);
    assert.equal(since.filter((request) => request.method === 'GET' && request.path === `/v1/leases/${lease.id}`).length, 1);
    const toolbox = since.filter((request) => request.path.startsWith(`/v1/leases/${lease.id}/toolbox/`));
    assert.equal(toolbox.length, 1);
    assert.match(toolbox[0]!.authorization, /^Bearer ltl_/);
  });

  it('never sends account credentials to the toolbox of a lease without a token', async () => {
    const slow = await setup({ timings: { queueMs: 5000, provisionMs: 5000 } });
    try {
      const lease = await slow.client().leases.create({ template: 'ubuntu', wait: false });
      const error = await rejectsWith(lease.screen.size(), 'LEASE_NOT_READY');
      assert.equal(error.details.leaseId, lease.id);
      assert.match(error.nextStep, /waitUntilReady/);
      assert.equal(slow.fake.requests.filter((request) => request.path.includes('/toolbox/')).length, 0);
    } finally {
      await slow.fake.close();
    }
  });

  it('reads credentials from the environment', async () => {
    const alice = fake.credentials('alice');
    const fromEnv = new Client({ env: { AGENT_INFRA_API_URL: fake.url, LT_USERNAME: alice.username, LT_ACCESS_KEY: alice.accessKey } });
    assert.ok((await fromEnv.templates()).templates.length > 0);
  });
});

describe('create', () => {
  it('waits until ready by default and carries a lease token', async () => {
    const progress: string[] = [];
    const lease = await client().leases.create({ template: 'ubuntu', onProgress: (view) => progress.push(view.state) });
    assert.equal(lease.state, 'ready');
    assert.equal(lease.kind, 'linux');
    assert.match(lease.view.token ?? '', /^ltl_/);
    assert.ok(progress.length >= 2);
    assert.equal(progress.at(-1), 'ready');
  });

  it('retries a lost create response with the same Idempotency-Key and gets one lease', async () => {
    const before = [...fake.service.leases.keys()].length;
    fake.inject({ method: 'POST', path: '/v1/leases', drop: 'after' });
    const lease = await client().leases.create({ template: 'android-emulator', wait: false });
    assert.equal([...fake.service.leases.keys()].length, before + 1);
    const creates = fake.requests.filter((request) => request.method === 'POST' && request.path === '/v1/leases').slice(-2);
    assert.equal(creates.length, 2);
    assert.ok(creates[0]!.idempotencyKey);
    assert.equal(creates[0]!.idempotencyKey, creates[1]!.idempotencyKey);
    assert.ok(fake.lease(lease.id));
  });

  it('returns the first lease for a reused key with another body, as the real service does', async () => {
    const first = await client().leases.create({ template: 'ubuntu', idempotencyKey: 'reused-key', wait: false });
    const second = await client().leases.create({ template: 'ubuntu', ttlSeconds: 600, idempotencyKey: 'reused-key', wait: false });
    assert.equal(second.view.reused, true);
    assert.equal(second.id, first.id);
  });

  it('refuses a reused key with different parameters when the service checks, naming the key', async () => {
    const strict = await setup({ idempotencyMismatch: true });
    try {
      await strict.client().leases.create({ template: 'ubuntu', idempotencyKey: 'reused-key', wait: false });
      const error = await rejectsWith(strict.client().leases.create({ template: 'ubuntu', ttlSeconds: 600, idempotencyKey: 'reused-key', wait: false }), 'IDEMPOTENCY_MISMATCH');
      assert.equal(error.details.idempotencyKey, 'reused-key');
    } finally {
      await strict.fake.close();
    }
  });

  it('releases the lease when the wait is abandoned, and names the lease and key', async () => {
    const slow = await setup({ timings: { queueMs: 5000, provisionMs: 5000 } });
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);
      const c = slow.client();
      const error = await rejectsWith(c.leases.create({ template: 'real-android', idempotencyKey: 'abandoned', signal: controller.signal }), 'TIMEOUT');
      assert.equal(error.details.idempotencyKey, 'abandoned');
      const leaseId = error.details.leaseId!;
      assert.ok(leaseId);
      assert.equal(slow.fake.lease(leaseId).state, 'ended');
      assert.equal(slow.fake.lease(leaseId).endReason, 'user');
      assert.equal([...slow.fake.service.leases.values()].filter((lease) => lease.state === 'queued').length, 0);
      assert.equal(c.activeLeases.length, 0);
    } finally {
      await slow.fake.close();
    }
  });

  it('keeps the lease and names it when a transient error interrupts the wait', async () => {
    const slow = await setup({ timings: { queueMs: 0, provisionMs: 2000 } });
    try {
      const c = slow.client();
      slow.fake.inject({ method: 'GET', path: /^\/v1\/leases\/lse-/, status: 500, body: { error: 'database is down' } });
      const failed = await rejectsWith(c.leases.create({ template: 'real-android', idempotencyKey: 'server-error' }), 'INTERNAL');
      assert.equal(failed.status, 500);
      assert.equal(failed.details.idempotencyKey, 'server-error');
      assert.match(failed.nextStep, new RegExp(`leases\\.get\\('${failed.details.leaseId}'`));
      assert.notEqual(slow.fake.lease(failed.details.leaseId!).state, 'ended');

      slow.fake.inject({ method: 'GET', path: /^\/v1\/leases\/lse-/, drop: 'before', times: 5 });
      const lost = await rejectsWith(c.leases.create({ template: 'real-android', idempotencyKey: 'network' }), 'NETWORK');
      assert.equal(lost.details.idempotencyKey, 'network');
      assert.notEqual(slow.fake.lease(lost.details.leaseId!).state, 'ended');
      assert.equal(c.activeLeases.length, 2, 'kept leases stay tracked for releaseAll');
    } finally {
      await slow.fake.close();
    }
  });

  it('releases the lease when the wait fails for a reason that will not pass', async () => {
    const slow = await setup({ timings: { queueMs: 0, provisionMs: 2000 } });
    try {
      slow.fake.inject({ method: 'GET', path: /^\/v1\/leases\/lse-/, status: 401, body: { error: 'unknown API key' } });
      const error = await rejectsWith(slow.client().leases.create({ template: 'real-android' }), 'UNAUTHORIZED');
      assert.equal(slow.fake.lease(error.details.leaseId!).state, 'ended');
    } finally {
      await slow.fake.close();
    }
  });

  it('returns at once with wait: false', async () => {
    const lease = await client().leases.create({ template: 'real-android', wait: false });
    assert.ok(['queued', 'provisioning'].includes(lease.state));
    assert.equal(lease.view.token, undefined);
  });

  it('leases an iOS Simulator directly: a macOS lease whose Simulator is booted when it is ready', async () => {
    const lease = await client().leases.create({ template: 'ios-simulator', osVersion: '18.4', device: 'iPhone 16' });
    assert.equal(lease.template, 'macos-sequoia-xcode-16');
    assert.equal(lease.kind, 'macos');
    assert.equal(lease.view.simulator?.os_version, '18.4');
    assert.equal(lease.view.simulator?.device, 'iPhone 16');
    assert.ok(lease.view.simulator?.udid);
    const shot = await lease.look({ target: 'simulator' });
    assert.ok(shot.width > 0);
    await lease.release();
    await rejectsWith(client().leases.create({ template: 'ios-simulator', osVersion: '12.0' }), 'INVALID_ARGUMENT');
    assert.ok((await client().templates()).templates.includes('ios-simulator'));
  });

  it('waits past the client timeout for Simulator calls, which wait for a boot still running', async () => {
    const lease = await client({ timeoutMs: 300 }).leases.create({ template: 'ios-simulator', osVersion: '18.4', device: 'iPhone 16' });
    for (const path of ['/sim/openurl', '/sim/launch', '/sim/screenshot']) fake.inject({ path: `/v1/leases/${lease.id}/toolbox${path}`, delayMs: 600 });
    await lease.simulator.openUrl('https://example.com');
    (fake.machine(lease.id) as LnrcMachine).installed.add('com.apple.mobilesafari');
    await lease.simulator.launch('com.apple.mobilesafari');
    assert.ok((await lease.look({ target: 'simulator', tree: false })).width > 0);
  });

  it("looks at a leased simulator's landscape screen (an unfolded iPhone Duo) at its own shape", async () => {
    const lease = await client().leases.create({ template: 'ios-simulator', osVersion: '18.4', device: 'iPhone 16' });
    (fake.machine(lease.id) as LnrcMachine).simulatorScreen = { width: 951, height: 669, pixelsPerPoint: 2 };
    const shot = await lease.look({ target: 'simulator', tree: false });
    assert.equal(shot.width, 1024);
    assert.deepEqual(machineCalls(fake, lease.id, '/sim/screenshot').map((call) => call.query), ['max_width=471', 'max_width=1024']);
    (fake.machine(lease.id) as LnrcMachine).simulatorScreen = { width: 466, height: 678, pixelsPerPoint: 3 };
    assert.equal((await lease.look({ target: 'simulator', tree: false })).width, 471);
    assert.equal(machineCalls(fake, lease.id, '/sim/screenshot').length, 3);
    await lease.release();
  });

  it('sends the client and reads it back on the lease view', async () => {
    const sent = { ide: 'claude-code', ide_version: '2.1.3', user_agent: 'claude-code/2.1.3', os: 'darwin', arch: 'arm64' };
    const lease = await client().leases.create({ template: 'ubuntu', client: sent, wait: false });
    assert.deepEqual(lease.view.client, sent);
    assert.deepEqual((await client().leases.get(lease.id)).view.client, sent);
  });

  it('sends name and device_logs and reads them back on the lease view', async () => {
    const lease = await client().leases.create({ template: 'android-emulator', name: '  checkout flow  ', deviceLogs: true, wait: false });
    assert.equal(lease.view.name, 'checkout flow');
    assert.equal(lease.view.device_logs, true);
    const plain = await client().leases.create({ template: 'android-emulator', wait: false });
    assert.equal(plain.view.name, undefined);
    assert.equal(plain.view.device_logs, undefined);
  });

  it('refuses device logs on a desktop and a name over 128 characters', async () => {
    const desktop = await rejectsWith(client().leases.create({ template: 'ubuntu', deviceLogs: true }), 'INVALID_ARGUMENT');
    assert.match(desktop.message, /device_logs is for real devices and emulators/);
    await rejectsWith(client().leases.create({ template: 'ubuntu', name: 'x'.repeat(129) }), 'INVALID_ARGUMENT');
  });

  it('returns a provisioning lease when the wait deadline passes, then waits on', async () => {
    const slow = await setup({ timings: { queueMs: 0, provisionMs: 1500 } });
    try {
      const started = Date.now();
      const lease = await slow.client().leases.create({ template: 'macos-sequoia-xcode-16', waitTimeoutMs: 300 });
      assert.equal(lease.state, 'provisioning');
      assert.ok(Date.now() - started < 1200, 'the wait is bounded');
      await lease.waitUntilReady({ timeoutMs: 5000 });
      assert.equal(lease.state, 'ready');
    } finally {
      await slow.fake.close();
    }
  });

  it('throws LEASE_FAILED with the reason when setup fails', async () => {
    const failing = await setup({ failures: { 'real-ios': 'no_capacity' } });
    try {
      const error = await rejectsWith(failing.client().leases.create({ template: 'real-ios' }), 'LEASE_FAILED');
      assert.equal(error.details.releaseReason, 'no_capacity');
      assert.match(error.message, /no free machine/);
    } finally {
      await failing.fake.close();
    }
  });

  it('rejects an unknown template with INVALID_ARGUMENT', async () => {
    await rejectsWith(client().leases.create({ template: 'windows-11' }), 'INVALID_ARGUMENT');
  });
});

describe('retries', () => {
  it('retries the lease API on 503 LEASE_RECOVERING and 429 with Retry-After', async () => {
    const lease = await client().leases.create({ template: 'ubuntu' });
    fake.inject({ path: `/v1/leases/${lease.id}`, status: 503, body: { error: 'recovering', code: 'LEASE_RECOVERING' }, headers: { 'retry-after': '0' }, times: 2 });
    fake.inject({ path: '/v1/templates', status: 429, body: { error: 'too many' }, headers: { 'retry-after': '0' } });
    assert.equal((await lease.refresh()).state, 'ready');
    assert.ok((await client().templates()).templates.length > 0);
  });

  it('retries a toolbox call while the phone recovers, and reports it when it does not end', async () => {
    const phone = await client().leases.create({ template: 'real-android' });
    fake.inject({ path: `/v1/leases/${phone.id}/toolbox/screen`, status: 503, body: { error: 'recovering', code: 'LEASE_RECOVERING' }, headers: { 'retry-after': '0' }, times: 2 });
    assert.deepEqual(await phone.screen.size(), { width: 1080, height: 2340 });

    fake.setRecovering(phone.id, 60_000);
    const error = await rejectsWith(phone.screen.size(), 'LEASE_RECOVERING');
    assert.equal(error.status, 503);
    assert.match(error.nextStep, /retry/);
    assert.equal(error.details.retryAfterSeconds, 0);
  });

  it('retries a read whose body is cut off mid-download', async () => {
    const lease = await client().leases.create({ template: 'ubuntu' });
    const gets = () => fake.requests.filter((request) => request.method === 'GET' && request.path === `/v1/leases/${lease.id}`).length;
    const before = gets();
    fake.inject({ method: 'GET', path: `/v1/leases/${lease.id}`, drop: 'mid_body' });
    assert.equal((await lease.refresh()).state, 'ready');
    assert.equal(gets() - before, 2);
  });

  it('reports a timeout while the body downloads as TIMEOUT', async () => {
    fake.inject({ path: '/v1/templates', stallBodyMs: 1000 });
    const error = await rejectsWith(client({ timeoutMs: 300 }).templates(), 'TIMEOUT');
    assert.match(error.message, /list templates/);
  });

  it('waits past the limit of Node\'s fetch on a call allowed longer than it', async () => {
    const key = Symbol.for('undici.globalDispatcher.1');
    const globals = globalThis as unknown as Record<symbol, { constructor: new (options: object) => any }>;
    const lease = await client().leases.create({ template: 'ubuntu' });
    const standard = globals[key]!;
    globals[key] = new standard.constructor({ headersTimeout: 500 });
    try {
      const path = `/v1/leases/${lease.id}/toolbox/exec`;
      fake.inject({ path, delayMs: 3000 });
      await rejectsWith(lease.process.exec('echo short', { timeoutSeconds: 60 }), 'NETWORK');
      fake.inject({ path, delayMs: 3000 });
      assert.equal((await lease.process.exec('echo long', { timeoutSeconds: 400 })).exit_code, 0);
    } finally {
      globals[key] = standard;
    }
  });

  it('does not resend exec whose body is cut off', async () => {
    const lease = await client().leases.create({ template: 'ubuntu' });
    fake.inject({ path: `/v1/leases/${lease.id}/toolbox/exec`, drop: 'mid_body' });
    await rejectsWith(lease.process.exec('echo once'), 'NETWORK');
    assert.equal(fake.machine(lease.id).calls.filter((call) => call.path === '/exec').length, 1);
  });

  it('keeps waiting through a lease read cut off mid-body', async () => {
    const slow = await setup({ timings: { queueMs: 0, provisionMs: 300 } });
    try {
      slow.fake.inject({ method: 'GET', path: /^\/v1\/leases\/lse-/, drop: 'mid_body' });
      const lease = await slow.client().leases.create({ template: 'real-android' });
      assert.equal(lease.state, 'ready');
      assert.equal(slow.fake.lease(lease.id).state, 'ready');
    } finally {
      await slow.fake.close();
    }
  });

  it('does not resend exec after a lost response', async () => {
    const lease = await client().leases.create({ template: 'ubuntu' });
    fake.inject({ path: `/v1/leases/${lease.id}/toolbox/exec`, drop: 'after' });
    await rejectsWith(lease.process.exec('echo once'), 'NETWORK');
    assert.equal(fake.machine(lease.id).calls.filter((call) => call.path === '/exec').length, 1);
  });
});

describe('lifecycle', () => {
  it('gets, lists, extends and releases', async () => {
    const c = client();
    const lease = await c.leases.create({ template: 'ubuntu', ttlSeconds: 600 });
    assert.equal((await c.leases.get(lease.id)).id, lease.id);
    const page = await c.leases.list();
    assert.ok(page.leases.some((item) => item.id === lease.id));
    const before = lease.expiresAt!.getTime();
    await lease.extend(300);
    assert.equal(lease.expiresAt!.getTime() - before, 300_000);
    assert.ok(lease.view.token, 'extend keeps the token');
    await lease.release();
    assert.equal(lease.state, 'ended');
    assert.equal(lease.releaseReason, 'user');
    assert.equal(c.activeLeases.length, 0);
    const error = await rejectsWith(lease.screen.size(), 'LEASE_ENDED');
    assert.equal(error.details.releaseReason, 'user');
  });

  it('names expiry and idle as the reason on the next call', async () => {
    const expiring = await client().leases.create({ template: 'android-emulator' });
    fake.expire(expiring.id);
    const expired = await rejectsWith(expiring.input.tap(10, 10), 'LEASE_ENDED');
    assert.equal(expired.details.releaseReason, 'expired');
    assert.match(expired.nextStep, /extend/);

    const unswept = await setup({ timings: { queueMs: 0, provisionMs: 10, sweepMs: 15_000 } });
    try {
      const lease = await unswept.client().leases.create({ template: 'ubuntu' });
      unswept.fake.expire(lease.id);
      assert.equal((await unswept.client().leases.get(lease.id)).state, 'ready', 'GET still says ready before the sweep');
      const started = Date.now();
      const error = await rejectsWith(lease.screen.size(), 'LEASE_ENDED');
      assert.equal(error.details.releaseReason, 'expired');
      assert.ok(Date.now() - started < 1000, 'no retrying an expired lease');
    } finally {
      await unswept.fake.close();
    }

    const idle = await client().leases.create({ template: 'ubuntu', idleTimeoutSeconds: 120 });
    fake.advance(121_000);
    const idled = await rejectsWith(idle.screen.screenshot(), 'LEASE_ENDED');
    assert.equal(idled.details.releaseReason, 'idle');
  });

  it('refuses extend on a lease that is not ready', async () => {
    const lease = await client().leases.create({ template: 'ubuntu', wait: false });
    await rejectsWith(lease.extend(60), 'CONFLICT');
  });

  it('releases on async dispose, and releaseAll releases what is left', async () => {
    const c = client();
    const disposed = await c.leases.create({ template: 'ubuntu' });
    await disposed[Symbol.asyncDispose]();
    assert.equal(fake.lease(disposed.id).state, 'ended');
    const left = await c.leases.create({ template: 'android-emulator' });
    assert.equal(c.activeLeases.length, 1);
    await c.releaseAll();
    assert.equal(fake.lease(left.id).state, 'ended');
  });

  it('installs and removes the release-on-exit hook', () => {
    const c = client();
    const before = process.listenerCount('SIGTERM');
    const remove = c.releaseOnExit();
    assert.equal(process.listenerCount('SIGTERM'), before + 1);
    remove();
    assert.equal(process.listenerCount('SIGTERM'), before);
  });
});

describe('metrics', () => {
  it("reads a lease's minutes, complete once it has ended", async () => {
    const lease = await client().leases.create({ template: 'ubuntu' });
    const open = await client().leases.metrics(lease.id);
    assert.equal(open.lease_id, lease.id);
    assert.equal(open.interval_seconds, 60);
    assert.equal(open.complete, false);
    assert.equal(open.minutes.length, 1);
    assert.equal(open.minutes[0]!.net_source, 'interface');
    await lease.release();
    assert.equal((await client().leases.metrics(lease.id, { from: open.minutes[0]!.minute })).complete, true);
  });

  it("answers NOT_FOUND for a lease that isn't the caller's", async () => {
    await rejectsWith(client().leases.metrics('lse-desktop-linux-01JDQ8Z3K4M9X2R7T5VBN6PQ8W'), 'NOT_FOUND');
  });
});

describe('device logs', () => {
  it('reads the live log from an offset, then the kept copy once the lease ends', async () => {
    const lease = await client().leases.create({ template: 'real-android', deviceLogs: true });
    fake.appendDeviceLogs(lease.id, 'line one\n');
    const first = await client().leases.deviceLogs(lease.id);
    assert.deepEqual({ ...first, data: Buffer.from(first.data).toString() }, { text: 'line one\n', data: 'line one\n', nextOffset: 9, size: 9 });
    fake.appendDeviceLogs(lease.id, 'line two\n');
    const second = await lease.deviceLogs({ offset: first.nextOffset });
    assert.deepEqual([second.text, second.nextOffset, second.size], ['line two\n', 18, 18]);
    const past = await lease.deviceLogs({ offset: 100 });
    assert.deepEqual([past.text, past.data.length, past.nextOffset, past.size], ['', 0, 18, 18]);
    assert.equal((await rejectsWith(client().leases.endedDeviceLogs(lease.id), 'CONFLICT')).status, 409);
    await lease.release();
    assert.equal(await client().leases.endedDeviceLogs(lease.id), 'line one\nline two\n');
  });

  it('pages a log longer than one answer: nextOffset is offset plus the bytes read, size the whole log', async () => {
    const paged = await setup({ deviceLogPageBytes: 4 });
    try {
      const lease = await paged.client().leases.create({ template: 'android-emulator', deviceLogs: true });
      paged.fake.appendDeviceLogs(lease.id, '0123456789');
      const first = await lease.deviceLogs();
      assert.deepEqual([first.text, first.nextOffset, first.size], ['0123', 4, 10]);
      let text = first.text;
      for (let page = first; page.nextOffset < page.size; ) {
        page = await lease.deviceLogs({ offset: page.nextOffset });
        text += page.text;
      }
      assert.equal(text, '0123456789');
    } finally {
      await paged.fake.close();
    }
  });

  it('keeps a UTF-8 character split by a read for the next read', async () => {
    const lease = await client().leases.create({ template: 'android-emulator', deviceLogs: true });
    fake.appendDeviceLogs(lease.id, 'caf\u00e9');
    const data = Buffer.from('caf\u00e9');
    fake.inject({ path: `/v1/leases/${lease.id}/toolbox/device-logs`, status: 200, body: data.subarray(0, 4) as unknown as object, headers: { 'content-type': 'text/plain', 'x-log-size': '4' } });
    const split = await lease.deviceLogs();
    assert.deepEqual([split.text, split.data.length, split.nextOffset, split.size], ['caf', 3, 3, 4]);
    const rest = await lease.deviceLogs({ offset: split.nextOffset });
    assert.deepEqual([rest.text, rest.nextOffset, rest.size], ['\u00e9', 5, 5]);
  });

  it('answers NOT_FOUND with a hint when the lease did not ask for logs, and UNSUPPORTED_ON_MACHINE on a desktop', async () => {
    const plain = await client().leases.create({ template: 'android-emulator' });
    const missing = await rejectsWith(plain.deviceLogs(), 'NOT_FOUND');
    assert.match(missing.nextStep, /deviceLogs: true/);
    await plain.release();
    await rejectsWith(client().leases.endedDeviceLogs(plain.id), 'NOT_FOUND');
    const desktop = await client().leases.create({ template: 'ubuntu' });
    await rejectsWith(desktop.deviceLogs(), 'UNSUPPORTED_ON_MACHINE');
  });
});

describe('recording', () => {
  it('starts, stops and keeps a recording and lists it on the lease', async () => {
    const lease = await client().leases.create({ template: 'ubuntu' });
    const started = await lease.startRecording();
    assert.equal(started.view, 'screen');
    assert.equal((await rejectsWith(lease.startRecording(), 'RECORDING_IN_PROGRESS')).status, 409);
    const recording = await lease.stopRecording();
    assert.match(recording.name, /^recording-\d{8}T\d{6}Z\.mp4$/);
    assert.equal(recording.url, `${fake.url}/v1/leases/${lease.id}/recordings/${recording.name}`);
    assert.deepEqual((await lease.refresh()).view.recordings, [recording]);
    await rejectsWith(lease.stopRecording(), 'RECORDING_NOT_FOUND');
    const alice = fake.credentials('alice');
    const authorization = `Basic ${Buffer.from(`${alice.username}:${alice.accessKey}`).toString('base64')}`;
    const video = await fetch(recording.url, { headers: { authorization } });
    assert.deepEqual([video.status, video.headers.get('content-type'), (await video.arrayBuffer()).byteLength], [200, 'video/mp4', recording.size_bytes]);
    const missing = await fetch(recording.url.replace(/\d{6}Z/, '000000Z'), { headers: { authorization } });
    assert.equal(missing.status, 404);
  });

  it("keeps a recording still running when the lease ends, and records a macOS lease's simulator", async () => {
    const mac = await client().leases.create({ template: 'macos-sequoia-xcode-16' });
    assert.equal((await mac.startRecording({ view: 'simulator' })).view, 'simulator');
    await mac.release();
    assert.equal((await mac.refresh()).view.recordings?.length, 1);
  });

  it("records a real phone's screen and refuses a simulator view off macOS before sending", async () => {
    const phone = await client().leases.create({ template: 'real-android' });
    await rejectsWith(phone.startRecording({ view: 'simulator' }), 'UNSUPPORTED_ON_MACHINE');
    assert.equal((await phone.startRecording()).view, 'screen');
    const recording = await phone.stopRecording();
    assert.deepEqual((await phone.refresh()).view.recordings, [recording]);
    const iphone = await client().leases.create({ template: 'real-ios' });
    assert.equal((await iphone.startRecording()).view, 'screen');
    await iphone.release();
    assert.equal((await iphone.refresh()).view.recordings?.length, 1);
    const emulator = await client().leases.create({ template: 'android-emulator' });
    await rejectsWith(emulator.startRecording({ view: 'simulator' }), 'UNSUPPORTED_ON_MACHINE');
    assert.equal((await emulator.startRecording()).view, 'screen');
  });
});

describe('activity', () => {
  it('reads the live log, then only what was added since, with typed text as its length, on a desktop and a real device', async () => {
    for (const template of ['ubuntu', 'real-android']) {
      const lease = await client().leases.create({ template });
      if (template === 'ubuntu') await lease.process.exec('echo hi');
      await lease.input.type('secret words');
      const first = await lease.activity();
      assert.ok(first.entries.length >= 1 && first.nextOffset === first.size, `${template}: ${JSON.stringify(first)}`);
      const typed = first.entries.at(-1)!;
      assert.equal(typed.detail?.text, undefined, 'typed text is never in the log');
      assert.equal(typed.detail?.text_length, 'secret words'.length);
      await lease.screen.screenshot();
      const next = await lease.activity({ offset: first.nextOffset });
      assert.deepEqual(next.entries.map((entry) => entry.method + ' ' + entry.path), ['GET /screenshot'], template);
      assert.equal(next.nextOffset, next.size);
    }
  });
});
