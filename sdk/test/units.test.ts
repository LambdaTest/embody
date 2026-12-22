import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { tinyJpeg } from '../fake/src/images.ts';
import { AgentInfraError, Client, defaultBaseUrl, appFileType, capabilitiesOf, checkAppType, classifyConflict, conflictCodes, conflictMessages, entitlementPreflight, machineKind, splitByBytes, type LeaseView, type MachineKind } from '../src/index.ts';
import { inputCalls, snapshotFromEmulator } from '../src/adapter.ts';
import { bytesToBase64, imageInfo } from '../src/images.ts';

describe('helpers', () => {
  it('encodes large byte arrays to base64 without overflowing the stack', () => {
    const data = new Uint8Array(1_500_000).map((_, index) => index % 251);
    assert.equal(bytesToBase64(data), Buffer.from(data).toString('base64'));
  });

  it('pins every 409 message and code the SDK reads', () => {
    assert.deepEqual(
      conflictMessages.map((entry) => [entry.kind, entry.pattern.source]),
      [
        ['not_prepared', 'must be prepared first'],
        ['not_prepared', 'no emulator is confined'],
        ['lease_expired', '^lease has expired'],
        ['lease_state', '^lease is \\w+'],
        ['idempotency_in_flight', 'still being handled'],
      ],
    );
    assert.deepEqual(conflictCodes, { LEASE_EXPIRED: 'not_prepared', LEASE_NOT_READY: 'lease_state', IDEMPOTENCY_IN_FLIGHT: 'idempotency_in_flight', IDEMPOTENCY_MISMATCH: 'idempotency_mismatch' });
    const conflict = (message: string, serverCode = '') => new AgentInfraError('CONFLICT', `GET /screen on x: ${message}`, { status: 409, details: serverCode ? { serverCode } : {} });
    assert.equal(classifyConflict(conflict('lease has expired')), 'lease_expired');
    assert.equal(classifyConflict(conflict('lease is provisioning')), 'lease_state');
    assert.equal(classifyConflict(conflict('this machine has no lease user: the lease must be prepared first')), 'not_prepared');
    assert.equal(classifyConflict(conflict('lease has expired', 'LEASE_NOT_READY')), 'lease_state', 'a code wins over the message');
    assert.equal(classifyConflict(conflict('no simulator is booted')), 'other');
  });

  it('reads fold from the capability set or the reported route groups, false when absent', () => {
    const view = { id: 'lse-real-ios-x', template: 'real-ios' } as LeaseView;
    const set = { screen: true, input: true, tree: false, exec: false, files: false, apps: 'url', simulator: false } as const;
    assert.equal(capabilitiesOf({ ...view, capability_set: { ...set, fold: true } }, 'real-ios').fold, true);
    assert.equal(capabilitiesOf({ ...view, capability_set: set as any }, 'real-ios').fold, false);
    assert.equal(capabilitiesOf({ ...view, capabilities: ['screen', 'input', 'apps', 'fold'] }, 'real-ios').fold, true);
    assert.equal(capabilitiesOf({ ...view, capabilities: ['screen', 'input', 'apps'] }, 'real-ios').fold, false);
    assert.equal(capabilitiesOf(view, 'real-ios').fold, false);
  });

  it('reads JPEG and PNG sizes', () => {
    assert.deepEqual(imageInfo(new Uint8Array(tinyJpeg)), { mimeType: 'image/jpeg', width: 16, height: 16 });
    assert.equal(imageInfo(new Uint8Array([1, 2, 3])).mimeType, 'application/octet-stream');
  });

  it('allows each build only on its machine', () => {
    const allowed: Record<MachineKind, string[]> = {
      macos: ['app', 'zip'],
      linux: ['apk', 'ipa', 'app', 'zip'],
      'android-emulator': ['apk'],
      'real-android': ['apk'],
      'real-ios': ['ipa'],
    };
    for (const [kind, types] of Object.entries(allowed) as [MachineKind, string[]][]) {
      for (const type of ['apk', 'ipa', 'app', 'zip']) {
        const check = () => checkAppType(kind, appFileType(`build.${type}`), `build.${type}`);
        if (types.includes(type)) assert.doesNotThrow(check, `${type} on ${kind}`);
        else assert.throws(check, { code: 'WRONG_APP_TYPE' }, `${type} on ${kind}`);
      }
    }
  });

  it('says entitlement preflight is not implemented', async () => {
    await assert.rejects(entitlementPreflight('App.ipa'), { code: 'NOT_IMPLEMENTED' });
  });

  it('derives the machine from the lease ID, then the template', () => {
    assert.equal(machineKind('lse-desktop-linux-01JDQ8Z3K4M9X2R7T5VBN6PQ8W', 'x'), 'linux');
    assert.equal(machineKind('legacy-id', 'real-ios'), 'real-ios');
    assert.equal(machineKind('legacy-id', 'macos-sonoma'), 'macos');
  });

  it('never splits inside a character', () => {
    const parts = splitByBytes('a' + '😀'.repeat(300), 1000);
    assert.ok(parts.every((part) => Buffer.byteLength(part) <= 1000));
    assert.equal(parts.join(''), 'a' + '😀'.repeat(300));
  });
});

