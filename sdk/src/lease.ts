import { centre, inputCalls, refLine, roundActSteps, snapshotFromEmulator, unsupported } from './adapter.ts';
import { planInstall, type AppSource } from './apps.ts';
import { AgentInfraError, type ErrorCode } from './errors.ts';
import { classifyConflict } from './conflicts.ts';
import { base64ToBytes, bytesToBase64, imageInfo } from './images.ts';
import { capabilitiesOf, dialectOf, machineKind } from './kinds.ts';
import { sleep, type RawResponse, type Transport } from './transport.ts';
import type {
  ActResult,
  ActStep,
  CapabilitySet,
  Dialect,
  EndReason,
  ExecResult,
  FileList,
  FileStat,
  FileWritten,
  Fold,
  InputAction,
  InstalledApp,
  LeaseActivity,
  LeaseAppInstalled,
  LeaseState,
  LeaseView,
  MachineKind,
  Orientation,
  PostureRequest,
  PostureResult,
  Recording,
  RecordingStarted,
  Region,
  ScreenSize,
  ScreenTarget,
  SimBooted,
  SimBootRequest,
  SimDevice,
  UiSnapshot,
  WaitRequest,
  WaitResult,
  WindowInfo,
} from './types.ts';

export interface LeaseHost {
  readonly transport: Transport;
  readonly notReadyTimeoutMs: number;
  fetchView(id: string, waitSeconds: number, signal?: AbortSignal): Promise<LeaseView>;
  extendView(id: string, seconds: number): Promise<LeaseView>;
  releaseView(id: string): Promise<LeaseView>;
  startRecording(id: string, view?: ScreenTarget): Promise<RecordingStarted>;
  stopRecording(id: string): Promise<Recording>;
  installApp(id: string, source: string): Promise<LeaseAppInstalled>;
  activity(id: string, options: { offset?: number }): Promise<LeaseActivity>;
  forget(lease: Lease): void;
}

export interface WaitOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (view: LeaseView) => void;
}

interface CallOptions {
  json?: unknown;
  body?: Uint8Array | string;
  headers?: Record<string, string>;
  query?: Record<string, string | number | undefined>;
  timeoutMs?: number;
  minTimeoutMs?: number;
  idempotent?: boolean;
}

export interface Screenshot {
  data: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
  screen?: ScreenSize;
}

export interface LookResult extends Screenshot {
  scale: number;
  screen: ScreenSize;
  target: ScreenTarget;
  tree?: UiSnapshot;
  // Why the tree is missing when the machine could not read it; the screenshot is still good.
  treeError?: { code: ErrorCode; message: string };
  // A region's top-left corner in screen points: screen x = origin.x + pixel x * scale.
  origin?: { x: number; y: number };
}

export interface DeviceLogs {
  text: string;
  data: Uint8Array;
  nextOffset: number;
  size: number;
}

const settingUp: LeaseState[] = ['queued', 'provisioning'];
const folds: Fold[] = ['folded', 'book', 'unfolded'];
const orientations: Orientation[] = ['portrait', 'landscape'];
const finished: LeaseState[] = ['releasing', 'ended', 'failed'];
// How long a Simulator call may take: a boot, and the calls made while one runs, which wait for it to finish.
const simulatorBootWaitMs = 6 * 60_000;

export class Lease {
  view: LeaseView;
  readonly kind: MachineKind;
  readonly dialect: Dialect;
  readonly process: ProcessAPI;
  readonly fs: FilesAPI;
  readonly screen: ScreenAPI;
  readonly input: InputAPI;
  readonly ui: UiAPI;
  readonly apps: AppsAPI;
  readonly simulator: SimulatorAPI;
  private readonly host: LeaseHost;

  constructor(host: LeaseHost, view: LeaseView) {
    this.host = host;
    this.view = view;
    this.kind = machineKind(view.id, view.template);
    this.dialect = dialectOf(this.kind);
    this.process = new ProcessAPI(this);
    this.fs = new FilesAPI(this);
    this.screen = new ScreenAPI(this);
    this.input = new InputAPI(this);
    this.ui = new UiAPI(this);
    this.apps = new AppsAPI(this);
    this.simulator = new SimulatorAPI(this);
  }

  get id(): string {
    return this.view.id;
  }

  get state(): LeaseState {
    return this.view.state;
  }

