import { randomBytes } from 'node:crypto';
import { bytes, header, json, parseJSON, type Reply } from '../http.ts';
import { scaledPng } from '../images.ts';
import { appIdFromName, fakeShell, fractionError, listDirectory, record, type Machine, type MachineRequest, type PrepareInput, type RecordedCall } from './machine.ts';

const tokenHeader = 'X-LT-Toolbox-Token';
const maxTypeCharacters = 1000;
const desktopActions = 'use move, click, double_click, right_click, drag, scroll, type or key';
const maxDragMs = 10_000;
const simActions = ['tap', 'double_tap', 'long_press', 'swipe', 'type', 'button'];

interface SimDevice {
  udid: string;
  name: string;
  os_version: string;
  state: string;
}

const simulatorCatalog: SimDevice[] = [
  { udid: 'A1B2C3D4-0000-4000-8000-000000000017', name: 'iPhone 17 Pro', os_version: '26.0', state: 'Shutdown' },
  { udid: 'A1B2C3D4-0000-4000-8000-000000000016', name: 'iPhone 16', os_version: '18.4', state: 'Shutdown' },
];

export class LnrcMachine implements Machine {
  readonly dialect = 'lnrc' as const;
  readonly calls: RecordedCall[] = [];
  readonly os: 'darwin' | 'linux';
  readonly token: string;
  readonly typeMsPerCharacter: number;
  prepared = false;
  leaseUser = '';
  files = new Map<string, Buffer>();
  directories = new Set<string>(); // created with POST /files/mkdir and still empty
  allowedIOS: string[] = [];
  booted: SimDevice | undefined;
  simulatorScreen = { width: 402, height: 874, pixelsPerPoint: 3 }; // points; a test sets an unfolded iPhone Duo's
  installed = new Set<string>();

  constructor(os: 'darwin' | 'linux', token: string, typeMsPerCharacter = 0) {
    this.os = os;
    this.token = token;
    this.typeMsPerCharacter = typeMsPerCharacter;
  }

  get home(): string {
    return (this.os === 'darwin' ? '/Users/' : '/home/') + this.leaseUser;
  }

  get screen() {
    return this.os === 'darwin' ? { width: 1512, height: 982 } : { width: 1920, height: 1080 };
  }

  prepare(input: PrepareInput): void {
    this.prepared = true;
    this.leaseUser = 'agent' + randomBytes(5).toString('hex');
    this.allowedIOS = input.iosSimulatorVersions;
  }

  reset(): void {
    this.prepared = false;
    this.leaseUser = '';
    this.files.clear();
    this.directories.clear();
    this.booted = undefined;
    this.installed.clear();
  }

