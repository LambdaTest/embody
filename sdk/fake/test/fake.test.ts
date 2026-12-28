import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { startFake, type Fake } from '../src/index.ts';

let fake: Fake;
let basic: string;

before(async () => {
  fake = await startFake({
    timings: { queueMs: 20, provisionMs: 60 },
    recoveringRetryAfter: '0',
    allowHttpClientMetadata: true,
    resourceServers: [
      { id: 'fake-mcp', secret: 'fake-mcp-secret', resource: 'http://127.0.0.1:9999/mcp' },
      { id: 'other-mcp', secret: 'other-secret', resource: 'http://127.0.0.1:9998/mcp' },
    ],
  });
  const alice = fake.credentials('alice');
  basic = 'Basic ' + Buffer.from(`${alice.username}:${alice.accessKey}`).toString('base64');
});

after(() => fake.close());

async function call(method: string, path: string, init: { auth?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...init.headers };
  if (init.auth !== '') headers.authorization = init.auth ?? basic;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(fake.url + path, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  const text = await response.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: response.status, headers: response.headers, json };
}

async function readyLease(template: string) {
  const created = await call('POST', '/v1/leases', { body: { template } });
  assert.equal(created.status, 202);
  const ready = await call('GET', `/v1/leases/${created.json.id}?wait=5`);
  assert.equal(ready.json.state, 'ready');
  return ready.json;
}