  get template(): string {
    return this.view.template;
  }

  get ready(): boolean {
    return this.view.state === 'ready';
  }

  get expiresAt(): Date | undefined {
    return this.view.expires_at ? new Date(this.view.expires_at) : undefined;
  }

  get releaseReason(): EndReason | undefined {
    return this.view.release_reason;
  }

  get capabilities(): CapabilitySet {
    return capabilitiesOf(this.view, this.kind);
  }

  update(view: LeaseView): this {
    // List and extend answers carry no token; keep the one from create or GET.
    this.view = { ...view, token: view.token ?? (finished.includes(view.state) ? undefined : this.view.token) };
    return this;
  }

  async refresh(): Promise<this> {
    return this.update(await this.host.fetchView(this.id, 0));
  }

  async waitUntilReady(options: WaitOptions = {}): Promise<this> {
    const deadline = Date.now() + (options.timeoutMs ?? 15 * 60_000);
    while (settingUp.includes(this.state)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return this;
      const waitSeconds = Math.min(60, Math.floor(remaining / 1000));
      if (waitSeconds < 1) await sleep(Math.min(remaining, 200), options.signal);
      this.update(await this.host.fetchView(this.id, waitSeconds, options.signal));
      options.onProgress?.(this.view);
    }
    if (finished.includes(this.state)) throw this.endedError();
    return this;
  }

  async extend(seconds: number): Promise<this> {
    return this.update(await this.host.extendView(this.id, seconds));
  }

  async release(): Promise<this> {
    this.update(await this.host.releaseView(this.id));
    this.host.forget(this);
    return this;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (finished.includes(this.state)) return;
    try {
      await this.release();
    } catch (error) {
      if (!(error instanceof AgentInfraError && error.code === 'NOT_FOUND')) throw error;
    }
  }

  async look(options: { target?: ScreenTarget; maxEdge?: number; tree?: boolean; region?: Region } = {}): Promise<LookResult> {
    const target = options.target ?? 'screen';
    if (options.region) {
      // A macOS desktop region at the display's full resolution, to read small text; no tree.
      const region = options.region;
      const shot = await this.screen.screenshot({ target, region, maxWidth: options.maxEdge ?? 1280 });
      return { ...shot, screen: { width: region.width, height: region.height }, origin: { x: region.x, y: region.y }, target, scale: region.width / shot.width };
    }
    const phone = target === 'simulator' || this.kind !== 'macos' && this.kind !== 'linux';
    const maxEdge = options.maxEdge ?? (phone ? 1024 : 1280);
    const known = target === 'simulator' ? this.simulator.size : await this.screen.size();
    const ratio = known ? known.width / known.height : 0.46;
    const maxWidth = ratio >= 1 ? maxEdge : Math.floor(maxEdge * ratio);
    let shot = await this.screen.screenshot({ target, maxWidth });
    // A simulator leased directly has no known size, so it is asked for as a portrait phone: a landscape screen (an
    // unfolded iPhone Duo) would come back under half maxEdge wide, so it is asked for again.
    if (!known && shot.screen && shot.screen.width > shot.screen.height && shot.width >= maxWidth && maxWidth < maxEdge) {
      shot = await this.screen.screenshot({ target, maxWidth: maxEdge });
    }
    const screen = shot.screen ?? known ?? { width: shot.width, height: shot.height };
    const result: LookResult = { ...shot, screen, target, scale: shot.width > 0 ? screen.width / shot.width : 1 };
    if ((target === 'simulator' || this.capabilities.tree) && options.tree !== false) {
      try {
        result.tree = await this.ui.snapshot({ target });
      } catch (error) {
        // The screenshot came back, so only the tree failed: a toolbox without it (404: macOS before node-remote-client
        // #3997, the simulator's before #4010), or one the machine could not read (5xx: no Accessibility grant, an app
        // too slow to answer, WebDriverAgent failing).
        if (!(error instanceof AgentInfraError) || (error.status !== 404 && (error.status ?? 0) < 500)) throw error;
        result.treeError = { code: error.code, message: error.message };
      }
    }
    return result;
  }

  // Every app's windows on a macOS desktop: title, frame, focused, minimized.
  async windows(): Promise<WindowInfo[]> {
    if (this.kind !== 'macos') throw unsupported(this.kind, 'the window list', 'windows are listed on macOS desktops');
    return (await this.call('GET', '/windows')).json<WindowInfo[]>();
  }

