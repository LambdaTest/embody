import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Fake } from '../fake/src/index.ts';
import { AgentInfraError, type Client, type Lease } from '../src/index.ts';
import { machineCalls, setup, zipBytes } from './helpers.ts';

let fake: Fake;
let client: Client;

before(async () => {
  const context = await setup();
  fake = context.fake;
  client = context.client();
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

function inputBodies(lease: Lease, path = '/input') {
  return machineCalls(fake, lease.id, path).map((call) => call.body);
}

describe('LNRC desktop (ubuntu, macOS)', () => {
  let lease: Lease;
  before(async () => {
    lease = await client.leases.create({ template: 'ubuntu' });
  });

  it('maps tap, right click, scroll and key to the desktop dialect', async () => {
    await lease.input.tap(100, 200);
    await lease.input.doubleTap(5, 6);
    await lease.input.rightClick(7, 8);
    await lease.input.scroll(10, 20, -3);
    await lease.input.key('ctrl+s');
    assert.deepEqual(inputBodies(lease), [
      { action: 'click', x: 100, y: 200 },
      { action: 'double_click', x: 5, y: 6 },
      { action: 'right_click', x: 7, y: 8 },
      { action: 'scroll', x: 10, y: 20, amount: -3 },
      { action: 'key', keys: 'ctrl+s' },
    ]);
  });

  it('refuses rotation before any request', async () => {
    await rejectsWith(lease.screen.rotate('landscape'), 'UNSUPPORTED_ON_MACHINE');
    assert.equal(machineCalls(fake, lease.id, '/orientation').length, 0);
  });

  it('rounds fractional coordinates and amounts to the integers LNRC decodes', async () => {
    const before = inputBodies(lease).length;
    await lease.input.tap(10.6, 20.4);
    await lease.input.scroll(10.5, 20.2, 2.7);
    assert.deepEqual(inputBodies(lease).slice(before), [
      { action: 'click', x: 11, y: 20 },
      { action: 'scroll', x: 11, y: 20, amount: 3 },
    ]);
  });

  it('rounds a positive scroll amount below a half up to 1, and keeps 0 and negatives as rounded', async () => {
    const before = inputBodies(lease).length;
    await lease.input.scroll(10, 20, 0.3);
    await lease.input.scroll(10, 20, 0);
    await lease.input.scroll(10, 20, -2.6);
    assert.deepEqual(inputBodies(lease).slice(before), [
      { action: 'scroll', x: 10, y: 20, amount: 1 },
      { action: 'scroll', x: 10, y: 20, amount: 0 },
      { action: 'scroll', x: 10, y: 20, amount: -3 },
    ]);
  });

  it('splits typing at 200 characters', async () => {
    const text = 'é'.repeat(2500);
    await lease.input.type(text);
    const typed = inputBodies(lease).filter((body: any) => body.action === 'type') as { text: string }[];
    assert.deepEqual(typed.map((body) => [...body.text].length), [...Array(12).fill(200), 100]);
    assert.equal(typed.map((body) => body.text).join(''), text);
  });

  it('gives each typing request time for LNRC to press every key', async () => {
    const paced = await setup({ timings: { queueMs: 0, provisionMs: 10, typeMsPerCharacter: 3 } });
    try {
      const desktop = await paced.client({ timeoutMs: 300 }).leases.create({ template: 'ubuntu' });
      await desktop.input.type('a'.repeat(300));
      const typed = machineCalls(paced.fake, desktop.id, '/input').map((call) => (call.body as { text: string }).text);
      assert.deepEqual(typed.map((text) => text.length), [200, 100]);
    } finally {
      await paced.fake.close();
    }
  });

  it('refuses drag, long press, the UI tree, windows, regions, file operations, the simulator and apps before any request', async () => {
    const before = fake.machine(lease.id).calls.length;
    await rejectsWith(lease.input.swipe(0, 0, 10, 10), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(lease.input.longPress(5, 5), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(lease.look({ region: { x: 0, y: 0, width: 10, height: 10 } }), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(lease.fs.read('~/a.txt', { offset: 1 }), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(lease.fs.stat('~/a.txt'), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(lease.fs.mkdir('~/a'), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(lease.ui.snapshot(), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(lease.windows(), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(lease.simulator.list(), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(lease.apps.install({ data: zipBytes(), filename: 'tool.zip' }), 'UNSUPPORTED_ON_MACHINE');
    assert.equal(fake.machine(lease.id).calls.length, before);
  });

  it('runs exec and moves files', async () => {
    const result = await lease.process.exec('echo $GREETING && whoami', { env: { GREETING: 'hello' } });
    assert.equal(result.exit_code, 0);
    assert.match(result.stdout, /^hello\nagent[0-9a-f]{10}\n$/);
    assert.equal((await lease.process.exec('nosuchcommand')).exit_code, 127);
    await lease.fs.write('~/notes/a.txt', 'line one\n');
    assert.equal(await lease.fs.readText('~/notes/a.txt'), 'line one\n');
    const listing = await lease.fs.list('~/notes');
    assert.deepEqual(listing.entries, [{ name: 'a.txt', size: 9, is_dir: false }]);
    await rejectsWith(lease.fs.read('~/missing.txt'), 'NOT_FOUND');
  });

  it('takes a screenshot and looks at a model-sized image with its scale', async () => {
    const shot = await lease.screen.screenshot();
    assert.deepEqual([shot.mimeType, shot.width, shot.height], ['image/png', 1920, 1080]);
    const look = await lease.look();
    assert.equal(look.width, 1280);
    assert.equal(look.scale, 1.5);
    assert.equal(look.tree, undefined);
  });

  it('treats 409 before prepare as not ready: waits, then gives up with LEASE_NOT_READY', async () => {
    const slow = await setup({ timings: { queueMs: 0, provisionMs: 10, prepareDelayMs: 300 } });
    try {
      const desktop = await slow.client().leases.create({ template: 'ubuntu' });
      const result = await desktop.process.exec('echo ready');
      assert.equal(result.stdout, 'ready\n');
      assert.ok(machineCalls(slow.fake, desktop.id, '/exec').length >= 2, 'the first exec met 409');

      const never = await slow.client({ notReadyTimeoutMs: 200 }).leases.create({ template: 'ubuntu' });
      slow.fake.lease(never.id).prepareDueAt = Number.MAX_SAFE_INTEGER;
      await rejectsWith(never.screen.size(), 'LEASE_NOT_READY');
    } finally {
      await slow.fake.close();
    }
  });
});

describe('LNRC macOS: accessibility tree, drag, regions, files and the iOS Simulator', () => {
  let mac: Lease;
  before(async () => {
    mac = await client.leases.create({ template: 'macos-sequoia-xcode-16' });
  });

  it('reads the accessibility tree, acts on it and lists windows', async () => {
    const tree = await mac.ui.snapshot();
    assert.match(tree.text, /Button "Go back" #BackButton/);
    const before = fake.machine(mac.id).calls.length;
    const acted = await mac.ui.act([{ tap_text: 'Go back' }, { fill: ['@e3', 'example.com'] }]);
    assert.equal(acted.ok, true);
    const inputs = fake.machine(mac.id).calls.slice(before).filter((call) => call.path === '/input').map((call) => call.body as Record<string, unknown>);
    assert.deepEqual(inputs.map((body) => body.action), ['click', 'click', 'type']);
    assert.deepEqual([inputs[0]!.x, inputs[0]!.y], [435, 235], 'tap_text clicks the centre of the element');
    assert.deepEqual(await mac.windows(), [{ app: 'Safari', pid: 4242, title: 'Example Domain', x: 400, y: 200, width: 800, height: 600, focused: true, minimized: false }]);
  });

  it('drags and zooms into a region at the display\'s full resolution', async () => {
    await mac.input.swipe(10, 20, 300, 400, 600);
    assert.deepEqual(fake.machine(mac.id).calls.at(-1)!.body, { action: 'drag', x: 10, y: 20, x2: 300, y2: 400, duration_ms: 600 });
    const zoomed = await mac.look({ region: { x: 100, y: 50, width: 400, height: 200 } });
    assert.deepEqual([zoomed.width, zoomed.height, zoomed.scale, zoomed.origin], [800, 400, 0.5, { x: 100, y: 50 }]);
    assert.equal(zoomed.tree, undefined);
  });

  it('stats, moves, removes, creates directories and reads part of a file', async () => {
    await mac.fs.write('~/big.bin', 'abcdefghij');
    assert.deepEqual(new TextDecoder().decode(await mac.fs.read('~/big.bin', { offset: 3, length: 4 })), 'defg');
    assert.deepEqual(new TextDecoder().decode(await mac.fs.read('~/big.bin', { offset: 8 })), 'ij');
    const stat = await mac.fs.stat('~/big.bin');
    assert.deepEqual([stat.size, stat.is_dir], [10, false]);
    await mac.fs.mkdir('~/work/inner');
    assert.equal((await mac.fs.stat('~/work/inner')).is_dir, true);
    await mac.fs.move('~/big.bin', '~/work/big.bin');
    await rejectsWith(mac.fs.stat('~/big.bin'), 'NOT_FOUND');
    await mac.fs.remove('~/work', { recursive: true });
    await rejectsWith(mac.fs.stat('~/work/big.bin'), 'NOT_FOUND');
  });

  it('lists only allowed versions and refuses others with the allowed list', async () => {
    const devices = await mac.simulator.list();
    assert.deepEqual(devices.map((device) => device.os_version).sort(), ['18.4', '26.0']);
    const refused = await rejectsWith(mac.simulator.boot({ osVersion: '17.0' }), 'UNAUTHORIZED');
    assert.deepEqual(refused.details.allowed, ['26.0', '18.4']);
  });

  it('says no simulator is booted before boot', async () => {
    const error = await rejectsWith(mac.screen.screenshot({ target: 'simulator' }), 'CONFLICT');
    assert.match(error.nextStep, /boot/);
    const tree = await rejectsWith(mac.ui.snapshot({ target: 'simulator' }), 'CONFLICT');
    assert.match(tree.nextStep, /boot/);
  });

  it('boots, installs a zipped .app, launches and drives it in points', async () => {
    const booted = await mac.simulator.boot();
    assert.equal(booted.name, 'iPhone 17 Pro');
    const installed = await mac.apps.install({ data: zipBytes(), filename: 'MyApp.zip' });
    assert.equal(installed.app_id, 'com.fake.myapp');
    assert.deepEqual(machineCalls(fake, mac.id, '/sim/install').map((call) => call.body), [{ path: '~/agent-apps/MyApp.zip' }]);
    await mac.apps.launch(installed.app_id);
    await mac.input.tap(100, 200, { target: 'simulator' });
    await mac.input.swipe(200, 700, 200, 300, 250, { target: 'simulator' });
    await mac.input.type('hello', { target: 'simulator' });
    await mac.input.key('home', { target: 'simulator' });
    assert.deepEqual(inputBodies(mac, '/sim/input'), [
      { action: 'tap', x: 100, y: 200 },
      { action: 'swipe', x: 200, y: 700, to_x: 200, to_y: 300, duration_ms: 250 },
      { action: 'type', text: 'hello' },
      { action: 'button', button: 'home' },
    ]);
    const look = await mac.look({ target: 'simulator' });
    assert.deepEqual(look.screen, { width: 402, height: 874 });
    assert.ok(look.height <= 1024 && look.width < look.height);
    assert.ok(Math.abs(look.scale - 402 / look.width) < 1e-9);
    const before = inputBodies(mac, '/sim/input').length;
    await mac.input.tap(100.4, 200.6, { target: 'simulator' });
    assert.deepEqual(inputBodies(mac, '/sim/input').slice(before), [{ action: 'tap', x: 100, y: 201 }]);
  });

  it("reads the booted simulator's tree from /sim/ui and acts and waits on it in points", async () => {
    const tree = await mac.ui.snapshot({ target: 'simulator' });
    assert.deepEqual(tree.refs[3], {
      ref: '@e4',
      role: 'Button',
      text: 'General',
      desc: '',
      id: 'com.apple.settings.general',
      bounds: [16, 380, 386, 433],
      clickable: true,
      focused: false,
      editable: false,
      checked: false,
    });
    assert.match(tree.text, /@e2 SearchField "Search"/);
    const simInputs = inputBodies(mac, '/sim/input').length;
    const desktopInputs = inputBodies(mac).length;
    const desktopTrees = machineCalls(fake, mac.id, '/ui').length;
    const acted = await mac.ui.act([{ tap_text: 'General' }, { fill: ['@e2', 'wifi'] }, { key: 'home' }, { swipe: [200, 700, 200, 300] }], { target: 'simulator' });
    assert.equal(acted.ok, true);
    assert.deepEqual(inputBodies(mac, '/sim/input').slice(simInputs), [
      { action: 'tap', x: 201, y: 406 },
      { action: 'tap', x: 201, y: 178 },
      { action: 'type', text: 'wifi' },
      { action: 'button', button: 'home' },
      { action: 'swipe', x: 200, y: 700, to_x: 200, to_y: 300 },
    ]);
    assert.equal((await mac.ui.wait({ text: 'wi-fi', timeout_ms: 300 }, { target: 'simulator' })).ok, true);
    assert.equal((await mac.ui.wait({ text: 'Go back', timeout_ms: 300 }, { target: 'simulator' })).ok, false, 'the desktop tree is not the simulator');
    assert.deepEqual([inputBodies(mac).length, machineCalls(fake, mac.id, '/ui').length], [desktopInputs, desktopTrees], 'nothing reached the desktop');
    const scroll = await rejectsWith(mac.ui.act([{ scroll: 'down' }], { target: 'simulator' }), 'UNSUPPORTED_ON_MACHINE');
    assert.match(scroll.message, /swipe/);

    const screenshots = machineCalls(fake, mac.id, '/sim/screenshot').length;
    assert.ok((await mac.ui.snapshot({ target: 'simulator', image: true })).image_b64);
    assert.equal(machineCalls(fake, mac.id, '/sim/screenshot').length, screenshots + 1);
    const look = await mac.look({ target: 'simulator' });
    assert.match(look.tree?.text ?? '', /@e4 Button "General" #com\.apple\.settings\.general/);
    const trees = machineCalls(fake, mac.id, '/sim/ui').length;
    assert.equal((await mac.look({ target: 'simulator', tree: false })).tree, undefined);
    assert.equal(machineCalls(fake, mac.id, '/sim/ui').length, trees);
    fake.inject({ path: `/v1/leases/${mac.id}/toolbox/sim/ui`, status: 404 });
    const old = await mac.look({ target: 'simulator' });
    assert.deepEqual([old.tree, old.treeError?.code, old.screen], [undefined, 'NOT_FOUND', { width: 402, height: 874 }]);
  });

  it('refuses the wrong build type before any request', async () => {
    const before = fake.machine(mac.id).calls.length;
    await rejectsWith(mac.apps.install({ data: zipBytes(), filename: 'MyApp.ipa' }), 'WRONG_APP_TYPE');
    await rejectsWith(mac.apps.install({ data: zipBytes(), filename: 'app.apk' }), 'WRONG_APP_TYPE');
    await rejectsWith(mac.apps.install({ data: new Uint8Array(8), filename: 'NotAZip.zip' }), 'WRONG_APP_TYPE');
    assert.equal(fake.machine(mac.id).calls.length, before);
  });
});

describe('MB emulator', () => {
  let emulator: Lease;
  before(async () => {
    emulator = await client.leases.create({ template: 'android-emulator' });
  });

  it('maps input to the emulator dialect', async () => {
    await emulator.input.tap(540, 300);
    await emulator.input.swipe(500, 1800, 500, 600, 400);
    await emulator.input.type('hi there');
    await emulator.input.key('back');
    await emulator.input.longPress(10, 20);
    assert.deepEqual(inputBodies(emulator), [
      { action: 'click', x: 540, y: 300 },
      { action: 'swipe', x: 500, y: 1800, to_x: 500, to_y: 600, duration_ms: 400 },
      { action: 'type', text: 'hi there' },
      { action: 'key', keys: 'back' },
      { action: 'long_press', x: 10, y: 20 },
    ]);
  });

  it('rotates through /orientation', async () => {
    assert.equal(await emulator.screen.rotate('landscape'), 'landscape');
    assert.equal(await emulator.screen.rotate('portrait'), 'portrait');
    assert.deepEqual(inputBodies(emulator, '/orientation'), [{ orientation: 'landscape' }, { orientation: 'portrait' }]);
  });

  it('rounds fractional coordinates and durations to integers', async () => {
    const before = inputBodies(emulator).length;
    await emulator.input.swipe(1.5, 2.4, 3.4, 4.6, 250.7);
    assert.deepEqual(inputBodies(emulator).slice(before), [{ action: 'swipe', x: 2, y: 2, to_x: 3, to_y: 5, duration_ms: 251 }]);
  });

  it('refuses double tap and the simulator tree before any request and relays the server refusal of non-ASCII text', async () => {
    const before = fake.machine(emulator.id).calls.length;
    await rejectsWith(emulator.input.doubleTap(1, 1), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(emulator.ui.snapshot({ target: 'simulator' }), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(emulator.ui.act([{ tap: '@e1' }], { target: 'simulator' }), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(emulator.ui.wait({ text: 'Inbox' }, { target: 'simulator' }), 'UNSUPPORTED_ON_MACHINE');
    assert.equal(fake.machine(emulator.id).calls.length, before);
    const error = await rejectsWith(emulator.input.type('naïve'), 'INVALID_ARGUMENT');
    assert.match(error.message, /printable ASCII/);
  });

  it('numbers the /android/ui tree as refs, and acts on refs', async () => {
    const big = Buffer.alloc(1_200_000, 7);
    big.set([0x89, 0x50, 0x4e, 0x47]);
    fake.inject({ path: `/v1/leases/${emulator.id}/toolbox/screenshot`, status: 200, body: big, headers: { 'content-type': 'image/png' } });
    const withImage = await emulator.ui.snapshot({ image: true });
    assert.equal(withImage.image_b64, big.toString('base64'));

    const snapshot = await emulator.ui.snapshot();
    assert.deepEqual(snapshot.refs[3], {
      ref: '@e4',
      role: 'Button',
      text: 'Sign in',
      desc: '',
      id: 'com.example:id/sign_in',
      bounds: [80, 1100, 1000, 1260],
      clickable: true,
      focused: false,
      editable: false,
      checked: false,
    });
    assert.match(snapshot.text, /@e2 EditText "Email" #email/);
    const acted = await emulator.ui.act([{ fill: ['@e2', 'me@example.com'] }, { tap: '@e4' }]);
    assert.ok(acted.changed?.added?.some((line) => line.includes('Inbox')));
    const waited = await emulator.ui.wait({ text: 'Inbox', timeout_ms: 1000 });
    assert.equal(waited.ok, true);
    assert.equal((await emulator.ui.wait({ gone: 'inbox', timeout_ms: 300 })).ok, false, 'a label that holds the text, in any case, is not gone');
    assert.equal((await emulator.ui.wait({ text: 'compo', timeout_ms: 300 })).ok, true, 'part of a label is found');
    const missing = await rejectsWith(emulator.ui.act([{ tap: '@e9' }]), 'ELEMENT_NOT_FOUND');
    assert.equal(missing.details.step, 0);
  });

  it('looks with the tree included', async () => {
    const look = await emulator.look();
    assert.ok(look.height <= 1024 && look.height > 1000, `long edge ${look.height}`);
    assert.ok(look.tree && look.tree.refs.length > 0);
    assert.ok(Math.abs(look.scale - 1080 / look.width) < 1e-9);
  });

  it('installs an lt:// app through the lease service', async () => {
    assert.deepEqual(await emulator.apps.install('lt://APP777'), { app_id: 'com.fake.app777', platform: 'android' });
    assert.equal(fake.requests.at(-1)!.path, `/v1/leases/${emulator.id}/apps/install`);
    await emulator.apps.launch('com.fake.app777');
  });

  it('streams an .apk and refuses iOS builds', async () => {
    const installed = await emulator.apps.install({ data: zipBytes(), filename: 'app-debug.apk' });
    assert.equal(installed.platform, 'android');
    const upload = machineCalls(fake, emulator.id, '/apps/install').at(-1)!;
    assert.equal(upload.contentType, 'application/vnd.android.package-archive');
    await emulator.apps.launch(installed.app_id);
    await rejectsWith(emulator.apps.install({ data: zipBytes(), filename: 'App.ipa' }), 'WRONG_APP_TYPE');
    await rejectsWith(emulator.apps.install('https://example.com/builds/App.ipa'), 'WRONG_APP_TYPE');
  });

  it('runs exec through adb shell with ~ as /sdcard', async () => {
    await emulator.fs.write('~/hello.txt', 'hi');
    assert.equal((await emulator.process.exec('cat /sdcard/hello.txt')).stdout, 'hi');
  });
});

describe('MB real device', () => {
  let phone: Lease;
  let iphone: Lease;
  before(async () => {
    phone = await client.leases.create({ template: 'real-android', app: 'lt://APP1234' });
    iphone = await client.leases.create({ template: 'real-ios' });
  });

  it('reports capabilities from the phone and the template', () => {
    assert.deepEqual(phone.view.capabilities, ['screen', 'input', 'apps', 'ui']);
    assert.equal(phone.capabilities.tree, true);
    assert.equal(phone.capabilities.exec, false);
    assert.equal(iphone.capabilities.tree, false);
  });

  it('reports the screen resolution on the lease view', () => {
    assert.deepEqual(phone.view.resolution, { width: 1080, height: 2340 });
    assert.deepEqual(iphone.view.resolution, { width: 390, height: 844 });
  });

  it('maps input to the device dialect, splitting text at 1000 bytes', async () => {
    await phone.input.tap(540, 300);
    await phone.input.swipe(500, 1800, 500, 600);
    await phone.input.key('back');
    await phone.input.rightClick(10, 10);
    await phone.input.scroll(540, 1200, 2);
    const text = 'ж'.repeat(700);
    await phone.input.type(text);
    const bodies = inputBodies(phone) as any[];
    assert.deepEqual(bodies.slice(0, 5), [
      { action: 'tap', x: 540, y: 300 },
      { action: 'swipe', x: 500, y: 1800, x2: 500, y2: 600 },
      { action: 'key', key: 'back' },
      { action: 'long_press', x: 10, y: 10, duration_ms: 1000 },
      { action: 'swipe', x: 540, y: 1200, x2: 540, y2: 400, duration_ms: 300 },
    ]);
    const typed = bodies.slice(5).map((body) => body.text as string);
    assert.deepEqual(typed.map((part) => Buffer.byteLength(part)), [1000, 400]);
    assert.equal(typed.join(''), text);
  });

  it('rotates through /orientation and relays a refused orientation', async () => {
    assert.equal(await iphone.screen.rotate('landscape'), 'landscape');
    assert.equal(await phone.screen.rotate('portrait'), 'portrait');
    assert.deepEqual(inputBodies(iphone, '/orientation'), [{ orientation: 'landscape' }]);
    await rejectsWith(phone.screen.rotate('upside_down' as any), 'INVALID_ARGUMENT');
  });

  it('rounds fractional coordinates in input and in act steps', async () => {
    const before = inputBodies(phone).length;
    await phone.input.tap(10.4, 20.6);
    await phone.input.swipe(1.5, 2.4, 3.4, 4.6, 99.5);
    await phone.input.scroll(540.4, 1200.6, 2);
    assert.deepEqual(inputBodies(phone).slice(before), [
      { action: 'tap', x: 10, y: 21 },
      { action: 'swipe', x: 2, y: 2, x2: 3, y2: 5, duration_ms: 100 },
      { action: 'swipe', x: 540, y: 1201, x2: 540, y2: 401, duration_ms: 300 },
    ]);
    await phone.ui.act([{ tap_xy: [10.4, 20.6] }, { swipe: [1.5, 2.4, 3.4, 4.6, 99.5] }]);
    assert.deepEqual(machineCalls(fake, phone.id, '/ui/act').at(-1)!.body, { steps: [{ tap_xy: [10, 21] }, { swipe: [2, 2, 3, 5, 100] }] });
  });

  it('rounds a positive duration below half a millisecond up to 1, not to 0', async () => {
    const before = inputBodies(phone).length;
    await phone.input.longPress(10, 20, 0.4);
    await phone.input.swipe(1, 2, 3, 4, 0.2);
    assert.deepEqual(inputBodies(phone).slice(before), [
      { action: 'long_press', x: 10, y: 20, duration_ms: 1 },
      { action: 'swipe', x: 1, y: 2, x2: 3, y2: 4, duration_ms: 1 },
    ]);
    await phone.ui.act([{ swipe: [1, 2, 3, 4, 0.3] }]);
    assert.deepEqual(machineCalls(fake, phone.id, '/ui/act').at(-1)!.body, { steps: [{ swipe: [1, 2, 3, 4, 1] }] });
  });

  it('passes snapshot, act and wait through, with coded errors', async () => {
    const snapshot = await phone.ui.snapshot({ image: true });
    assert.equal(snapshot.refs[0]?.ref, '@e1');
    assert.ok(snapshot.image_b64);
    const acted = await phone.ui.act([{ tap: '@e4' }]);
    assert.equal(acted.ok, true);
    assert.deepEqual(machineCalls(fake, phone.id, '/ui/act').at(-1)!.body, { steps: [{ tap: '@e4' }] });
    assert.equal((await phone.ui.wait({ text: 'Inbox' })).ok, true);
    const error = await rejectsWith(phone.ui.act([{ tap: '@e9' }]), 'ELEMENT_NOT_FOUND');
    assert.equal(error.details.step, 0);
    assert.equal(error.status, 422);
  });

  it('screenshots at full size and looks with the true scale', async () => {
    const look = await phone.look();
    assert.deepEqual([look.width, look.height, look.scale], [1080, 2340, 1]);
  });

  it('refuses exec, files and uploads before any request', async () => {
    const before = fake.machine(phone.id).calls.length;
    await rejectsWith(phone.process.exec('ls'), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(phone.fs.read('/sdcard/x'), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(phone.apps.install({ data: zipBytes(), filename: 'app.apk' }), 'UNSUPPORTED_ON_MACHINE');
    assert.equal(fake.machine(phone.id).calls.length, before);
    await phone.apps.launch('com.fake.app1234');
  });

  it('installs lt:// and https apps through the lease service with the account credentials', async () => {
    const requests = fake.requests.length;
    const calls = fake.machine(phone.id).calls.length;
    assert.deepEqual(await phone.apps.install('lt://APP999'), { app_id: 'com.fake.app999', platform: 'android' });
    assert.deepEqual(await iphone.apps.install('https://example.com/builds/Shop.ipa'), { app_id: 'com.fake.shop', platform: 'ios' });
    const sent = fake.requests.slice(requests).filter((request) => request.path.endsWith('/apps/install'));
    assert.deepEqual(sent.map((request) => request.path), [`/v1/leases/${phone.id}/apps/install`, `/v1/leases/${iphone.id}/apps/install`]);
    assert.ok(sent.every((request) => request.authorization.startsWith('Basic ')));
    assert.equal(fake.machine(phone.id).calls.length, calls);
    await phone.apps.launch('com.fake.app999');
    const missing = await rejectsWith(phone.apps.install('lt://APPMISSING1'), 'APP_NOT_FOUND');
    assert.equal(missing.status, 400);
  });

  it('on an iPhone: no tree, no Android keys, no simulator builds', async () => {
    const before = fake.machine(iphone.id).calls.length;
    await rejectsWith(iphone.ui.snapshot(), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(iphone.input.doubleTap(1, 1), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(iphone.apps.install({ data: zipBytes(), filename: 'MyApp.zip' }), 'WRONG_APP_TYPE');
    await rejectsWith(iphone.apps.install({ data: zipBytes(), filename: 'MyApp.ipa' }), 'UNSUPPORTED_ON_MACHINE');
    assert.equal(fake.machine(iphone.id).calls.length, before);
    const key = await rejectsWith(iphone.input.key('back'), 'UNSUPPORTED_ON_MACHINE');
    assert.equal(key.status, 501);
    await iphone.input.key('home');
    const look = await iphone.look();
    assert.equal(look.tree, undefined);
    assert.deepEqual([look.width, look.height], [390, 844]);
  });
});

describe('MB real device posture', () => {
  let duo: Lease;
  let iphone: Lease;
  let desk: Lease;
  before(async () => {
    duo = await client.leases.create({ template: 'real-ios', device: 'iPhone Duo' });
    iphone = await client.leases.create({ template: 'real-ios' });
    desk = await client.leases.create({ template: 'ubuntu' });
  });

  it('reports fold only for the foldable', () => {
    assert.equal(duo.capabilities.fold, true);
    assert.equal(iphone.capabilities.fold, false);
    assert.equal(desk.capabilities.fold, false);
  });

  it('refuses an empty posture and values outside the enums before any request', async () => {
    const before = machineCalls(fake, duo.id, '/posture').length;
    await rejectsWith(duo.screen.setPosture({}), 'INVALID_ARGUMENT');
    await rejectsWith(duo.screen.setPosture({ fold: 'half' as any }), 'INVALID_ARGUMENT');
    await rejectsWith(duo.screen.setPosture({ fold: 'book', orientation: 'upside_down' as any }), 'INVALID_ARGUMENT');
    assert.equal(machineCalls(fake, duo.id, '/posture').length, before);
  });

  it('refuses a fold on a phone that does not fold, and does not rotate either', async () => {
    const error = await rejectsWith(iphone.screen.setPosture({ fold: 'unfolded', orientation: 'landscape' }), 'UNSUPPORTED_ON_MACHINE');
    assert.match(error.message, /does not fold/);
    assert.match(error.nextStep, /iPhone Duo/);
    assert.equal(machineCalls(fake, iphone.id, '/posture').length, 0);
    assert.equal(machineCalls(fake, iphone.id, '/orientation').length, 0);
  });

  it('rotates through /orientation when no fold is asked for, so phones without /posture rotate too', async () => {
    const result = await iphone.screen.setPosture({ orientation: 'landscape' });
    assert.equal(result.orientation, 'landscape');
    assert.equal(result.fold, undefined);
    assert.deepEqual(machineCalls(fake, iphone.id, '/orientation').map((call) => call.body), [{ orientation: 'landscape' }]);
    assert.equal(machineCalls(fake, iphone.id, '/posture').length, 0);
  });

  it('refuses posture on a desktop before any request', async () => {
    await rejectsWith(desk.screen.setPosture({ orientation: 'landscape' }), 'UNSUPPORTED_ON_MACHINE');
    await rejectsWith(desk.screen.setPosture({ fold: 'book' }), 'UNSUPPORTED_ON_MACHINE');
    assert.equal(machineCalls(fake, desk.id, '/posture').length, 0);
  });

  it('folds, then rotates, in one request', async () => {
    const result = await duo.screen.setPosture({ fold: 'book', orientation: 'landscape' });
    assert.deepEqual(result, { fold: 'book', orientation: 'landscape', screen: { width: 390, height: 844 } });
    assert.deepEqual(machineCalls(fake, duo.id, '/posture').at(-1)!.body, { fold: 'book', orientation: 'landscape' });
    assert.equal((await duo.screen.setPosture({ fold: 'unfolded' })).fold, 'unfolded');
    assert.deepEqual(machineCalls(fake, duo.id, '/posture').at(-1)!.body, { fold: 'unfolded' });
  });

  it('maps a 501 from the phone to UNSUPPORTED_ON_MACHINE', async () => {
    fake.inject({ path: `/v1/leases/${duo.id}/toolbox/posture`, status: 501, body: { error: { code: 'UNSUPPORTED', message: 'this device does not fold' } } });
    const error = await rejectsWith(duo.screen.setPosture({ fold: 'folded' }), 'UNSUPPORTED_ON_MACHINE');
    assert.equal(error.status, 501);
  });
});
