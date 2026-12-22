import { bytes, header, json, parseJSON, type Reply } from '../http.ts';
import { solidPng, tinyJpeg } from '../images.ts';
import { homeScreen, loginScreen, refLine, type FixtureNode } from './fixtures.ts';
import { appIdFromName, fractionError, record, type Machine, type MachineRequest, type PrepareInput, type RecordedCall } from './machine.ts';

const maxTextLength = 1000;
const maxGestureMs = 10000;
const maxActSteps = 20;
const iosKeys = new Set(['home', 'volume_up', 'volume_down']);
const stepKinds = new Set(['tap', 'tap_text', 'type', 'key', 'scroll', 'launch', 'tap_xy', 'swipe', 'fill']);
const folds = new Set(['folded', 'book', 'unfolded']);

function coded(status: number, code: string, message: string, step?: number): Reply {
  const error: Record<string, unknown> = { code, message };
  if (step !== undefined) error.step = step;
  return json(status, { error });
}

class CodedError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class DeviceMachine implements Machine {
  readonly dialect = 'mb-device' as const;
  readonly calls: RecordedCall[] = [];
  readonly platform: 'android' | 'ios';
  readonly token: string;
  // An iPhone Duo: reports the fold capability at prepare and folds through POST /posture.
  readonly foldable: boolean;
  prepared = false;
  leaseId = '';
  epoch = 0;
  expiresAt = new Date(0);
  screenNodes: FixtureNode[] = loginScreen;
  rev = 1;
  installed = new Set<string>();

  constructor(platform: 'android' | 'ios', token: string, foldable = false) {
    this.platform = platform;
    this.token = token;
    this.foldable = foldable;
  }

  get size() {
    return this.platform === 'android' ? { width: 1080, height: 2340 } : { width: 390, height: 844 };
  }

  get capabilities(): string[] {
    if (this.platform === 'android') return ['screen', 'input', 'apps', 'ui'];
    return this.foldable ? ['screen', 'input', 'apps', 'fold'] : ['screen', 'input', 'apps'];
  }

  prepare(input: PrepareInput): void {
    this.prepared = true;
    this.leaseId = input.leaseId;
    this.epoch = input.epoch;
    this.expiresAt = input.expiresAt;
  }

  reset(): void {
    this.prepared = false;
    this.leaseId = '';
    this.epoch = 0;
    this.screenNodes = loginScreen;
    this.rev = 1;
    this.installed.clear();
  }