  // What agents did on the lease, one entry per toolbox call whichever client made it: live while it is ready, the copy
  // kept at release once it ended. Pass nextOffset as offset to read only what was added since.
  async activity(options: { offset?: number } = {}): Promise<LeaseActivity> {
    return this.host.activity(this.id, options);
  }

  // Records the screen (a real phone's too), or a macOS lease's booted iOS Simulator, on the machine until stopRecording,
  // the lease's end or an hour. The service keeps each recording (lease.view.recordings, each with the url that downloads it).
  async startRecording(options: { view?: ScreenTarget } = {}): Promise<RecordingStarted> {
    if (options.view === 'simulator' && this.kind !== 'macos') throw unsupported(this.kind, 'recording the iOS Simulator', 'record the whole screen: view screen');
    return this.host.startRecording(this.id, options.view);
  }

  async stopRecording(): Promise<Recording> {
    return this.host.stopRecording(this.id);
  }

  async installThroughService(source: string): Promise<LeaseAppInstalled> {
    return this.host.installApp(this.id, source);
  }

  async deviceLogs(options: { offset?: number } = {}): Promise<DeviceLogs> {
    if (this.dialect === 'lnrc') throw unsupported(this.kind, 'device logs', 'lease a real device or android-emulator with deviceLogs: true');
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    let response: RawResponse;
    try {
      response = await this.call('GET', '/device-logs', { query: { offset }, timeoutMs: 5 * 60_000 });
    } catch (error) {
      if (!(error instanceof AgentInfraError) || error.code !== 'NOT_FOUND') throw error;
      throw new AgentInfraError('NOT_FOUND', `lease ${this.id} keeps no device logs`, { status: 404, nextStep: 'create the lease with deviceLogs: true', details: { leaseId: this.id }, cause: error });
    }
    const reported = Number(response.headers.get('x-log-size') ?? NaN);
    const size = Number.isFinite(reported) ? reported : offset + response.body.length;
    // A read can end inside a UTF-8 character: leave its first bytes for the next read rather than decode them as U+FFFD.
    const body = response.body.subarray(0, completeUtf8Length(response.body));
    const nextOffset = Math.min(offset, size) + body.length;
    return { text: new TextDecoder().decode(body), data: body, nextOffset, size: Math.max(size, nextOffset) };
  }

  requireCapability(name: 'exec' | 'files' | 'tree' | 'simulator' | 'screen' | 'input', what: string, nextStep = ''): void {
    if (!this.capabilities[name]) throw unsupported(this.kind, what, nextStep);
  }