  handle(request: MachineRequest): Promise<Reply> | Reply {
    if (header(request.headers, tokenHeader) !== this.token) return json(401, { error: 'invalid toolbox token' });
    record(this.calls, request);
    const route = `${request.method} ${request.path}`;
    if (route === 'GET /health') return json(200, { status: 'ok' });
    if (route === 'POST /prepare') return json(200, { status: 'prepared', lease_user: this.leaseUser, user_created_ms: 900, desktop_ms: 2100 });
    if (!this.prepared) return json(409, { error: 'this machine has no lease user: the lease must be prepared first' });
    switch (route) {
      case 'POST /exec':
        return this.exec(request);
      case 'GET /files':
        return this.readFile(request);
      case 'PUT /files':
        return this.writeFile(request);
      case 'GET /files/list': {
        const path = this.expand(request.query.get('path') || '~');
        return json(200, { path, entries: listDirectory(this.files, path) });
      }
      case 'GET /screen':
        return json(200, this.screen);
      case 'GET /screenshot': {
        const region = ['x', 'y', 'width', 'height'].map((name) => Number(request.query.get(name) ?? 0));
        const [x = 0, y = 0, width = 0, height = 0] = region;
        if (this.os === 'darwin' && (request.query.has('width') || request.query.has('height'))) {
          if (width <= 0 || height <= 0 || x < 0 || y < 0) return json(400, { error: 'a region needs x and y of 0 or more and width and height of 1 or more, in screen points' });
          // A region at the display's full resolution: twice the points on the macOS fake, as on a 4K Mac.
          const pixels = this.os === 'darwin' ? 2 : 1;
          return bytes(200, 'image/png', scaledPng(width * pixels, height * pixels, Number(request.query.get('max_width')) || undefined));
        }
        return bytes(200, 'image/png', scaledPng(this.screen.width, this.screen.height, Number(request.query.get('max_width')) || undefined));
      }
      case 'POST /input':
        return this.input(request);
    }
    if (this.os !== 'darwin') return notFound(); // the Simulator, apps, the accessibility tree and file operations are macOS only
    switch (route) {
      case 'GET /files/stat':
      case 'DELETE /files':
      case 'POST /files/move':
      case 'POST /files/mkdir':
        return this.fileOperation(route, request);
      case 'GET /ui':
        return json(200, this.desktopElements());
      case 'GET /windows':
        return json(200, [{ app: 'Safari', pid: 4242, title: 'Example Domain', x: 400, y: 200, width: 800, height: 600, focused: true, minimized: false }]);
      case 'POST /apps/install':
      case 'POST /sim/install':
        return this.install(request);
      case 'POST /apps/launch':
        return this.launch(request, 'app_id');
      case 'POST /sim/launch':
        return this.launch(request, 'bundle_id');
      case 'GET /sim/devices':
        return json(200, { devices: this.simulators() });
      case 'POST /sim/boot':
        return this.boot(request);
      case 'POST /sim/openurl': {
        const body = parseJSON(request.body);
        if (!body.ok || !body.value.url) return json(400, { error: "Key: 'simURLRequest.URL' Error:Field validation for 'URL' failed on the 'required' tag" });
        if (!this.booted) return noSimulator();
        return json(200, { udid: this.booted.udid, output: '' });
      }
      case 'GET /sim/screenshot': {
        if (!this.booted) return noSimulator();
        const { width, height, pixelsPerPoint } = this.simulatorScreen;
        return bytes(200, 'image/png', scaledPng(width * pixelsPerPoint, height * pixelsPerPoint, Number(request.query.get('max_width')) || undefined), {
          'X-Device-Width': String(width),
          'X-Device-Height': String(height),
        });
      }
      case 'POST /sim/input':
        return this.simInput(request);
      case 'GET /sim/ui':
        if (!this.booted) return noSimulator();
        return json(200, this.simulatorElements());
    }
    return notFound();
  }

  private expand(path: string): string {
    if (path === '' || path === '~') return this.home;
    if (path.startsWith('~/')) return this.home + path.slice(1);
    return path;
  }

  private exec(request: MachineRequest): Reply {
    const body = parseJSON(request.body);
    if (!body.ok || typeof body.value.command !== 'string' || !body.value.command) {
      return json(400, { error: "invalid exec request: Key: 'execRequest.Command' Error:Field validation for 'Command' failed on the 'required' tag" });
    }
    const { command, env = {}, cwd = '' } = body.value;
    return json(200, fakeShell(command, env, this.files, this.home, this.leaseUser, cwd ? this.expand(cwd) : ''));
  }

  private readFile(request: MachineRequest): Reply {
    if (!request.query.get('path')) return json(400, { error: 'path is required' });
    const path = this.expand(request.query.get('path')!);
    const content = this.files.get(path);
    if (!content) return json(404, { error: `read ${path} as ${this.leaseUser}: exit status 1: cat: ${path}: No such file or directory` });
    const ranged = this.os === 'darwin'; // Linux reads the whole file, whatever offset and length say
    const offset = ranged ? Number(request.query.get('offset') ?? 0) : 0;
    const length = ranged && request.query.has('length') ? Number(request.query.get('length')) : undefined;
    if (offset < 0 || (length !== undefined && length < 1)) return json(400, { error: 'offset must be 0 or more and length 1 or more' });
    return bytes(200, 'application/octet-stream', content.subarray(offset, length === undefined ? undefined : offset + length));
  }