describe('lease API', () => {
  it('lists the catalog, empty for an account that may not lease', async () => {
    const alice = await call('GET', '/v1/templates');
    assert.deepEqual(alice.json.templates, ['macos-sequoia-xcode-16', 'ios-simulator', 'android-emulator', 'real-android', 'real-ios', 'ubuntu']);
    assert.deepEqual(alice.json.versions['ios-simulator'], ['26.0', '18.4']);
    const bob = fake.credentials('bob');
    const empty = await call('GET', '/v1/templates', { auth: 'Bearer ' + Buffer.from(`${bob.username}:${bob.accessKey}`).toString('base64') });
    assert.deepEqual(empty.json.templates, []);
  });

  it('refuses missing, wrong and OAuth credentials, accepts a scoped agent key', async () => {
    assert.equal((await call('GET', '/v1/leases', { auth: '' })).status, 401);
    assert.equal((await call('GET', '/v1/leases', { auth: 'Basic ' + Buffer.from('alice:wrong').toString('base64') })).status, 401);
    const oauthLike = await call('GET', '/v1/leases', { auth: 'Bearer fat_notforthisapi' });
    assert.equal(oauthLike.status, 401);
    assert.match(oauthLike.json.next_step, /base64/);
    assert.equal((await call('GET', '/v1/leases', { auth: 'Bearer ' + fake.agentKey('alice') })).status, 200);
  });

  it('moves queued → provisioning → ready and mints a lease token', async () => {
    const created = await call('POST', '/v1/leases', { body: { template: 'android-emulator' } });
    assert.equal(created.json.state, 'queued');
    assert.match(created.json.id, /^lse-virt-android-[0-9A-Z]{26}$/);
    assert.equal(created.json.os_version, '15');
    const ready = await call('GET', `/v1/leases/${created.json.id}?wait=5`);
    assert.equal(ready.json.state, 'ready');
    assert.match(ready.json.token, /^ltl_/);
    assert.equal(ready.json.toolbox_url, `${fake.url}/v1/leases/${created.json.id}/toolbox`);
    const listed = await call('GET', '/v1/leases');
    assert.equal(listed.json.leases.find((lease: any) => lease.id === created.json.id).token, undefined);
  });

  it('returns the same lease for a repeated Idempotency-Key, whatever the body, like the real service', async () => {
    const headers = { 'idempotency-key': 'key-' + randomBytes(4).toString('hex') };
    const first = await call('POST', '/v1/leases', { body: { template: 'ubuntu' }, headers });
    const second = await call('POST', '/v1/leases', { body: { template: 'ubuntu' }, headers });
    assert.equal(second.json.id, first.json.id);
    const different = await call('POST', '/v1/leases', { body: { template: 'ubuntu', ttl_seconds: 600 }, headers });
    assert.equal(different.status, 202);
    assert.equal(different.json.id, first.json.id);
  });

  it('refuses a reused key with another body when the proposed mismatch check is on', async () => {
    const strict = await startFake({ idempotencyMismatch: true });
    try {
      const alice = strict.credentials();
      const auth = 'Basic ' + Buffer.from(`${alice.username}:${alice.accessKey}`).toString('base64');
      const post = (body: object) => fetch(strict.url + '/v1/leases', { method: 'POST', headers: { authorization: auth, 'idempotency-key': 'k1' }, body: JSON.stringify(body) });
      assert.equal((await post({ template: 'ubuntu' })).status, 202);
      const mismatch = await post({ template: 'ubuntu', ttl_seconds: 600 });
      assert.equal(mismatch.status, 409);
      assert.equal(((await mismatch.json()) as any).code, 'IDEMPOTENCY_MISMATCH');
    } finally {
      await strict.close();
    }
  });

  it('keeps an expired lease ready until the sweeper runs, while the proxy already refuses it', async () => {
    const swept = await startFake({ timings: { queueMs: 0, provisionMs: 10, sweepMs: 15_000 } });
    try {
      const alice = swept.credentials();
      const auth = 'Basic ' + Buffer.from(`${alice.username}:${alice.accessKey}`).toString('base64');
      const created = (await (await fetch(swept.url + '/v1/leases', { method: 'POST', headers: { authorization: auth }, body: JSON.stringify({ template: 'ubuntu' }) })).json()) as any;
      await fetch(`${swept.url}/v1/leases/${created.id}?wait=2`, { headers: { authorization: auth } });
      swept.expire(created.id);
      const read = (await (await fetch(`${swept.url}/v1/leases/${created.id}`, { headers: { authorization: auth } })).json()) as any;
      assert.equal(read.state, 'ready');
      const screen = await fetch(`${swept.url}/v1/leases/${created.id}/toolbox/screen`, { headers: { authorization: auth } });
      assert.equal(screen.status, 409);
      assert.equal(((await screen.json()) as any).error, 'lease has expired');
      swept.advance(15_001);
      const ended = (await (await fetch(`${swept.url}/v1/leases/${created.id}`, { headers: { authorization: auth } })).json()) as any;
      assert.equal(ended.release_reason, 'expired');
    } finally {
      await swept.close();
    }
  });

  it('extends up to the maximum and ends with a reason', async () => {
    const lease = await readyLease('ubuntu');
    const extended = await call('POST', `/v1/leases/${lease.id}/extend`, { body: { seconds: 999999 } });
    assert.equal(extended.status, 200);
    assert.ok(extended.json.seconds_left <= 21600 && extended.json.seconds_left > 21200);
    fake.expire(lease.id);
    const ended = await call('GET', `/v1/leases/${lease.id}`);
    assert.equal(ended.json.state, 'ended');
    assert.equal(ended.json.release_reason, 'expired');
    assert.equal((await call('POST', `/v1/leases/${lease.id}/extend`, { body: { seconds: 60 } })).status, 409);
  });

  it('ends an idle lease when the clock passes its idle timeout', async () => {
    const lease = await readyLease('ubuntu');
    fake.advance(601_000);
    const ended = await call('GET', `/v1/leases/${lease.id}`);
    assert.equal(ended.json.release_reason, 'idle');
  });

  it('fails a lease whose setup fails', async () => {
    const failing = await startFake({ timings: { queueMs: 0, provisionMs: 10 }, failures: { 'real-ios': 'no_capacity' } });
    try {
      const alice = failing.credentials();
      const auth = 'Basic ' + Buffer.from(`${alice.username}:${alice.accessKey}`).toString('base64');
      const created = await fetch(failing.url + '/v1/leases', { method: 'POST', headers: { authorization: auth }, body: JSON.stringify({ template: 'real-ios' }) });
      const id = ((await created.json()) as any).id;
      const read = (await (await fetch(`${failing.url}/v1/leases/${id}?wait=2`, { headers: { authorization: auth } })).json()) as any;
      assert.equal(read.state, 'failed');
      assert.equal(read.release_reason, 'no_capacity');
      assert.ok(read.failure_reason);
    } finally {
      await failing.close();
    }
  });
});