  async call(method: string, path: string, options: CallOptions = {}): Promise<RawResponse> {
    const token = await this.toolboxToken();
    let url = (this.view.toolbox_url || `${this.host.transport.options.baseUrl}/v1/leases/${encodeURIComponent(this.id)}/toolbox`) + path;
    const query = Object.entries(options.query ?? {}).filter(([, value]) => value !== undefined && value !== '');
    if (query.length > 0) url += '?' + new URLSearchParams(query.map(([key, value]): [string, string] => [key, String(value)])).toString();
    const deadline = Date.now() + this.host.notReadyTimeoutMs;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.host.transport.request({
          method,
          url,
          context: `${method} ${path} on ${this.id}`,
          authorization: `Bearer ${token}`,
          json: options.json,
          body: options.body,
          headers: options.headers,
          timeoutMs: options.minTimeoutMs ? Math.max(options.minTimeoutMs, options.timeoutMs ?? this.host.transport.options.timeoutMs) : options.timeoutMs,
          idempotent: options.idempotent ?? method === 'GET',
        });
      } catch (error) {
        if (error instanceof AgentInfraError && error.details.serverCode === 'INSUFFICIENT_CREDITS') {
          // The proxy answers 402 only for a lease that ended credits_exhausted.
          this.update({ ...this.view, state: 'ended', release_reason: 'credits_exhausted' });
          const ended = this.endedError();
          throw new AgentInfraError(error.code, error.message, { status: error.status, nextStep: ended.nextStep, details: { ...error.details, ...ended.details }, cause: error });
        }
        if (!(error instanceof AgentInfraError) || error.status !== 409) throw error;
        await this.explainConflict(error, deadline, attempt);
      }
    }
  }

  // toolbox_url comes from the server: it gets the lease token, never the account's credentials. List answers carry no
  // token, and a lease has none until it is ready.
  private async toolboxToken(): Promise<string> {
    if (!this.view.token) await this.refresh();
    if (finished.includes(this.state)) throw this.endedError();
    if (!this.view.token) {
      throw new AgentInfraError('LEASE_NOT_READY', `lease ${this.id} is ${this.state} and has no lease token for toolbox calls yet`, {
        nextStep: `wait for it: await lease.waitUntilReady(), or client.leases.get('${this.id}', { wait: 60 })`,
        details: { leaseId: this.id },
      });
    }
    return this.view.token;
  }

  // A 409 means the proxy saw a lease that is not ready, the machine was not prepared yet, or a real conflict.
  private async explainConflict(error: AgentInfraError, deadline: number, attempt: number): Promise<void> {
    const kind = classifyConflict(error);
    if (kind === 'lease_expired') {
      // The proxy saw expires_at pass; GET may say ready for up to 15 s more, until the sweeper ends the lease.
      this.update({ ...this.view, state: 'ended', release_reason: 'expired' });
      throw this.endedError();
    }
    if (kind !== 'lease_state' && kind !== 'not_prepared') throw error;
    await this.refresh();
    if (finished.includes(this.state)) throw this.endedError();
    if (settingUp.includes(this.state) || Date.now() >= deadline) {
      throw new AgentInfraError('LEASE_NOT_READY', `lease ${this.id} is ${this.state}, and its machine is not ready for toolbox calls yet`, {
        status: 409,
        details: { leaseId: this.id },
      });
    }
    await sleep(Math.min(2000, 100 * 2 ** attempt));
  }

  endedError(): AgentInfraError {
    const reason = this.view.release_reason;
    const failed = this.state === 'failed';
    const nextSteps: Record<string, string> = {
      idle: 'create a new lease; act more often or raise idle_timeout_seconds',
      expired: 'create a new lease; call extend before it expires next time',
      device_lost: 'create a new lease; the phone stopped answering',
      no_capacity: 'create a new lease later, or pick another os_version or device',
      credits_exhausted: 'add credits to the LambdaTest account, then create a new lease',
      billing_unavailable: 'create a new lease in a few seconds; if it ends billing_unavailable again, try another template or tell the person (billing is not set up for it)',
      setup_failed: 'create a new lease',
      user: 'create a new lease',
    };
    const detail = this.view.failure_reason ? `: ${this.view.failure_reason}` : '';
    return new AgentInfraError(failed ? 'LEASE_FAILED' : 'LEASE_ENDED', `lease ${this.id} ${failed ? 'failed' : this.state === 'releasing' ? 'is releasing' : 'ended'}${reason ? ` (${reason})` : ''}${detail}`, {
      status: 409,
      nextStep: (reason && nextSteps[reason]) || 'create a new lease',
      details: { leaseId: this.id, ...(reason ? { releaseReason: reason } : {}) },
    });
  }
}

export class ProcessAPI {
  private readonly lease: Lease;

  constructor(lease: Lease) {
    this.lease = lease;
  }

  async exec(command: string, options: { cwd?: string; env?: Record<string, string>; timeoutSeconds?: number } = {}): Promise<ExecResult> {
    this.lease.requireCapability('exec', 'exec');
    const timeoutSeconds = options.timeoutSeconds ?? 60;
    const response = await this.lease.call('POST', '/exec', {
      json: { command, cwd: options.cwd, env: options.env, timeout_seconds: options.timeoutSeconds },
      timeoutMs: timeoutSeconds * 1000 + 30_000,
      idempotent: false,
    });
    return response.json<ExecResult>();
  }
}

export class FilesAPI {
  private readonly lease: Lease;

  constructor(lease: Lease) {
    this.lease = lease;
  }