  private fileOperation(route: string, request: MachineRequest): Reply {
    const body = parseJSON(request.body);
    const value = body.ok ? (body.value ?? {}) : {};
    const isDirectory = (path: string) => this.directories.has(path) || [...this.files.keys()].some((file) => file.startsWith(path + '/'));
    switch (route) {
      case 'GET /files/stat': {
        if (!request.query.get('path')) return json(400, { error: 'path is required' });
        const path = this.expand(request.query.get('path')!);
        const content = this.files.get(path);
        if (!content && !isDirectory(path)) return json(404, { error: `stat ${path} as ${this.leaseUser}: exit status 1: stat: ${path}: No such file or directory` });
        return json(200, { path, size: content?.length ?? 64, is_dir: !content, mode: content ? '644' : '755', modified: '2026-12-08T10:00:00Z' });
      }
      case 'DELETE /files': {
        const path = this.expand(request.query.get('path') ?? '');
        if (!request.query.get('path') || path === '/' || path === this.home) return json(400, { error: 'path is required and may not be / or the home directory' });
        if (isDirectory(path) && request.query.get('recursive') !== 'true') return json(400, { error: `delete ${path} as ${this.leaseUser}: exit status 1: rm: ${path}: is a directory` });
        this.files.delete(path);
        for (const file of [...this.files.keys()]) if (file.startsWith(path + '/')) this.files.delete(file);
        for (const directory of [...this.directories]) if (directory === path || directory.startsWith(path + '/')) this.directories.delete(directory);
        return json(200, { path, deleted: true });
      }
      case 'POST /files/move': {
        if (!value.from || !value.to) return json(400, { error: "invalid move request: Key: 'fileMoveRequest.To' Error:Field validation for 'To' failed on the 'required' tag" });
        const from = this.expand(value.from);
        const to = this.expand(value.to);
        const content = this.files.get(from);
        if (!content) return json(400, { error: `move ${from} to ${to} as ${this.leaseUser}: exit status 1: mv: ${from}: No such file or directory` });
        this.files.delete(from);
        this.files.set(to, content);
        return json(200, { from, to });
      }
      default: {
        if (!value.path) return json(400, { error: "invalid mkdir request: Key: 'fileMkdirRequest.Path' Error:Field validation for 'Path' failed on the 'required' tag" });
        const path = this.expand(value.path);
        this.directories.add(path);
        return json(200, { path });
      }
    }
  }

  // The macOS desktop's accessibility list: Safari's toolbar and page, then the Dock.
  private desktopElements() {
    return [
      element('Example Domain', 'Window', 400, 200, 800, 600),
      element('Go back', 'Button', 420, 220, 30, 30, { id: 'BackButton', clickable: true }),
      element('smart search field', 'TextField', 500, 220, 500, 30, { id: 'WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD', clickable: true, editable: true }),
      element('Example Domain', 'StaticText', 600, 400, 300, 40),
      element('Learn more', 'Link', 700, 500, 90, 20, { clickable: true }),
      element('Finder', 'DockItem', 900, 1040, 60, 60, { clickable: true }),
    ];
  }

  // The booted iPhone 17 Pro's Settings app as WebDriverAgent lists it, in simulator points.
  private simulatorElements() {
    return [
      element('Settings', 'StaticText', 16, 104, 370, 41),
      element('Search', 'SearchField', 16, 160, 370, 36, { clickable: true, editable: true }),
      element('Wi-Fi', 'Button', 16, 327, 370, 53, { id: 'com.apple.settings.wifi', clickable: true }),
      element('General', 'Button', 16, 380, 370, 53, { id: 'com.apple.settings.general', clickable: true }),
    ];
  }

  private writeFile(request: MachineRequest): Reply {
    if (!request.query.get('path')) return json(400, { error: 'path is required' });
    const path = this.expand(request.query.get('path')!);
    this.files.set(path, Buffer.from(request.body));
    return json(200, { path, size: request.body.length });
  }

  private async input(request: MachineRequest): Promise<Reply> {
    const body = parseJSON(request.body);
    if (!body.ok || !body.value.action) return json(400, { error: "invalid input request: Key: 'inputRequest.Action' Error:Field validation for 'Action' failed on the 'required' tag" });
    const fraction = fractionError(body.value, ['x', 'y', 'amount'], 'inputRequest');
    if (fraction) return json(400, { error: `invalid input request: ${fraction}` });
    const { action, text = '', keys = '' } = body.value;
    switch (action) {
      case 'move':
      case 'click':
      case 'double_click':
      case 'right_click':
      case 'scroll':
        break;
      case 'drag':
        if (this.os !== 'darwin') return json(400, { error: 'invalid input: drag is available on macOS only' });
        if ((body.value.duration_ms ?? 0) > maxDragMs) return json(400, { error: `invalid input: a drag takes at most ${maxDragMs} ms` });
        break;
      case 'type':
        if (!text) return json(400, { error: 'invalid input: type needs text' });
        if ([...text].length > maxTypeCharacters) {
          return json(400, { error: `invalid input: type takes at most ${maxTypeCharacters} characters, got ${[...text].length}: send longer text in parts` });
        }
        if (this.typeMsPerCharacter > 0) await new Promise((resolve) => setTimeout(resolve, [...text].length * this.typeMsPerCharacter));
        break;
      case 'key':
        if (!keys) return json(400, { error: 'invalid input: key needs keys' });
        break;
      default:
        return json(400, { error: `invalid input: unknown action "${action}": ${desktopActions}` });
    }
    return json(200, { action });
  }