  handle(request: MachineRequest): Reply {
    if (header(request.headers, 'X-Toolbox-Token') !== this.token) return coded(401, 'UNAUTHORIZED', 'missing or invalid X-Toolbox-Token');
    record(this.calls, request);
    const route = `${request.method} ${request.path}`;
    if (route === 'GET /health') {
      return json(200, { status: 'ok', mode: this.prepared ? 'agent' : 'idle', lease_id: this.leaseId, epoch: this.epoch, platform: this.platform, cleanup_pending: false });
    }
    if (route === 'POST /prepare') {
      return json(200, { ready: true, platform: this.platform, screen: this.size, capabilities: this.capabilities, timings: { total_ms: 1200 } });
    }
    if (route === 'POST /release') return json(200, { ok: true, cleanup: 'started' });
    const leaseId = header(request.headers, 'X-Lease-Id');
    const epoch = header(request.headers, 'X-Lease-Epoch');
    if (!leaseId || !epoch) return coded(409, 'LEASE_EXPIRED', 'missing X-Lease-Id or X-Lease-Epoch');
    if (!this.prepared) return coded(409, 'LEASE_EXPIRED', 'no active lease on this device');
    if (leaseId !== this.leaseId || Number(epoch) !== this.epoch) return coded(409, 'LEASE_EXPIRED', 'lease id or epoch does not match the active lease');
    try {
      switch (route) {
        case 'POST /extend':
          return json(200, { ok: true, expires_at: this.expiresAt.toISOString() });
        case 'GET /screen':
          return json(200, this.size);
        case 'GET /screenshot':
          return bytes(200, 'image/png', solidPng(this.size.width, this.size.height), { 'X-Screenshot-Source': this.platform === 'ios' ? 'wda' : 'screencap' });
        case 'POST /input':
          return this.input(request);
        case 'POST /orientation': {
          const { orientation } = this.body(request);
          if (orientation !== 'portrait' && orientation !== 'landscape') throw new CodedError(400, 'INVALID_ARGS', 'orientation must be portrait or landscape');
          return json(200, { orientation });
        }
        case 'POST /posture':
          return this.setPosture(request);
        case 'POST /apps/install':
          return this.install(request);
        case 'POST /apps/launch': {
          const body = this.body(request);
          if (!body.app_id) throw new CodedError(400, 'INVALID_ARGS', 'app_id is required');
          if (!this.installed.has(body.app_id)) throw new CodedError(404, 'APP_NOT_INSTALLED', `${body.app_id} is not installed`);
          return json(200, { ok: true });
        }
        case 'GET /ui/snapshot':
          this.requireUI();
          if (request.query.get('image') && request.query.get('image') !== 'jpeg') throw new CodedError(400, 'INVALID_ARGS', 'image must be jpeg');
          return json(200, this.snapshot(request.query.get('image') === 'jpeg'));
        case 'POST /ui/act':
          return this.act(request);
        case 'POST /ui/wait':
          return this.wait(request);
      }
    } catch (error) {
      if (error instanceof CodedError) return coded(error.status, error.code, error.message);
      throw error;
    }
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: '404 page not found' };
  }

  private body(request: MachineRequest): any {
    const parsed = parseJSON(request.body);
    if (!parsed.ok) throw new CodedError(400, 'INVALID_ARGS', `invalid JSON body: ${parsed.error}`);
    return parsed.value;
  }

  private requireUI(): void {
    if (this.platform !== 'android') throw new CodedError(501, 'UNSUPPORTED', `the ui capability is not available on ${this.platform}`);
  }

  private input(request: MachineRequest): Reply {
    const body = this.body(request);
    const fraction = fractionError(body, ['x', 'y', 'x2', 'y2', 'duration_ms'], 'inputRequest');
    if (fraction) throw new CodedError(400, 'INVALID_ARGS', `invalid JSON body: ${fraction}`);
    const point = (name: string) => {
      if (typeof body[name] !== 'number') throw new CodedError(400, 'INVALID_ARGS', `${name} is required for ${body.action}`);
      if (body[name] < 0) throw new CodedError(400, 'INVALID_ARGS', `${name} must not be negative`);
    };
    const duration = body.duration_ms ?? 0;
    if (duration < 0 || duration > maxGestureMs) throw new CodedError(400, 'INVALID_ARGS', `duration_ms must be between 0 and ${maxGestureMs}`);
    switch (body.action) {
      case 'tap':
      case 'long_press':
        point('x');
        point('y');
        if (body.action === 'tap') this.tapAt(body.x, body.y);
        break;
      case 'swipe':
        ['x', 'y', 'x2', 'y2'].forEach(point);
        break;
      case 'type':
        if (!body.text) throw new CodedError(400, 'INVALID_ARGS', 'text is required for type');
        if (Buffer.byteLength(body.text) > maxTextLength) throw new CodedError(400, 'INVALID_ARGS', `text is longer than ${maxTextLength} bytes`);
        break;
      case 'key':
        if (!body.key) throw new CodedError(400, 'INVALID_ARGS', 'key is required for key');
        if (this.platform === 'ios' && !iosKeys.has(body.key)) throw new CodedError(501, 'UNSUPPORTED', `key "${body.key}" is not supported on ios`);
        break;
      default:
        throw new CodedError(400, 'INVALID_ARGS', `unknown action "${body.action}"`);
    }
    return json(200, { ok: true, duration_ms: 40 });
  }

  // The fold runs first, then the rotation; a fold on a phone that does not fold changes nothing.
  private setPosture(request: MachineRequest): Reply {
    const { fold, orientation } = this.body(request);
    if (fold === undefined && orientation === undefined) throw new CodedError(400, 'INVALID_ARGS', 'fold or orientation is required');
    if (fold !== undefined && !folds.has(fold)) throw new CodedError(400, 'INVALID_ARGS', 'fold must be folded, book or unfolded');
    if (orientation !== undefined && orientation !== 'portrait' && orientation !== 'landscape') throw new CodedError(400, 'INVALID_ARGS', 'orientation must be portrait or landscape');
    if (fold !== undefined && !this.foldable) throw new CodedError(501, 'UNSUPPORTED', 'this device does not fold');
    const result: Record<string, unknown> = { screen: this.size };
    if (fold !== undefined) result.fold = fold;
    if (orientation !== undefined) result.orientation = orientation;
    return json(200, result);
  }

  private install(request: MachineRequest): Reply {
    const body = this.body(request);
    if (typeof body.url !== 'string' || !body.url.startsWith('https://')) throw new CodedError(400, 'INVALID_ARGS', 'url must use https');
    const appId = appIdFromName(body.url);
    this.installed.add(appId);
    return json(200, { app_id: appId, platform: this.platform, duration_ms: 5200 });
  }

  private tapAt(x: number, y: number): void {
    const tapped = this.screenNodes.find((node) => x >= node.bounds[0] && x <= node.bounds[2] && y >= node.bounds[1] && y <= node.bounds[3]);
    if (tapped?.id.endsWith('/sign_in')) {
      this.screenNodes = homeScreen;
      this.rev++;
    }
  }

  private snapshot(image: boolean) {
    const body: Record<string, unknown> = {
      rev: this.rev,
      screen: { app: 'com.example', activity: '.MainActivity', orientation: 'portrait', keyboard: false, ...this.size },
      refs: this.screenNodes.map((node, index) => ({
        ref: `@e${index + 1}`,
        role: node.role,
        text: node.text,
        desc: node.desc,
        id: node.id,
        bounds: node.bounds,
        clickable: node.clickable,
        focused: false,
        editable: node.editable,
        checked: false,
      })),
      text: this.screenNodes.map(refLine).join('\n'),
      timings: { dump_ms: 120, state_ms: 30 },
    };
    if (image) body.image_b64 = tinyJpeg.toString('base64');
    return body;
  }

  private act(request: MachineRequest): Reply {
    this.requireUI();
    const body = this.body(request);
    if (!Array.isArray(body.steps) || body.steps.length === 0 || body.steps.length > maxActSteps) {
      throw new CodedError(400, 'INVALID_ARGS', `steps must hold 1 to ${maxActSteps} steps`);
    }
    const before = this.screenNodes.map(refLine);
    const effects: unknown[] = [];
    for (const [index, step] of (body.steps as Record<string, unknown>[]).entries()) {
      const keys = Object.keys(step);
      if (keys.length !== 1) return coded(400, 'INVALID_ARGS', 'a step must have exactly one key', index);
      const kind = keys[0]!;
      if (!stepKinds.has(kind)) return coded(400, 'INVALID_ARGS', `unknown step "${kind}"`, index);
      const value = step[kind];
      if ((kind === 'tap_xy' || kind === 'swipe') && !(value as unknown[]).every((item) => Number.isInteger(item))) {
        return coded(400, 'INVALID_ARGS', `${kind} takes ${kind === 'tap_xy' ? '[2]' : '[4 5]'} values`, index);
      }
      if (kind === 'tap') {
        const position = Number(String(value).replace(/^@?e/, '')) - 1;
        const node = this.screenNodes[position];
        if (!node) return coded(422, 'ELEMENT_NOT_FOUND', `no element ${String(value)} in the last snapshot`, index);
        this.tapAt(node.bounds[0] + 1, node.bounds[1] + 1);
      } else if (kind === 'tap_text') {
        const node = this.screenNodes.find((item) => item.text === value);
        if (!node) return coded(422, 'ELEMENT_NOT_FOUND', `no element with text "${String(value)}"`, index);
        this.tapAt(node.bounds[0] + 1, node.bounds[1] + 1);
      } else if (kind === 'tap_xy') {
        const [x, y] = value as number[];
        this.tapAt(x ?? 0, y ?? 0);
      } else if ((kind === 'type' || kind === 'fill') && Buffer.byteLength(String(Array.isArray(value) ? value[1] : value)) > maxTextLength) {
        return coded(400, 'INVALID_ARGS', `text is longer than ${maxTextLength} bytes`, index);
      }
      effects.push({ step: index, kind });
    }
    const after = this.screenNodes.map(refLine);
    return json(200, {
      ok: true,
      effects,
      settled: true,
      settle_ms: 300,
      changed: { added: after.filter((line) => !before.includes(line)), removed: before.filter((line) => !after.includes(line)) },
      timings: { act_ms: 80, settle_ms: 300 },
    });
  }

  private wait(request: MachineRequest): Reply {
    this.requireUI();
    const body = this.body(request);
    const present = (text: string) => this.screenNodes.some((node) => node.text === text || node.desc === text);
    let ok = true;
    if (body.text) ok = present(body.text);
    if (body.gone) ok = ok && !present(body.gone);
    return json(200, { ...this.snapshot(false), ok, waited_ms: ok ? 0 : Math.min(body.timeout_ms ?? 5000, 15000) });
  }
}