  // offset and length read part of a file (macOS), to pull a large one in pieces.
  async read(path: string, options: { offset?: number; length?: number } = {}): Promise<Uint8Array> {
    this.lease.requireCapability('files', 'files');
    if ((options.offset !== undefined || options.length !== undefined) && this.lease.kind !== 'macos') {
      throw unsupported(this.lease.kind, 'reading part of a file', 'read the whole file, or use exec with tail -c and head -c');
    }
    return (await this.lease.call('GET', '/files', { query: { path, offset: options.offset, length: options.length } })).body;
  }

  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.read(path));
  }

  async write(path: string, data: Uint8Array | string): Promise<FileWritten> {
    this.lease.requireCapability('files', 'files');
    const body = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    return (await this.lease.call('PUT', '/files', { query: { path }, body, timeoutMs: 15 * 60_000, idempotent: true })).json<FileWritten>();
  }

  async list(path = '~'): Promise<FileList> {
    this.lease.requireCapability('files', 'files');
    return (await this.lease.call('GET', '/files/list', { query: { path } })).json<FileList>();
  }

  async stat(path: string): Promise<FileStat> {
    this.requireMacOS('stat');
    return (await this.lease.call('GET', '/files/stat', { query: { path } })).json<FileStat>();
  }

  // Removes a file, or with recursive a directory and what is in it; a missing path is not an error.
  async remove(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    this.requireMacOS('delete');
    await this.lease.call('DELETE', '/files', { query: { path, recursive: options.recursive ? 'true' : undefined }, idempotent: true });
  }

  async move(from: string, to: string): Promise<void> {
    this.requireMacOS('move');
    await this.lease.call('POST', '/files/move', { json: { from, to } });
  }

  // Creates a directory and any missing parents.
  async mkdir(path: string): Promise<void> {
    this.requireMacOS('mkdir');
    await this.lease.call('POST', '/files/mkdir', { json: { path }, idempotent: true });
  }

  private requireMacOS(what: string): void {
    this.lease.requireCapability('files', 'files');
    if (this.lease.kind !== 'macos') throw unsupported(this.lease.kind, `file ${what}`, 'use exec (rm, mv, mkdir -p, stat)');
  }
}

export class ScreenAPI {
  private readonly lease: Lease;

  constructor(lease: Lease) {
    this.lease = lease;
  }

  async size(): Promise<ScreenSize> {
    return (await this.lease.call('GET', '/screen')).json<ScreenSize>();
  }

  // region (macOS, screen points) cuts out part of the screen at the display's full resolution.
  async screenshot(options: { target?: ScreenTarget; maxWidth?: number; region?: Region } = {}): Promise<Screenshot> {
    const simulator = options.target === 'simulator';
    if (simulator) this.lease.requireCapability('simulator', 'the iOS Simulator', 'lease a macOS template');
    const region = options.region;
    if (region && (simulator || this.lease.kind !== 'macos')) throw unsupported(this.lease.kind, 'a screenshot region', 'regions are for macOS desktops');
    const query = { max_width: options.maxWidth, x: region?.x, y: region?.y, width: region?.width, height: region?.height };
    const response = await this.lease.call('GET', simulator ? '/sim/screenshot' : '/screenshot', { query, timeoutMs: simulator ? simulatorBootWaitMs : undefined });
    const info = imageInfo(response.body);
    const shot: Screenshot = { data: response.body, mimeType: info.mimeType, width: info.width, height: info.height };
    const width = Number(response.headers.get('x-device-width'));
    const height = Number(response.headers.get('x-device-height'));
    if (width > 0 && height > 0) shot.screen = { width, height };
    return shot;
  }

  async rotate(orientation: Orientation): Promise<Orientation> {
    if (this.lease.dialect === 'lnrc') throw unsupported(this.lease.kind, 'rotation', 'a desktop and the iOS Simulator keep their orientation; rotate on a real phone or android-emulator lease');
    const response = await this.lease.call('POST', '/orientation', { json: { orientation } });
    return response.json<{ orientation: Orientation }>().orientation;
  }