describe('proxy and toolboxes', () => {
  it('forwards with the lease token and strips the caller credential', async () => {
    const lease = await readyLease('macos-sequoia-xcode-16');
    const result = await call('POST', `/v1/leases/${lease.id}/toolbox/exec`, { auth: `Bearer ${lease.token}`, body: { command: 'echo hi' } });
    assert.equal(result.status, 200);
    assert.equal(result.json.stdout, 'hi\n');
    const otherLease = await readyLease('ubuntu');
    assert.equal((await call('GET', `/v1/leases/${otherLease.id}/toolbox/screen`, { auth: `Bearer ${lease.token}` })).status, 401);
  });

  it('answers 409 from LNRC before prepare', async () => {
    const slow = await startFake({ timings: { queueMs: 0, provisionMs: 10, prepareDelayMs: 60_000 } });
    try {
      const alice = slow.credentials();
      const auth = 'Basic ' + Buffer.from(`${alice.username}:${alice.accessKey}`).toString('base64');
      const created = (await (await fetch(slow.url + '/v1/leases', { method: 'POST', headers: { authorization: auth }, body: JSON.stringify({ template: 'ubuntu' }) })).json()) as any;
      await fetch(`${slow.url}/v1/leases/${created.id}?wait=2`, { headers: { authorization: auth } });
      const screen = await fetch(`${slow.url}/v1/leases/${created.id}/toolbox/screen`, { headers: { authorization: auth } });
      assert.equal(screen.status, 409);
      assert.match(((await screen.json()) as any).error, /must be prepared first/);
    } finally {
      await slow.close();
    }
  });

  it('speaks each dialect', async () => {
    const desktop = await readyLease('ubuntu');
    assert.equal((await call('POST', `/v1/leases/${desktop.id}/toolbox/input`, { body: { action: 'tap', x: 1, y: 1 } })).status, 400);
    assert.equal((await call('POST', `/v1/leases/${desktop.id}/toolbox/input`, { body: { action: 'click', x: 1, y: 1 } })).status, 200);

    const mac = await readyLease('macos-sequoia-xcode-16');
    assert.equal((await call('GET', `/v1/leases/${mac.id}/toolbox/sim/ui`)).json.error, 'no simulator is booted');
    assert.equal((await call('POST', `/v1/leases/${mac.id}/toolbox/sim/boot`, { body: {} })).status, 200);
    const simUI = await call('GET', `/v1/leases/${mac.id}/toolbox/sim/ui`);
    assert.deepEqual(simUI.json[3], { label: 'General', id: 'com.apple.settings.general', class: 'Button', clickable: true, editable: false, x: 201, y: 406, bounds: '[16,380][386,433]' });

    const emulator = await readyLease('android-emulator');
    const ui = await call('GET', `/v1/leases/${emulator.id}/toolbox/android/ui`);
    assert.equal(ui.json[3].bounds, '[80,1100][1000,1260]');
    const doubleTap = await call('POST', `/v1/leases/${emulator.id}/toolbox/input`, { body: { action: 'double_click', x: 1, y: 1 } });
    assert.match(doubleTap.json.error, /double tap is not supported/);

    const phone = await readyLease('real-android');
    const bad = await call('POST', `/v1/leases/${phone.id}/toolbox/input`, { body: { action: 'click', x: 1, y: 1 } });
    assert.deepEqual(bad.json, { error: { code: 'INVALID_ARGS', message: 'unknown action "click"' } });
    const snapshot = await call('GET', `/v1/leases/${phone.id}/toolbox/ui/snapshot?image=jpeg`);
    assert.equal(snapshot.json.refs[1].ref, '@e2');
    assert.ok(snapshot.json.image_b64.startsWith('/9j/'));
    assert.equal((await call('POST', `/v1/leases/${phone.id}/toolbox/exec`, { body: { command: 'true' } })).status, 404);

    const iphone = await readyLease('real-ios');
    const iosUI = await call('GET', `/v1/leases/${iphone.id}/toolbox/ui/snapshot`);
    assert.equal(iosUI.status, 501);
    assert.equal(iosUI.json.error.code, 'UNSUPPORTED');
  });

  it('answers 503 LEASE_RECOVERING while a phone recovers', async () => {
    const phone = await readyLease('real-android');
    fake.setRecovering(phone.id, 60_000);
    const recovering = await call('GET', `/v1/leases/${phone.id}/toolbox/screen`);
    assert.equal(recovering.status, 503);
    assert.equal(recovering.json.code, 'LEASE_RECOVERING');
    assert.equal(recovering.headers.get('retry-after'), '0');
    fake.advance(60_001);
    assert.equal((await call('GET', `/v1/leases/${phone.id}/toolbox/screen`)).status, 200);
  });
});

