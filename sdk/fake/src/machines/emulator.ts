import { bytes, header, json, parseJSON, type Reply } from '../http.ts';
import { scaledPng } from '../images.ts';
import { homeScreen, loginScreen, type FixtureNode } from './fixtures.ts';
import { appIdFromName, fakeShell, fractionError, listDirectory, record, type Machine, type MachineRequest, type PrepareInput, type RecordedCall } from './machine.ts';

const tokenHeader = 'X-LT-Toolbox-Token';
const leaseHeader = 'X-LT-Lease-ID';
const apkContentType = 'application/vnd.android.package-archive';
const packagePattern = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const keyNames = new Set(['home', 'back', 'escape', 'esc', 'up', 'down', 'left', 'right', 'tab', 'space', 'enter', 'return', 'backspace', 'delete', 'menu', 'app_switch', 'recents', 'ctrl', 'shift', 'alt', 'meta', 'cmd']);

export class EmulatorMachine implements Machine {
  readonly dialect = 'mb-emulator' as const;
  readonly calls: RecordedCall[] = [];
  readonly token: string;
  prepared = false;
  confined = '';
  files = new Map<string, Buffer>();
  screenNodes: FixtureNode[] = loginScreen;
  installed = new Set<string>();

  constructor(token: string) {
    this.token = token;
  }

  prepare(input: PrepareInput): void {
    this.prepared = true;
    this.confined = input.leaseId;
  }

  reset(): void {
    this.prepared = false;
    this.confined = '';
    this.files.clear();
    this.installed.clear();
    this.screenNodes = loginScreen;
  }