  // Folds a foldable phone (an iPhone Duo) and/or rotates the screen; the phone folds first, then rotates.
  async setPosture(posture: PostureRequest): Promise<PostureResult> {
    const { fold, orientation } = posture;
    if (fold === undefined && orientation === undefined) throw new AgentInfraError('INVALID_ARGUMENT', 'setPosture takes fold, orientation or both');
    if (fold !== undefined && !folds.includes(fold)) throw new AgentInfraError('INVALID_ARGUMENT', `fold must be one of ${folds.join(', ')}, not "${String(fold)}"`);
    if (orientation !== undefined && !orientations.includes(orientation)) {
      throw new AgentInfraError('INVALID_ARGUMENT', `orientation must be one of ${orientations.join(', ')}, not "${String(orientation)}"`);
    }
    if (fold !== undefined) this.requireFold();
    if (orientation !== undefined && this.lease.dialect === 'lnrc') {
      throw unsupported(this.lease.kind, 'rotation', 'a desktop and the iOS Simulator keep their orientation; rotate on a real phone or android-emulator lease');
    }
    // Orientation alone goes to /orientation, which every phone and the emulator serve; /posture only a foldable's.
    if (fold === undefined) return { orientation: await this.rotate(orientation!) };
    const response = await this.lease.call('POST', '/posture', { json: { fold, orientation } });
    return response.json<PostureResult>();
  }

  private requireFold(): void {
    if (this.lease.capabilities.fold) return;
    throw new AgentInfraError('UNSUPPORTED_ON_MACHINE', `this ${this.lease.view.device || this.lease.kind} does not fold`, {
      nextStep: 'use orientation alone, or lease a foldable: device "iPhone Duo"',
    });
  }
}

export class InputAPI {
  private readonly lease: Lease;

  constructor(lease: Lease) {
    this.lease = lease;
  }

  async send(action: InputAction, options: { target?: ScreenTarget } = {}): Promise<void> {
    const target = options.target ?? 'screen';
    const calls = inputCalls(this.lease.dialect, this.lease.kind, target, action);
    for (const call of calls) await this.lease.call('POST', call.path, { json: call.body, ...(call.minTimeoutMs ? { minTimeoutMs: call.minTimeoutMs } : {}) });
  }

  tap(x: number, y: number, options?: { target?: ScreenTarget }): Promise<void> {
    return this.send({ action: 'tap', x, y }, options);
  }

  doubleTap(x: number, y: number, options?: { target?: ScreenTarget }): Promise<void> {
    return this.send({ action: 'double_tap', x, y }, options);
  }

  longPress(x: number, y: number, durationMs?: number, options?: { target?: ScreenTarget }): Promise<void> {
    return this.send({ action: 'long_press', x, y, ...(durationMs ? { duration_ms: durationMs } : {}) }, options);
  }

  rightClick(x: number, y: number): Promise<void> {
    return this.send({ action: 'right_click', x, y });
  }

  swipe(x: number, y: number, x2: number, y2: number, durationMs?: number, options?: { target?: ScreenTarget }): Promise<void> {
    return this.send({ action: 'swipe', x, y, x2, y2, ...(durationMs ? { duration_ms: durationMs } : {}) }, options);
  }

  scroll(x: number, y: number, amount: number): Promise<void> {
    return this.send({ action: 'scroll', x, y, amount });
  }

  type(text: string, options?: { target?: ScreenTarget }): Promise<void> {
    return this.send({ action: 'type', text }, options);
  }

  key(key: string, options?: { target?: ScreenTarget }): Promise<void> {
    return this.send({ action: 'key', key }, options);
  }
}

export class UiAPI {
  private readonly lease: Lease;

  constructor(lease: Lease) {
    this.lease = lease;
  }

  // target 'simulator' reads a macOS lease's booted iOS Simulator (GET /sim/ui), in the points its input takes.
  async snapshot(options: { image?: boolean; target?: ScreenTarget } = {}): Promise<UiSnapshot> {
    this.require(options.target);
    if (this.lease.dialect === 'mb-emulator' || this.lease.dialect === 'lnrc') {
      const path = options.target === 'simulator' ? '/sim/ui' : this.lease.dialect === 'lnrc' ? '/ui' : '/android/ui';
      const snapshot = snapshotFromEmulator(await (await this.lease.call('GET', path)).json());
      if (options.image) {
        const shot = await this.lease.screen.screenshot({ target: options.target });
        snapshot.image_b64 = bytesToBase64(shot.data);
      }
      return snapshot;
    }
    return (await this.lease.call('GET', '/ui/snapshot', { query: { image: options.image ? 'jpeg' : undefined } })).json<UiSnapshot>();
  }