describe('OAuth', () => {
  it('runs authorization code with PKCE and introspects to a lease credential', async () => {
    const metadata = (await (await fetch(fake.url + '/.well-known/oauth-authorization-server')).json()) as any;
    assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const redirect = 'http://127.0.0.1:53111/callback';
    const authorize = new URL(metadata.authorization_endpoint);
    Object.entries({
      response_type: 'code',
      client_id: 'lt-agent-dev',
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      resource: 'http://127.0.0.1:9999/mcp',
    }).forEach(([key, value]) => authorize.searchParams.set(key, value));
    const approved = await fetch(authorize, { redirect: 'manual' });
    assert.equal(approved.status, 302);
    const back = new URL(approved.headers.get('location')!);
    assert.equal(back.searchParams.get('state'), 'xyz');
    const code = back.searchParams.get('code')!;

    const form = (fields: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
    const wrong = await fetch(metadata.token_endpoint, form({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: 'lt-agent-dev', code_verifier: 'nope' }));
    assert.equal(wrong.status, 400);
    assert.match(((await wrong.json()) as any).error_description, /RFC 7636/);

    const approvedAgain = await fetch(authorize, { redirect: 'manual' });
    const code2 = new URL(approvedAgain.headers.get('location')!).searchParams.get('code')!;
    const token = (await (await fetch(metadata.token_endpoint, form({ grant_type: 'authorization_code', code: code2, redirect_uri: redirect, client_id: 'lt-agent-dev', code_verifier: verifier }))).json()) as any;
    assert.match(token.access_token, /^fat_/);

    const introspect = (token: string) =>
      fetch(metadata.introspection_endpoint, {
        method: 'POST',
        headers: { authorization: 'Basic ' + Buffer.from('fake-mcp:fake-mcp-secret').toString('base64'), 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString(),
      }).then((response) => response.json() as Promise<any>);
    const active = await introspect(token.access_token);
    assert.equal(active.active, true);
    assert.equal(active.aud, 'http://127.0.0.1:9999/mcp');
    assert.equal(active.username, 'alice');
    assert.equal((await call('GET', '/v1/leases', { auth: `Bearer ${active.lease_credential.token}` })).status, 200);
    assert.equal((await call('GET', '/v1/leases', { auth: `Bearer ${token.access_token}` })).status, 401);
    assert.deepEqual(await introspect('fat_unknown'), { active: false });

    const otherServer = await fetch(metadata.introspection_endpoint, {
      method: 'POST',
      headers: { authorization: 'Basic ' + Buffer.from('other-mcp:other-secret').toString('base64'), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: token.access_token }).toString(),
    });
    assert.deepEqual(await otherServer.json(), { active: false }, 'a token for one resource is inactive to another');

    authorize.searchParams.set('resource', 'http://127.0.0.1:1/unregistered');
    const unregistered = new URL((await fetch(authorize, { redirect: 'manual' })).headers.get('location')!);
    assert.equal(unregistered.searchParams.get('error'), 'invalid_target');

    fake.oauth.revokeAll();
    assert.deepEqual(await introspect(token.access_token), { active: false });
    assert.equal((await call('GET', '/v1/leases', { auth: `Bearer ${active.lease_credential.token}` })).status, 401, 'revoking also revokes the minted lease credential');
  });

  it('enforces RFC 7636 shapes and an exact redirect_uri', async () => {
    const authorize = new URL(`${fake.url}/oauth/authorize`);
    const base = { response_type: 'code', client_id: 'lt-agent-dev', redirect_uri: 'http://127.0.0.1:5000/callback', code_challenge_method: 'S256', resource: 'http://127.0.0.1:9999/mcp' };
    Object.entries({ ...base, code_challenge: 'abc' }).forEach(([key, value]) => authorize.searchParams.set(key, value));
    const short = new URL((await fetch(authorize, { redirect: 'manual' })).headers.get('location')!);
    assert.equal(short.searchParams.get('error'), 'invalid_request');
    authorize.searchParams.set('code_challenge', createHash('sha256').update('x'.repeat(43)).digest('base64url'));
    authorize.searchParams.set('redirect_uri', 'http://127.0.0.1:5000/callback?next=evil');
    assert.equal((await fetch(authorize, { redirect: 'manual' })).status, 400);
  });

  it('accepts a client ID metadata document', async () => {
    const documents = createServer((request, response) => {
      const clientId = `http://127.0.0.1:${(documents.address() as AddressInfo).port}/client.json`;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ client_id: clientId, client_name: 'Doc client', redirect_uris: ['http://127.0.0.1/callback'] }));
    });
    await new Promise<void>((resolve) => documents.listen(0, '127.0.0.1', resolve));
    try {
      const clientId = `http://127.0.0.1:${(documents.address() as AddressInfo).port}/client.json`;
      const authorize = new URL(`${fake.url}/oauth/authorize`);
      const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
      Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: 'http://127.0.0.1:40000/callback', code_challenge: challenge, code_challenge_method: 'S256', resource: 'http://127.0.0.1:9999/mcp' })
        .forEach(([key, value]) => authorize.searchParams.set(key, value));
      const approved = await fetch(authorize, { redirect: 'manual' });
      assert.equal(approved.status, 302);
      assert.ok(new URL(approved.headers.get('location')!).searchParams.get('code'));
      const strict = await startFake();
      try {
        const https = new URL(`${strict.url}/oauth/authorize`);
        authorize.searchParams.forEach((value, key) => https.searchParams.set(key, value));
        https.searchParams.set('resource', 'http://127.0.0.1:8791/mcp');
        assert.equal((await fetch(https, { redirect: 'manual' })).status, 400, 'client metadata documents need https by default');
      } finally {
        await strict.close();
      }
      authorize.searchParams.set('redirect_uri', 'http://evil.example/callback');
      assert.equal((await fetch(authorize, { redirect: 'manual' })).status, 400);
      authorize.searchParams.set('redirect_uri', 'http://127.0.0.1/callback');
      authorize.searchParams.delete('code_challenge');
      const noPkce = new URL((await fetch(authorize, { redirect: 'manual' })).headers.get('location')!);
      assert.equal(noPkce.searchParams.get('error'), 'invalid_request');
    } finally {
      documents.close();
    }
  });
});