  handle(request: MachineRequest): Reply {
    if (header(request.headers, tokenHeader) !== this.token) return json(401, { error: 'missing or wrong toolbox token' });
    record(this.calls, request);
    if (request.method === 'GET' && request.path === '/health') {
      return json(200, { status: 'ok', serial: 'emulator-5554', lease_running: this.confined !== '' });
    }
    const leaseId = header(request.headers, leaseHeader);
    if (!leaseId || leaseId !== this.confined) return json(409, { error: `no emulator is confined for lease "${leaseId}" on this host` });
    switch (`${request.method} ${request.path}`) {
      case 'POST /prepare':
        return json(200, { status: 'prepared', serial: 'emulator-5554', width: 1080, height: 2400 });
      case 'POST /exec': {
        const body = parseJSON(request.body);
        if (!body.ok || !body.value.command) return json(400, { error: "invalid exec request: Key: 'execRequest.Command' Error:Field validation for 'Command' failed on the 'required' tag" });
        for (const name of Object.keys(body.value.env ?? {})) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return json(400, { error: `"${name}" is not an environment variable name` });
        }
        return json(200, fakeShell(body.value.command, body.value.env ?? {}, this.files, '/sdcard', 'shell', body.value.cwd ?? ''));
      }
      case 'GET /files': {
        const path = devicePath(request.query.get('path') ?? '');
        if (!path) return json(400, { error: 'path is required' });
        const content = this.files.get(path);
        if (!content) return json(404, { error: `read ${path}: adb: error: failed to stat remote object '${path}': No such file or directory` });
        return bytes(200, 'application/octet-stream', content);
      }
      case 'PUT /files': {
        const path = devicePath(request.query.get('path') ?? '');
        if (!path) return json(400, { error: 'path is required' });
        this.files.set(path, Buffer.from(request.body));
        return json(200, { path, size: request.body.length });
      }
      case 'GET /files/list': {
        const path = devicePath(request.query.get('path') ?? '');
        return json(200, { path, entries: listDirectory(this.files, path) });
      }
      case 'GET /screen':
        return json(200, { width: 1080, height: 2400 });
      case 'GET /screenshot':
        return bytes(200, 'image/png', scaledPng(1080, 2400, Number(request.query.get('max_width')) || undefined));
      case 'POST /input':
        return this.input(request);
      case 'POST /orientation': {
        const body = parseJSON(request.body);
        const orientation = body.ok ? body.value.orientation : undefined;
        if (orientation !== 'portrait' && orientation !== 'landscape') return json(400, { error: 'orientation must be portrait or landscape' });
        return json(200, { orientation });
      }
      case 'GET /android/ui':
        return json(200, this.screenNodes.map(toElement));
      case 'POST /apps/install':
        return this.install(request);
      case 'POST /apps/launch': {
        const body = parseJSON(request.body);
        if (!body.ok || !body.value.app_id) return json(400, { error: "invalid launch request: Key: 'appLaunchRequest.AppID' Error:Field validation for 'AppID' failed on the 'required' tag" });
        if (!packagePattern.test(body.value.app_id)) return json(400, { error: `"${body.value.app_id}" is not an Android package name` });
        if (!this.installed.has(body.value.app_id)) return json(400, { error: `launch ${body.value.app_id}: exit status 252 ** No activities found to run, monkey aborted.` });
        return json(200, { app_id: body.value.app_id, launched: true });
      }
    }
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: '404 page not found' };
  }

  private input(request: MachineRequest): Reply {
    const body = parseJSON(request.body);
    if (!body.ok || !body.value.action) return json(400, { error: "invalid input request: Key: 'inputRequest.Action' Error:Field validation for 'Action' failed on the 'required' tag" });
    const fraction = fractionError(body.value, ['x', 'y', 'to_x', 'to_y', 'duration_ms', 'amount'], 'inputRequest');
    if (fraction) return json(400, { error: `invalid input request: ${fraction}` });
    const { action, text = '', keys = '', x = 0, y = 0 } = body.value;
    switch (action) {
      case 'click': {
        const tapped = this.screenNodes.find((node) => x >= node.bounds[0] && x <= node.bounds[2] && y >= node.bounds[1] && y <= node.bounds[3]);
        if (tapped?.id.endsWith('/sign_in')) this.screenNodes = homeScreen;
        break;
      }
      case 'right_click':
      case 'long_press':
      case 'scroll':
      case 'swipe':
        break;
      case 'type':
        if (!text) return json(400, { error: 'text is empty' });
        for (const character of text) {
          if (character !== '\n' && (character < ' ' || character > '~')) {
            return json(400, { error: `android input can only type printable ASCII; "${character}" is not` });
          }
        }
        break;
      case 'key':
        for (const name of String(keys).toLowerCase().split('+')) {
          if (!keyNames.has(name.trim()) && !/^[a-z0-9]$/.test(name.trim())) {
            return json(400, { error: `unknown key "${name}": use enter, back, home, tab, backspace, escape, arrows, app_switch, letters, digits or ctrl/shift/alt combinations` });
          }
        }
        break;
      case 'double_click':
        return json(400, { error: 'double tap is not supported on Android: each tap starts a new input process, too slowly to count as a double tap' });
      default:
        return json(400, { error: `unknown action "${action}": use click, right_click (long press), scroll, swipe, type or key` });
    }
    return json(200, { action });
  }

  private install(request: MachineRequest): Reply {
    const contentType = header(request.headers, 'content-type').split(';')[0];
    let name = 'app.apk';
    if (contentType === apkContentType || contentType === 'application/octet-stream') {
      if (request.body.subarray(0, 4).toString('latin1') !== 'PK\x03\x04') return json(400, { error: 'the upload is not an APK: it is not a zip archive' });
    } else {
      const body = parseJSON(request.body);
      if (!body.ok || !body.value.url) {
        return json(400, {
          error: `invalid install request: ${body.ok ? 'url is required' : body.error}`,
          next_step: `send the APK as the request body (Content-Type ${apkContentType}) or JSON {"url": "https://..."}`,
        });
      }
      if (!String(body.value.url).startsWith('https://')) return json(400, { error: 'url must use https' });
      name = String(body.value.url);
    }
    const appId = appIdFromName(name);
    this.installed.add(appId);
    return json(200, { app_id: appId, name: 'Fake App', platform: 'android', duration_ms: 2400 });
  }
}

function devicePath(value: string): string {
  if (value === '~') return '/sdcard';
  if (value.startsWith('~/')) return '/sdcard' + value.slice(1);
  return value;
}

function toElement(node: FixtureNode) {
  const [left, top, right, bottom] = node.bounds;
  return {
    label: node.text || node.desc || undefined,
    id: node.id || undefined,
    class: node.role,
    clickable: node.clickable || undefined,
    editable: node.editable || undefined,
    x: Math.floor((left + right) / 2),
    y: Math.floor((top + bottom) / 2),
    bounds: `[${left},${top}][${right},${bottom}]`,
  };
}