  async act(steps: ActStep[], options: { settle?: boolean; target?: ScreenTarget } = {}): Promise<ActResult> {
    this.require(options.target);
    if (steps.length === 0 || steps.length > 20) throw new AgentInfraError('INVALID_ARGUMENT', 'act takes 1 to 20 steps');
    if (this.lease.dialect === 'mb-device') {
      return (await this.lease.call('POST', '/ui/act', { json: { steps: roundActSteps(steps), settle: options.settle } })).json<ActResult>();
    }
    return this.actOnEmulator(steps, options.target);
  }

  async wait(request: WaitRequest, options: { target?: ScreenTarget } = {}): Promise<WaitResult> {
    this.require(options.target);
    if (this.lease.dialect === 'mb-device') {
      return (await this.lease.call('POST', '/ui/wait', { json: request, timeoutMs: (request.timeout_ms ?? 5000) + 20_000 })).json<WaitResult>();
    }
    const started = Date.now();
    const timeout = Math.min(request.timeout_ms ?? 5000, 15_000);
    for (;;) {
      const snapshot = await this.snapshot({ target: options.target });
      // As the phone toolbox matches: the label, or a label that contains it ("Fetching…" holds "Fetching"), any case.
      const wanted = (text: string) => text.toLowerCase().split(/\s+/).join(' ');
      const present = (text: string) =>
        snapshot.refs.some((ref) => ref.text === text || ref.desc === text || wanted(ref.text ?? '').includes(wanted(text)) || wanted(ref.desc ?? '').includes(wanted(text)));
      const ok = (!request.text || present(request.text)) && (!request.gone || !present(request.gone));
      if (ok || Date.now() - started >= timeout) return { ...snapshot, ok, waited_ms: Date.now() - started };
      await sleep(250);
    }
  }

  private require(target: ScreenTarget = 'screen'): void {
    if (target === 'simulator') {
      if (this.lease.kind !== 'macos') throw unsupported(this.lease.kind, 'the iOS Simulator', 'lease a macOS template to use the iOS Simulator');
      return;
    }
    this.lease.requireCapability('tree', 'the UI tree', this.lease.kind === 'real-ios' ? 'use look() and coordinates; the iPhone toolbox has no UI tree yet' : 'use look() and coordinates');
  }

  // The emulator, desktops and the simulator have no /ui/act: run the steps here against a fresh tree, stopping at the
  // first failure.
  private async actOnEmulator(steps: ActStep[], target?: ScreenTarget): Promise<ActResult> {
    const before = await this.snapshot({ target });
    let current = before;
    const effects: unknown[] = [];
    const fail = (index: number, code: string, message: string) => new AgentInfraError(code, `act step ${index}: ${message}`, { status: 422, details: { step: index } });
    for (const [index, step] of steps.entries()) {
      const entries = Object.entries(step);
      if (entries.length !== 1) throw fail(index, 'INVALID_ARGUMENT', 'a step must have exactly one key');
      const [kind, value] = entries[0]!;
      const find = (predicate: (ref: UiSnapshot['refs'][number]) => boolean, label: string) => {
        const ref = current.refs.find(predicate);
        if (!ref) throw fail(index, 'ELEMENT_NOT_FOUND', `no element ${label}; call look() again`);
        return centre(ref);
      };
      switch (kind) {
        case 'tap': {
          const wanted = String(value).startsWith('@') ? String(value) : `@${String(value)}`;
          const point = find((ref) => ref.ref === wanted, wanted);
          await this.lease.input.tap(point.x, point.y, { target });
          break;
        }
        case 'tap_text': {
          const point = find((ref) => ref.text === value || ref.desc === value, `with text "${String(value)}"`);
          await this.lease.input.tap(point.x, point.y, { target });
          break;
        }
        case 'tap_xy': {
          const [x = 0, y = 0] = value as number[];
          await this.lease.input.tap(x, y, { target });
          break;
        }
        case 'fill': {
          const [ref, text] = value as string[];
          const point = find((item) => item.ref === ref, String(ref));
          await this.lease.input.tap(point.x, point.y, { target });
          await this.lease.input.type(text ?? '', { target });
          break;
        }
        case 'type':
          await this.lease.input.type(String(value), { target });
          break;
        case 'key':
          await this.lease.input.key(String(value), { target });
          break;
        case 'scroll': {
          if (target === 'simulator') throw fail(index, 'UNSUPPORTED_ON_MACHINE', 'scroll is not available in the iOS Simulator; use swipe');
          const size = await this.lease.screen.size();
          const amount = value === 'up' ? -5 : 5;
          if (value === 'left' || value === 'right') throw fail(index, 'UNSUPPORTED_ON_MACHINE', `horizontal scroll is not available on ${this.lease.kind}; use swipe`);
          await this.lease.input.scroll(Math.floor(size.width / 2), Math.floor(size.height / 2), amount);
          break;
        }
        case 'swipe': {
          const [x = 0, y = 0, x2 = 0, y2 = 0, duration] = value as number[];
          await this.lease.input.swipe(x, y, x2, y2, duration, { target });
          break;
        }
        case 'launch':
          await this.lease.apps.launch(String(value));
          break;
        default:
          throw fail(index, 'INVALID_ARGUMENT', `unknown step "${kind}"`);
      }
      effects.push({ step: index, kind });
      current = await this.snapshot({ target });
    }
    const beforeLines = before.refs.map(refLine);
    const afterLines = current.refs.map(refLine);
    return {
      ok: true,
      effects,
      settled: true,
      changed: { added: afterLines.filter((line) => !beforeLines.includes(line)), removed: beforeLines.filter((line) => !afterLines.includes(line)) },
    };
  }
}