describe('emulator UI tree', () => {
  it('reads a null tree from a just-booted emulator as empty', () => {
    assert.deepEqual(snapshotFromEmulator(null), { refs: [], text: '' });
  });
});

describe('input pacing', () => {
  it('gives each LNRC typing chunk 60 ms per character plus 15 s', () => {
    const calls = inputCalls('lnrc', 'linux', 'screen', { action: 'type', text: 'a'.repeat(450) });
    assert.deepEqual(calls.map((call) => call.minTimeoutMs), [200 * 60 + 15_000, 200 * 60 + 15_000, 50 * 60 + 15_000]);
  });

  it('rounds a negative scroll under 0.5 to -1, like a positive one to 1', () => {
    const [call] = inputCalls('lnrc', 'linux', 'screen', { action: 'scroll', x: 10, y: 10, amount: -0.3 });
    assert.equal((call!.body as { amount: number }).amount, -1);
  });
});

describe('client defaults', () => {
  const basic = `Basic ${btoa('u:k')}`;
  it('uses the production API when nothing names another', () => {
    const client = new Client({ env: { LT_USERNAME: 'u', LT_ACCESS_KEY: 'k' } });
    assert.equal(client.transport.options.baseUrl, defaultBaseUrl);
    assert.equal(defaultBaseUrl, 'https://embody-api.lambdatest.com');
    assert.equal(client.transport.options.authorization, basic);
  });

  it('reads EMBODY_API_URL before the old AGENT_INFRA_API_URL, and the old name alone', () => {
    const both = new Client({ env: { EMBODY_API_URL: 'https://a.example/', AGENT_INFRA_API_URL: 'https://b.example', LT_USERNAME: 'u', LT_ACCESS_KEY: 'k' } });
    assert.equal(both.transport.options.baseUrl, 'https://a.example');
    const old = new Client({ env: { AGENT_INFRA_API_URL: 'https://b.example', LT_USERNAME: 'u', LT_ACCESS_KEY: 'k' } });
    assert.equal(old.transport.options.baseUrl, 'https://b.example');
  });

  it('reads EMBODY_TOKEN before the old LT_AGENT_TOKEN, and passed credentials before either', () => {
    assert.equal(new Client({ env: { EMBODY_TOKEN: 'new', LT_AGENT_TOKEN: 'old' } }).transport.options.authorization, 'Bearer new');
    assert.equal(new Client({ env: { LT_AGENT_TOKEN: 'old' } }).transport.options.authorization, 'Bearer old');
    assert.equal(new Client({ username: 'u', accessKey: 'k', env: { EMBODY_TOKEN: 'new' } }).transport.options.authorization, basic);
  });

  it('refuses an empty base URL passed in', () => {
    assert.throws(() => new Client({ baseUrl: '', env: { LT_USERNAME: 'u', LT_ACCESS_KEY: 'k' } }), { code: 'INVALID_ARGUMENT' });
  });
});