describe('fake lease list and GitHub jobs', () => {
  it('refuses unknown list parameters as the service does', async () => {
    const listed = await call('GET', '/v1/leases?template=ubuntu');
    assert.equal(listed.status, 400);
    assert.match(listed.json.error, /unknown query parameter "template"/);
  });

  it('answers every GitHub route with 404 RUNNERS_NOT_AVAILABLE unless started with github', async () => {
    for (const path of ['/v1/github/jobs', '/v1/github/jobs/9004/logs', '/v1/github/usage']) {
      const listed = await call('GET', path);
      assert.equal(listed.status, 404);
      assert.equal(listed.json.code, 'RUNNERS_NOT_AVAILABLE');
      assert.match(listed.json.next_step, /default TestMu Embody API URL/);
    }
    const withJobs = await startFake({ github: true });
    try {
      const response = await fetch(`${withJobs.url}/v1/github/jobs?label=x`, { headers: { authorization: basic } });
      assert.equal(response.status, 400);
      const live = await fetch(`${withJobs.url}/v1/github/jobs/9004/logs`, { headers: { authorization: basic, 'last-event-id': '2' } });
      assert.equal(live.headers.get('content-type'), 'text/event-stream');
      const reader = live.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      assert.match(first, /^id: 3\nevent: line\ndata: \{"seq":3,/);
      await reader.cancel();
    } finally {
      await withJobs.close();
    }
  });

  it("answers a finished job's log with 409 while it may still be kept, and 404 once it was not", async () => {
    const withJobs = await startFake({ github: true });
    const status = async (id: number) => {
      const response = await fetch(`${withJobs.url}/v1/github/jobs/${id}/logs`, { headers: { authorization: basic } });
      const body = await response.text();
      return [response.status, response.headers.get('content-type'), response.status === 200 ? body.split('\n').length : JSON.parse(body).next_step];
    };
    try {
      assert.deepEqual(await status(9002), [404, 'application/json', "read it on GitHub, at the job's url"]);
      withJobs.appendJobLines(9004, ['last'], { end: true, log: 'pending' });
      assert.deepEqual(await status(9004), [409, 'application/json', 'retry in a few seconds']);
      withJobs.setJobLog(9004, 'lost');
      assert.equal((await status(9004))[0], 404);
      withJobs.setJobLog(9004, 'kept');
      assert.deepEqual(await status(9004), [200, 'text/plain; charset=utf-8', 5]);
    } finally {
      await withJobs.close();
    }
  });
});