  private simulators(): SimDevice[] {
    return simulatorCatalog
      .filter((device) => this.allowedIOS.includes(device.os_version))
      .map((device) => (device.udid === this.booted?.udid ? { ...device, state: 'Booted' } : device));
  }

  boot(request: MachineRequest): Reply {
    const parsed = parseJSON(request.body);
    const wanted = parsed.ok ? parsed.value : {};
    if (wanted.os_version && !this.allowedIOS.includes(wanted.os_version)) {
      return json(403, { error: `iOS ${wanted.os_version} is not enabled for this lease`, allowed: this.allowedIOS });
    }
    const device = this.simulators().find(
      (item) =>
        (!wanted.udid || item.udid === wanted.udid) &&
        item.name === (wanted.device || 'iPhone 17 Pro') &&
        (!wanted.os_version || item.os_version === wanted.os_version),
    );
    if (!device) return json(404, { error: 'no simulator matches; list them with /sim/devices', device: wanted.device ?? '', os_version: wanted.os_version ?? '' });
    this.booted = device;
    return json(200, { udid: device.udid, name: device.name, os_version: device.os_version, width: 402, height: 874, boot_ms: 34000, wda_ms: 9000 });
  }

  private install(request: MachineRequest): Reply {
    const body = parseJSON(request.body);
    if (!body.ok || !body.value.path) return json(400, { error: "invalid install request: Key: 'simInstallRequest.Path' Error:Field validation for 'Path' failed on the 'required' tag" });
    if (!this.booted) return noSimulator();
    const path = this.expand(body.value.path);
    if (!/\.(app|zip)$/.test(path)) return json(400, { error: `${path} is not a .app or a .zip of one` });
    if (!this.files.has(path)) return json(400, { error: `${path}: no such file` });
    const appId = appIdFromName(path);
    this.installed.add(appId);
    return json(200, { udid: this.booted.udid, app_id: appId, name: path.split('/').pop()!.replace(/\.(zip|app)$/, ''), platform: 'ios', duration_ms: 1800 });
  }

  private launch(request: MachineRequest, field: 'app_id' | 'bundle_id'): Reply {
    const body = parseJSON(request.body);
    if (!body.ok || !body.value[field]) return json(400, { error: `invalid launch request: ${field} is required` });
    if (!this.booted) return noSimulator();
    if (!this.installed.has(body.value[field])) return json(500, { error: `simctl launch: exit status 4`, output: `${body.value[field]} not installed` });
    return json(200, { udid: this.booted.udid, output: `${body.value[field]}: 4242` });
  }

  private simInput(request: MachineRequest): Reply {
    const body = parseJSON(request.body);
    if (!body.ok || !body.value.action) return json(400, { error: "Key: 'simInputRequest.Action' Error:Field validation for 'Action' failed on the 'required' tag" });
    if (!this.booted) return noSimulator();
    if (body.value.action === 'type' && !body.value.text) return json(400, { error: 'type needs text' });
    if (!simActions.includes(body.value.action)) return json(400, { error: 'action must be tap, double_tap, long_press, swipe, type or button' });
    return json(200, { action: body.value.action });
  }
}

function element(label: string, kind: string, left: number, top: number, width: number, height: number, extra: { id?: string; clickable?: boolean; editable?: boolean } = {}) {
  return {
    label, id: extra.id ?? '', class: kind, clickable: extra.clickable ?? false, editable: extra.editable ?? false,
    x: left + Math.floor(width / 2), y: top + Math.floor(height / 2), bounds: `[${left},${top}][${left + width},${top + height}]`,
  };
}

function noSimulator(): Reply {
  return json(409, { error: 'no simulator is booted', next_step: 'boot one with /sim/boot' });
}

function notFound(): Reply {
  return { status: 404, headers: { 'content-type': 'text/plain' }, body: '404 page not found' };
}