export class AppsAPI {
  private readonly lease: Lease;

  constructor(lease: Lease) {
    this.lease = lease;
  }

  async install(source: AppSource): Promise<InstalledApp> {
    const plan = await planInstall(this.lease.kind, source);
    const timeoutMs = 15 * 60_000;
    switch (plan.mode) {
      case 'url':
        return (await this.lease.call('POST', '/apps/install', { json: { url: plan.url }, timeoutMs })).json<InstalledApp>();
      case 'lease-service': {
        const installed = await this.lease.installThroughService(plan.source);
        return { app_id: installed.app_id, platform: this.lease.kind === 'real-ios' ? 'ios' : 'android' };
      }
      case 'apk-upload':
        return (
          await this.lease.call('POST', '/apps/install', { body: plan.data, headers: { 'content-type': 'application/vnd.android.package-archive' }, timeoutMs })
        ).json<InstalledApp>();
      case 'simulator-zip': {
        const remote = `~/agent-apps/${plan.filename}`;
        await this.lease.fs.write(remote, plan.data);
        return this.lease.simulator.install(remote);
      }
    }
  }

  async launch(appId: string): Promise<void> {
    await this.lease.call('POST', '/apps/launch', { json: { app_id: appId } });
  }
}

export class SimulatorAPI {
  size: ScreenSize | undefined;
  private readonly lease: Lease;

  constructor(lease: Lease) {
    this.lease = lease;
  }

  async list(): Promise<SimDevice[]> {
    this.require();
    return (await this.lease.call('GET', '/sim/devices')).json<{ devices: SimDevice[] }>().devices;
  }

  async boot(request: { device?: string; osVersion?: string; udid?: string } = {}): Promise<SimBooted> {
    this.require();
    const body: SimBootRequest = { device: request.device, os_version: request.osVersion, udid: request.udid };
    const booted = (await this.lease.call('POST', '/sim/boot', { json: body, timeoutMs: simulatorBootWaitMs })).json<SimBooted>();
    this.size = { width: booted.width, height: booted.height };
    return booted;
  }

  async shutdown(): Promise<void> {
    this.require();
    throw unsupported(this.lease.kind, 'simulator shutdown', 'the toolbox has no shutdown yet; release the lease to get a fresh VM');
  }

  async openUrl(url: string): Promise<void> {
    this.require();
    await this.lease.call('POST', '/sim/openurl', { json: { url }, timeoutMs: simulatorBootWaitMs });
  }

  async install(remotePath: string): Promise<InstalledApp> {
    this.require();
    return (await this.lease.call('POST', '/sim/install', { json: { path: remotePath }, timeoutMs: 11 * 60_000 })).json<InstalledApp>();
  }

  async launch(bundleId: string): Promise<void> {
    this.require();
    await this.lease.call('POST', '/sim/launch', { json: { bundle_id: bundleId }, timeoutMs: simulatorBootWaitMs });
  }

  private require(): void {
    this.lease.requireCapability('simulator', 'the iOS Simulator', 'lease a macOS template to use the iOS Simulator');
  }
}

function completeUtf8Length(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return need > back ? bytes.length - back : bytes.length;
  }
  return bytes.length;
}
