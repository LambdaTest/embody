import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { apiError, bytes, json, parseJSON, type Reply } from './http.ts';
import { DeviceMachine } from './machines/device.ts';
import { EmulatorMachine } from './machines/emulator.ts';
import { LnrcMachine } from './machines/lnrc.ts';
import { appIdFromName, type Machine } from './machines/machine.ts';

export type LeaseState = 'queued' | 'provisioning' | 'ready' | 'recovering' | 'releasing' | 'ended' | 'failed';
export type EndReason = 'user' | 'expired' | 'idle' | 'setup_failed' | 'no_capacity' | 'device_lost' | 'billing_unavailable' | 'credits_exhausted';

export interface Catalog {
  macos_templates: string[];
  ubuntu: boolean;
  ios_simulator_versions: string[];
  ios_real_device_versions: string[];
  android_emulator_versions: string[];
  android_real_device_versions: string[];
}

export interface FakeUser {
  username: string;
  accessKey: string;
  orgId: number;
  userId: number;
  catalog: Catalog;
  credits?: { available: number; usedToday: number | null };
  concurrencyLimit?: number;
}

export interface Principal {
  user: FakeUser;
  actor: string;
}

export interface Timings {
  queueMs: number;
  provisionMs: number;
  prepareDelayMs: number;
  releaseMs: number;
  sweepMs: number;
  // LNRC presses and releases each typed key with 30 ms after each event: about 60 ms a character.
  typeMsPerCharacter: number;
}

export interface Clock {
  now(): number;
}

export interface FakeLease {
  id: string;
  user: FakeUser;
  template: string;
  osVersion: string;
  region: string;
  state: LeaseState;
  createdAt: number;
  provisioningAt: number;
  readyDueAt: number;
  readyAt?: number;
  expiresAt: number;
  ttlSeconds: number;
  idleTimeoutSeconds: number;
  lastActivityAt?: number;
  endedAt?: number;
  endReason?: EndReason;
  failureReason?: string;
  labels?: Record<string, string>;
  device?: string;
  app?: string;
  client?: Record<string, string>;
  name?: string;
  deviceLogs?: Buffer;
  activity?: Buffer; // the machine's activity log: a JSON line per toolbox call
  extensions?: { at: string; seconds: number; expires_at: string }[];
  epoch: number;
  recoveringSince?: number;
  recoveringUntil?: number;
  unusableMs: number;
  machine: Machine;
  prepareDueAt?: number;
  simulator?: { device?: string; os_version: string; udid?: string };
  recordingSince?: number; // while a screen recording runs
  recordings?: FakeRecording[];
}

export interface FakeRecording {
  name: string;
  started_at: string;
  seconds: number;
  size_bytes: number;
  saved_at: string;
  url: string;
}

export const defaultTimings: Timings = { queueMs: 50, provisionMs: 150, prepareDelayMs: 0, releaseMs: 0, sweepMs: 0, typeMsPerCharacter: 0 };

const defaultTTL = 1800;
const maxTTL = 21600;
const defaultIdle = 600;
const minSeconds = 60;
const maxIdle = 4 * 3600;
const idempotencyWindowMs = 24 * 3600 * 1000;
const tokenGraceSeconds = 300;
// A stopped recording's size here, where the real service keeps the machine's MP4 in S3.
const fakeRecordingBytes = 24;
const recordingNotFoundNextStep = "start one with POST /v1/leases/{id}/recording/start; the lease's recordings list the ones kept";
const crockford = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const failureReasons: Partial<Record<EndReason, string>> = {
  no_capacity: 'no free machine before the queue deadline',
  billing_unavailable: 'billing is not available for this template',
};

export interface LeaseServiceOptions {
  clock: Clock;
  timings: Timings;
  publicUrl: () => string;
  machineToken: string;
  deviceToken: string;
  codes: boolean;
  orgScope: boolean;
  idempotencyMismatch: boolean;
  failures: Record<string, EndReason>;
  region: string;
  deviceLogPageBytes: number;
}

export class LeaseService {
  readonly leases = new Map<string, FakeLease>();
  readonly options: LeaseServiceOptions;
  private readonly idempotency = new Map<string, { leaseId: string; fingerprint: string; at: number }>();
  private readonly tokenSecret = randomBytes(32);

  constructor(options: LeaseServiceOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.clock.now();
  }

  private error(status: number, message: string, nextStep: string, code: string): Reply {
    return apiError(status, message, nextStep, this.options.codes ? code : '');
  }

  templates(principal: Principal): Reply {
    const catalog = principal.user.catalog;
    return json(200, { templates: templatesOf(catalog), versions: versionsOf(catalog) });
  }

  create(principal: Principal, body: Buffer, idempotencyKey: string): Reply {
    let request: any = {};
    if (body.length > 0) {
      const parsed = parseJSON(body);
      if (!parsed.ok) return this.error(400, `invalid JSON body: ${parsed.error}`, '', 'INVALID_ARGUMENT');
      request = parsed.value ?? {};
    }
    const catalog = principal.user.catalog;
    let template = String(request.template ?? '');
    if (!templatesOf(catalog).includes(template)) {
      return this.error(400, `invalid lease request: template "${template}" is not available; GET /v1/templates lists yours`, '', 'INVALID_ARGUMENT');
    }
    // An iOS Simulator is a lease of the macOS template with its version, booted before ready.
    let simulator: FakeLease['simulator'];
    if (template === 'ios-simulator') {
      const iosVersion = request.os_version || catalog.ios_simulator_versions[0]!;
      if (!catalog.ios_simulator_versions.includes(iosVersion)) {
        return this.error(400, `invalid lease request: os_version "${iosVersion}" is not available for ios-simulator`, '', 'INVALID_ARGUMENT');
      }
      simulator = { device: request.device || undefined, os_version: iosVersion };
      template = catalog.macos_templates[0]!;
      request = { ...request, os_version: undefined, device: undefined };
    }
    const versions = versionsFor(catalog, template);
    let osVersion = '';
    if (!versions && request.os_version) {
      return this.error(400, `invalid lease request: os_version applies to the Android emulator and real devices, not ${template}`, '', 'INVALID_ARGUMENT');
    }
    if (versions) {
      osVersion = request.os_version || versions[0] || '';
      if (!versions.includes(osVersion)) {
        return this.error(400, `invalid lease request: os_version "${osVersion}" is not available for ${template}; available: [${versions.join(' ')}]`, '', 'INVALID_ARGUMENT');
      }
    }
    const ttl = request.ttl_seconds || defaultTTL;
    if (ttl < minSeconds || ttl > maxTTL) {
      return this.error(400, `invalid lease request: ttl_seconds must be between ${minSeconds} and ${maxTTL}`, '', 'INVALID_ARGUMENT');
    }
    const idle = request.idle_timeout_seconds || defaultIdle;
    if (idle < minSeconds || idle > maxIdle) {
      return this.error(400, `invalid lease request: idle_timeout_seconds must be between ${minSeconds} and ${maxIdle}`, '', 'INVALID_ARGUMENT');
    }
    if (request.labels && JSON.stringify(request.labels).length > 1024) {
      return this.error(400, 'invalid lease request: labels must be at most 1024 bytes of JSON', '', 'INVALID_ARGUMENT');
    }
    if ((request.device || request.app) && !template.startsWith('real-')) {
      return this.error(400, 'invalid lease request: device and app apply to real devices only', '', 'INVALID_ARGUMENT');
    }
    const name = typeof request.name === 'string' ? request.name.trim() : '';
    if (name.length > 128) return this.error(400, 'invalid lease request: name must be at most 128 characters', '', 'INVALID_ARGUMENT');
    if (request.device_logs && !versions) {
      return this.error(400, 'invalid lease request: device_logs is for real devices and emulators', '', 'INVALID_ARGUMENT');
    }
    if (request.app && !/^(lt:\/\/|https:\/\/)/.test(request.app)) {
      return this.error(400, 'invalid lease request: app must be an lt:// app storage ID or an https URL', '', 'INVALID_ARGUMENT');
    }

    const fingerprint = stableStringify(request);
    const idempotencyEntry = idempotencyKey ? `${principal.user.orgId}:${idempotencyKey}` : '';
    if (idempotencyEntry) {
      const existing = this.idempotency.get(idempotencyEntry);
      if (existing && this.now() - existing.at < idempotencyWindowMs) {
        if (this.options.idempotencyMismatch && existing.fingerprint !== fingerprint) {
          return apiError(409, 'Idempotency-Key was used with different parameters', 'use a new Idempotency-Key for a different lease', 'IDEMPOTENCY_MISMATCH');
        }
        const lease = this.leases.get(existing.leaseId)!;
        this.refresh(lease);
        return json(202, { ...this.view(lease, true), reused: true });
      }
    }

    const now = this.now();
    const { queueMs, provisionMs } = this.options.timings;
    const lease: FakeLease = {
      id: `lse-${leaseKind(template)}-${ulid(now)}`,
      user: principal.user,
      template,
      osVersion,
      region: this.options.region,
      state: 'queued',
      createdAt: now,
      provisioningAt: now + queueMs,
      readyDueAt: now + queueMs + provisionMs,
      expiresAt: now + 600_000,
      ttlSeconds: ttl,
      idleTimeoutSeconds: Math.min(idle, ttl),
      labels: request.labels,
      device: request.device,
      app: request.app,
      client: request.client,
      ...(name ? { name } : {}),
      ...(request.device_logs ? { deviceLogs: Buffer.alloc(0) } : {}),
      epoch: 0,
      unusableMs: 0,
      machine: this.newMachine(template, catalog, request.device),
      simulator,
    };
    this.leases.set(lease.id, lease);
    if (idempotencyEntry) this.idempotency.set(idempotencyEntry, { leaseId: lease.id, fingerprint, at: now });
    this.refresh(lease);
    return json(202, this.view(lease, true));
  }

  // As the service: unknown parameters are refused, and browser and runner sessions need browser=true.
  list(principal: Principal, query: URLSearchParams): Reply {
    for (const name of query.keys()) {
      if (!listParameters.includes(name)) return apiError(400, `unknown query parameter "${name}"`, `use ${listParameters.join(', ')}`);
    }
    let limit = 50;
    if (query.has('limit')) {
      limit = Number(query.get('limit'));
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) return apiError(400, 'limit must be 1 to 50', 'read further pages with before=<next_before>');
    }
    const browser = query.get('browser') ?? 'false';
    if (!['true', 'false', '1', '0'].includes(browser)) return apiError(400, 'browser must be true or false', 'add browser=true to include browser sessions');
    const statuses = listValues(query.getAll('status'));
    if (statuses.some((status) => !listStatuses.includes(status))) {
      return apiError(400, `invalid lease request: status must be one of [${listStatuses.join(' ')}]`);
    }
    const scope = query.get('scope') ?? '';
    if (scope === 'org' && !this.options.orgScope) {
      return apiError(403, "listing the org's leases is not enabled", 'list your own leases with scope=mine', 'ORG_SCOPE_DISABLED');
    }
    if (scope !== '' && scope !== 'mine' && scope !== 'org') return apiError(400, 'invalid lease request: scope must be mine or org');
    const agents = listValues(query.getAll('agent'));
    const search = (query.get('q') ?? '').trim().toLowerCase();
    const before = query.get('before') ?? '';
    const matching = [...this.leases.values()]
      .filter((lease) => (scope === 'org' ? lease.user.orgId === principal.user.orgId : lease.user === principal.user))
      .filter((lease) => browser === 'true' || browser === '1' || !sessionTemplates.includes(lease.template))
      .sort((a, b) => (a.id < b.id ? 1 : -1));
    matching.forEach((lease) => this.refresh(lease));
    const filtered = matching
      .filter((lease) => statuses.length === 0 || statuses.includes(listStatus(lease)))
      .filter((lease) => agents.length === 0 || agents.includes(lease.client?.ide ?? lease.labels?.agent ?? 'unknown'))
      .filter((lease) => !search || lease.id.toLowerCase().includes(search) || (lease.name ?? '').toLowerCase().includes(search));
    const page = filtered.filter((lease) => !before || lease.id < before).slice(0, limit);
    const body: Record<string, unknown> = { leases: page.map((lease) => this.view(lease, false)), total: filtered.length };
    if (page.length > 0) body.next_before = page[page.length - 1]!.id;
    return json(200, body);
  }

  // The org's leases, runner sessions left out; credits and the plan's limit come from the user.
  usage(principal: Principal): Reply {
    let running = 0;
    let queued = 0;
    for (const lease of this.leases.values()) {
      if (lease.user.orgId !== principal.user.orgId || sessionTemplates.includes(lease.template)) continue;
      this.refresh(lease);
      if (lease.state === 'ready' || lease.state === 'recovering' || lease.state === 'releasing') running++;
      if (lease.state === 'queued' || lease.state === 'provisioning') queued++;
    }
    const credits = principal.user.credits ?? { available: 100, usedToday: 0 };
    return json(200, {
      credits: { available: credits.available, used_today: credits.usedToday },
      concurrency: { running, queued, limit: principal.user.concurrencyLimit ?? 5 },
    });
  }

  async get(principal: Principal, id: string, waitParam: string | null): Promise<Reply> {
    const lease = this.owned(principal, id);
    if (!lease) return this.notFound();
    const waitSeconds = Math.min(Number.parseInt(waitParam ?? '', 10) || 0, 60);
    const deadline = Date.now() + waitSeconds * 1000;
    this.refresh(lease);
    while ((lease.state === 'queued' || lease.state === 'provisioning') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      this.refresh(lease);
    }
    return json(200, this.view(lease, true));
  }

  // One quiet minute once the lease is ready; the real service writes one per minute from the machine's samples.
  metrics(principal: Principal, id: string): Reply {
    const lease = this.owned(principal, id);
    if (!lease) return this.notFound();
    this.refresh(lease);
    const minutes =
      lease.readyAt === undefined
        ? []
        : [{ minute: new Date(Math.floor(lease.readyAt / 60_000) * 60_000).toISOString(), samples: 12, cpu_max_pct: 12.5, mem_max_bytes: 2_000_000_000,
            mem_total_bytes: 8_000_000_000, net_rx_bytes: 1_000_000, net_tx_bytes: 50_000, net_rx_peak_bps: 200_000, net_tx_peak_bps: 10_000, net_source: 'interface' }];
    const machineKind = lease.id.startsWith('lse-desktop-macos-') ? 'macos' : lease.template;
    return json(200, { lease_id: lease.id, machine_kind: machineKind, interval_seconds: 60, complete: lease.state === 'ended', minutes, next: null });
  }

  // The toolbox's GET /device-logs: a page from offset (the whole file without one), X-Log-Size the whole size now.
  readDeviceLogs(lease: FakeLease, offsetParam: string | null): Reply {
    if (!lease.deviceLogs) return json(404, { code: 'NOT_FOUND' });
    const data = lease.deviceLogs;
    const offset = Math.min(Math.max(Number.parseInt(offsetParam ?? '', 10) || 0, 0), data.length);
    const end = offsetParam === null ? data.length : Math.min(data.length, offset + this.options.deviceLogPageBytes);
    return bytes(200, 'text/plain; charset=utf-8', data.subarray(offset, end), { 'x-log-size': String(data.length) });
  }

  appendDeviceLogs(lease: FakeLease, text: string): void {
    if (!lease.deviceLogs) throw new Error(`lease ${lease.id} was not created with device_logs`);
    lease.deviceLogs = Buffer.concat([lease.deviceLogs, Buffer.from(text)]);
  }

  // A toolbox call's line in the lease's activity log, as a toolbox writes it: typed text kept only as its length.
  recordActivity(lease: FakeLease, method: string, path: string, query: URLSearchParams, status: number, body: Buffer): void {
    const parsed = body.length > 0 ? parseJSON(body) : { ok: false as const };
    const detail: Record<string, unknown> = { ...Object.fromEntries(query), ...(parsed.ok && parsed.value && typeof parsed.value === 'object' ? parsed.value : {}) };
    if (typeof detail.text === 'string') {
      detail.text_length = detail.text.length;
      delete detail.text;
    }
    const line = JSON.stringify({ time: iso(this.now()), method, path, status, duration_ms: 0, detail }) + '\n';
    lease.activity = Buffer.concat([lease.activity ?? Buffer.alloc(0), Buffer.from(line)]);
  }

  // GET /v1/leases/{id}/activity: a ready lease's log live, an ended lease's kept copy, from offset on.
  activityLog(principal: Principal, id: string, offsetParam: string | null): Reply {
    const offset = Number(offsetParam ?? 0);
    if (!Number.isInteger(offset) || offset < 0) return this.error(400, 'offset must be a byte count of zero or more', '', 'INVALID_ARGUMENT');
    const lease = this.owned(principal, id);
    if (!lease) return this.notFound();
    this.refresh(lease);
    if (lease.state !== 'ready' && lease.state !== 'ended') {
      return this.error(409, "the lease's activity log is read while the lease is ready or after it ended", 'read it once the lease is ready', 'ACTIVITY_NOT_READY');
    }
    if (lease.readyAt === undefined) return this.error(404, 'the lease has no activity log', '', 'ACTIVITY_NOT_FOUND');
    const data = lease.activity ?? Buffer.alloc(0);
    return bytes(200, 'application/x-ndjson', data.subarray(Math.min(offset, data.length)), { 'x-activity-size': String(data.length) });
  }

  // The capture the real service keeps at release.
  endedDeviceLogs(principal: Principal, id: string): Reply {
    const lease = this.owned(principal, id);
    if (!lease) return this.notFound();
    this.refresh(lease);
    if (lease.state !== 'ended' && lease.state !== 'failed') {
      return this.error(409, "the lease's device logs are kept when the lease ends", 'the device logs are available after the lease is released', 'DEVICE_LOGS_NOT_READY');
    }
    if (!lease.deviceLogs || lease.readyAt === undefined) return this.error(404, 'the lease has no device logs', 'create the lease with device_logs: true', 'DEVICE_LOGS_NOT_FOUND');
    return bytes(200, 'text/plain; charset=utf-8', lease.deviceLogs);
  }

  extend(principal: Principal, id: string, body: Buffer): Reply {
    const parsed = parseJSON(body);
    if (!parsed.ok) return this.error(400, `invalid JSON body: ${parsed.error}`, 'send {"seconds": 600}', 'INVALID_ARGUMENT');
    const seconds = Number(parsed.value?.seconds ?? 0);
    if (!(seconds > 0)) return this.error(400, 'invalid lease request: seconds must be positive', '', 'INVALID_ARGUMENT');
    const lease = this.owned(principal, id);
    if (!lease) return this.notFound();
    this.refresh(lease);
    if (lease.state !== 'ready' || lease.readyAt === undefined) {
      return this.error(409, 'lease is not ready', 'read the lease with GET /v1/leases/{id}', 'LEASE_NOT_READY');
    }
    lease.expiresAt = Math.min(lease.expiresAt + seconds * 1000, lease.readyAt + maxTTL * 1000);
    lease.extensions = [...(lease.extensions ?? []), { at: iso(this.now()), seconds, expires_at: iso(lease.expiresAt) }];
    return json(200, this.view(lease, false));
  }

  startRecording(principal: Principal, id: string, body: Buffer): Reply {
    const parsed = body.length === 0 ? { ok: true as const, value: {} } : parseJSON(body);
    if (!parsed.ok) return this.error(400, `invalid JSON body: ${parsed.error}`, 'send {"view": "screen"} or {"view": "simulator"}, or no body', 'INVALID_ARGUMENT');
    const view = parsed.value?.view || 'screen';
    const lease = this.owned(principal, id);
    if (!lease) return this.notFound();
    this.refresh(lease);
    const macOS = lease.machine instanceof LnrcMachine && lease.machine.os === 'darwin';
    if (view !== 'screen' && (view !== 'simulator' || !macOS)) {
      return this.error(400, 'invalid lease request: view must be screen, or simulator on a macOS lease', '', 'INVALID_ARGUMENT');
    }
    if (lease.state !== 'ready') return this.error(409, 'lease is not ready', 'read the lease with GET /v1/leases/{id}', 'LEASE_NOT_READY');
    if (lease.recordingSince !== undefined) {
      return apiError(409, 'a recording is already running on the lease', 'stop it first with POST /v1/leases/{id}/recording/stop, which keeps it', 'RECORDING_IN_PROGRESS');
    }
    lease.recordingSince = this.now();
    return json(200, { view, started_at: iso(lease.recordingSince) });
  }

  stopRecording(principal: Principal, id: string): Reply {
    const lease = this.owned(principal, id);
    if (!lease) return this.notFound();
    this.refresh(lease);
    if (lease.state !== 'ready') return this.error(409, 'lease is not ready', 'read the lease with GET /v1/leases/{id}', 'LEASE_NOT_READY');
    if (lease.recordingSince === undefined) return apiError(404, 'no such recording on the lease', recordingNotFoundNextStep, 'RECORDING_NOT_FOUND');
    return json(200, this.keepRecording(lease));
  }

  // The real service resolves lt:// as the caller and re-signs iPhone builds before the device installs them; here an
  // lt:// ID containing MISSING is not in app storage, and the rest install at once.
  installApp(principal: Principal, id: string, body: Buffer): Reply {
    const parsed = parseJSON(body);
    const source: unknown = parsed.ok ? parsed.value?.source : undefined;
    if (typeof source !== 'string' || !/^(lt:\/\/|https:\/\/)/.test(source)) {
      return this.error(400, 'invalid install request: source must be an lt:// app storage ID or an https URL', 'send {"source": "lt://APP…"} or {"source": "https://…"}', 'INVALID_ARGUMENT');
    }
    const lease = this.owned(principal, id);
    if (!lease) return this.notFound();
    this.refresh(lease);
    if (!(lease.machine instanceof DeviceMachine || lease.machine instanceof EmulatorMachine)) {
      return this.error(400, 'invalid install request: apps install through the lease service on real devices and the android-emulator only', 'install through the lease toolbox', 'INVALID_ARGUMENT');
    }
    if (lease.state !== 'ready') return this.error(409, 'lease is not ready', 'read the lease with GET /v1/leases/{id}', 'LEASE_NOT_READY');
    if (source.startsWith('lt://') && source.includes('MISSING')) {
      return apiError(400, `${source} is not in your account`, 'upload the app to LambdaTest app storage and use the lt:// ID it answers', 'APP_NOT_FOUND');
    }
    const appId = source.startsWith('lt://') ? `com.fake.${source.slice('lt://'.length).toLowerCase().replace(/[^a-z0-9]/g, '')}` : appIdFromName(new URL(source).pathname);
    lease.machine.installed.add(appId);
    this.touch(lease);
    return json(200, { app_id: appId, source });
  }

  // The fake keeps no video: a kept recording downloads as fakeRecordingBytes of zeros.
  recordingVideo(principal: Principal, id: string, name: string): Reply {
    const lease = this.owned(principal, id);
    if (!lease) return this.notFound();
    if (!lease.recordings?.some((recording) => recording.name === name)) {
      return apiError(404, 'no such recording on the lease', recordingNotFoundNextStep, 'RECORDING_NOT_FOUND');
    }
    return bytes(200, 'video/mp4', Buffer.alloc(fakeRecordingBytes));
  }

  release(principal: Principal, id: string): Reply {
    const lease = this.owned(principal, id);
    if (!lease) return this.notFound();
    this.refresh(lease);
    this.end(lease, 'user', this.now());
    this.refresh(lease);
    return json(200, this.view(lease, false));
  }

  find(id: string): FakeLease | undefined {
    const lease = this.leases.get(id);
    if (lease) this.refresh(lease);
    return lease;
  }

  touch(lease: FakeLease): void {
    lease.lastActivityAt = this.now();
  }

  setRecovering(lease: FakeLease, durationMs: number): void {
    this.refresh(lease);
    if (lease.state !== 'ready') throw new Error(`lease ${lease.id} is ${lease.state}, not ready`);
    lease.state = 'recovering';
    lease.recoveringSince = this.now();
    lease.recoveringUntil = this.now() + durationMs;
  }

  // The real service does this when the balance it reads after a 5-minute commit is 0 or less.
  exhaustCredits(lease: FakeLease): void {
    this.refresh(lease);
    if (lease.state !== 'ready' && lease.state !== 'recovering') throw new Error(`lease ${lease.id} is ${lease.state}, not running`);
    this.end(lease, 'credits_exhausted', this.now());
    this.refresh(lease);
  }

  verifyToken(token: string): string | undefined {
    const [payload, signature] = token.slice('ltl_'.length).split('.');
    if (!token.startsWith('ltl_') || !payload || !signature) return undefined;
    const expected = this.sign(payload);
    if (expected.length !== signature.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return undefined;
    const [leaseId, expiry] = Buffer.from(payload, 'base64url').toString('utf8').split('|');
    if (!leaseId || Number(expiry) * 1000 < this.now()) return undefined;
    return leaseId;
  }

  // Moves a lease along by the clock: queued → provisioning → ready (or failed), then expiry, idle and recovery.
  refresh(lease: FakeLease): void {
    const now = this.now();
    for (let changed = true; changed; ) {
      changed = false;
      if (lease.state === 'queued' && now >= lease.provisioningAt) {
        lease.state = 'provisioning';
        lease.expiresAt = lease.provisioningAt + 240_000;
        changed = true;
      }
      if (lease.state === 'provisioning' && now >= lease.readyDueAt) {
        const failure = this.options.failures[lease.template];
        if (failure) {
          lease.state = 'failed';
          lease.endReason = failure;
          lease.endedAt = lease.readyDueAt;
          lease.failureReason = failureReasons[failure] ?? 'setup did not finish: toolbox health check failed';
        } else {
          this.becomeReady(lease);
        }
        changed = true;
      }
      if (lease.prepareDueAt !== undefined && now >= lease.prepareDueAt && (lease.state === 'ready' || lease.state === 'recovering')) {
        this.prepareMachine(lease);
        lease.prepareDueAt = undefined;
      }
      if (lease.state === 'recovering' && lease.recoveringUntil !== undefined && now >= lease.recoveringUntil) {
        lease.unusableMs += lease.recoveringUntil - (lease.recoveringSince ?? lease.recoveringUntil);
        lease.state = 'ready';
        lease.lastActivityAt = now;
        lease.recoveringUntil = undefined;
        changed = true;
      }
      // The real sweeper ends expired leases every 15 s: until it runs, GET says ready and the proxy says expired.
      if ((lease.state === 'ready' || lease.state === 'recovering') && now >= lease.expiresAt + this.options.timings.sweepMs) {
        this.end(lease, 'expired', lease.expiresAt);
        changed = true;
      } else if (lease.state === 'ready' && now >= (lease.lastActivityAt ?? lease.readyAt ?? now) + lease.idleTimeoutSeconds * 1000) {
        this.end(lease, 'idle', (lease.lastActivityAt ?? lease.readyAt!) + lease.idleTimeoutSeconds * 1000);
        changed = true;
      }
      if (lease.state === 'releasing' && now >= (lease.endedAt ?? now) + this.options.timings.releaseMs) {
        lease.state = 'ended';
        lease.machine.reset();
        changed = true;
      }
    }
  }

  expiredUnswept(lease: FakeLease): boolean {
    return lease.state === 'ready' && this.now() >= lease.expiresAt;
  }

  expire(lease: FakeLease): void {
    this.refresh(lease);
    lease.expiresAt = this.now();
    this.refresh(lease);
  }

  view(lease: FakeLease, includeToken: boolean): Record<string, unknown> {
    const now = this.now();
    const view: Record<string, unknown> = {
      id: lease.id,
      state: lease.state,
      template: lease.template,
      region: lease.region,
      created_at: iso(lease.createdAt),
      seconds_left: 0,
      ttl_seconds: lease.ttlSeconds,
      idle_timeout_seconds: lease.idleTimeoutSeconds,
      toolbox_url: `${this.options.publicUrl()}/v1/leases/${lease.id}/toolbox`,
    };
    if (lease.osVersion) view.os_version = lease.osVersion;
    if (lease.readyAt !== undefined) view.ready_at = iso(lease.readyAt);
    if (lease.endedAt !== undefined) view.released_at = iso(lease.endedAt);
    if (lease.endReason) view.release_reason = lease.endReason;
    if (lease.state === 'failed' && lease.failureReason) view.failure_reason = lease.failureReason;
    if (lease.labels) view.labels = lease.labels;
    if (lease.client) view.client = lease.client;
    if (lease.name) view.name = lease.name;
    if (lease.deviceLogs) view.device_logs = true;
    if (lease.simulator) view.simulator = lease.simulator;
    if (lease.recordings) view.recordings = lease.recordings;
    if (lease.extensions) view.extensions = lease.extensions;
    if (lease.machine instanceof DeviceMachine) {
      if (lease.device) view.device = lease.device;
      if (lease.machine.prepared) {
        view.capabilities = lease.machine.capabilities;
        view.resolution = lease.machine.size;
      }
      if (lease.unusableMs > 0) view.unusable_seconds = Math.round(lease.unusableMs / 1000);
    }
    if (lease.state === 'ready' || lease.state === 'recovering') {
      view.expires_at = iso(lease.expiresAt);
      view.seconds_left = Math.max(0, Math.floor((lease.expiresAt - now) / 1000));
    }
    if (lease.state === 'ready') {
      view.last_activity_at = iso(lease.lastActivityAt ?? lease.readyAt!);
      if (includeToken && lease.readyAt !== undefined) view.token = this.issueToken(lease.id, lease.readyAt + (maxTTL + tokenGraceSeconds) * 1000);
    }
    return view;
  }

  private becomeReady(lease: FakeLease): void {
    lease.state = 'ready';
    lease.readyAt = lease.readyDueAt;
    lease.lastActivityAt = lease.readyAt;
    lease.expiresAt = lease.readyAt + lease.ttlSeconds * 1000;
    if (lease.machine instanceof DeviceMachine) lease.epoch = Math.floor(lease.readyAt / 1000);
    if (lease.machine instanceof LnrcMachine && this.options.timings.prepareDelayMs > 0) {
      lease.prepareDueAt = lease.readyAt + this.options.timings.prepareDelayMs;
      return;
    }
    this.prepareMachine(lease);
  }

  private prepareMachine(lease: FakeLease): void {
    lease.machine.prepare({
      leaseId: lease.id,
      epoch: lease.epoch,
      expiresAt: new Date(lease.expiresAt),
      iosSimulatorVersions: lease.user.catalog.ios_simulator_versions,
    });
    if (lease.simulator && lease.machine instanceof LnrcMachine) {
      const booted = lease.machine.boot({ method: 'POST', path: '/sim/boot', query: new URLSearchParams(), headers: {},
        body: Buffer.from(JSON.stringify({ device: lease.simulator.device, os_version: lease.simulator.os_version })) });
      const device = booted.body as { udid?: string; name?: string; os_version?: string };
      if (booted.status === 200) lease.simulator = { device: device.name, os_version: device.os_version!, udid: device.udid };
    }
    if (lease.app && lease.machine instanceof DeviceMachine) {
      lease.machine.installed.add(`com.fake.${lease.app.replace(/^lt:\/\//, '').toLowerCase().replace(/[^a-z0-9]/g, '')}`);
    }
  }

  // Named by the second it was saved, as the real service names it.
  private keepRecording(lease: FakeLease): FakeRecording {
    const savedAt = this.now();
    const name = `recording-${iso(savedAt).replace(/[-:]|\.\d+/g, '')}.mp4`;
    const recording = { name, started_at: iso(lease.recordingSince!), seconds: (savedAt - lease.recordingSince!) / 1000, size_bytes: fakeRecordingBytes,
      saved_at: iso(savedAt), url: `${this.options.publicUrl()}/v1/leases/${lease.id}/recordings/${name}` };
    lease.recordings = [...(lease.recordings ?? []), recording];
    lease.recordingSince = undefined;
    return recording;
  }

  private end(lease: FakeLease, reason: EndReason, at: number): void {
    switch (lease.state) {
      case 'ended':
      case 'failed':
      case 'releasing':
        return;
      case 'queued':
        lease.state = 'ended';
        break;
      default:
        lease.state = 'releasing';
    }
    if (lease.recordingSince !== undefined) this.keepRecording(lease); // a recording running at the end is kept too
    lease.endedAt = at;
    lease.endReason = reason;
    lease.prepareDueAt = undefined;
    if (lease.state === 'ended') lease.machine.reset();
  }

  private owned(principal: Principal, id: string): FakeLease | undefined {
    const lease = this.leases.get(id);
    return lease && lease.user === principal.user ? lease : undefined;
  }

  private notFound(): Reply {
    return this.error(404, 'lease not found', 'list your leases with GET /v1/leases', 'NOT_FOUND');
  }

  private newMachine(template: string, catalog: Catalog, device?: string): Machine {
    if (template === 'android-emulator') return new EmulatorMachine(this.options.machineToken);
    if (template === 'real-android') return new DeviceMachine('android', this.options.deviceToken);
    if (template === 'real-ios') return new DeviceMachine('ios', this.options.deviceToken, device === 'iPhone Duo');
    if (template === 'ubuntu') return new LnrcMachine('linux', this.options.machineToken, this.options.timings.typeMsPerCharacter);
    if (catalog.macos_templates.includes(template)) return new LnrcMachine('darwin', this.options.machineToken, this.options.timings.typeMsPerCharacter);
    throw new Error(`no machine for template ${template}`);
  }

  private issueToken(leaseId: string, expiresAtMs: number): string {
    const payload = Buffer.from(`${leaseId}|${Math.floor(expiresAtMs / 1000)}`).toString('base64url');
    return `ltl_${payload}.${this.sign(payload)}`;
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.tokenSecret).update(payload).digest('base64url');
  }
}

export function templatesOf(catalog: Catalog): string[] {
  const templates = [...catalog.macos_templates];
  if (catalog.macos_templates.length > 0 && catalog.ios_simulator_versions.length > 0) templates.push('ios-simulator');
  if (catalog.android_emulator_versions.length > 0) templates.push('android-emulator');
  if (catalog.android_real_device_versions.length > 0) templates.push('real-android');
  if (catalog.ios_real_device_versions.length > 0) templates.push('real-ios');
  if (catalog.ubuntu) templates.push('ubuntu');
  return templates;
}

function versionsOf(catalog: Catalog): Record<string, string[]> {
  return {
    'ios-simulator': catalog.ios_simulator_versions,
    'android-emulator': catalog.android_emulator_versions,
    'real-android': catalog.android_real_device_versions,
    'real-ios': catalog.ios_real_device_versions,
  };
}

function versionsFor(catalog: Catalog, template: string): string[] | undefined {
  switch (template) {
    case 'android-emulator':
      return catalog.android_emulator_versions;
    case 'real-android':
      return catalog.android_real_device_versions;
    case 'real-ios':
      return catalog.ios_real_device_versions;
  }
  return undefined;
}

function leaseKind(template: string): string {
  switch (template) {
    case 'real-android':
      return 'real-android';
    case 'real-ios':
      return 'real-ios';
    case 'android-emulator':
      return 'virt-android';
    case 'ubuntu':
      return 'desktop-linux';
  }
  return 'desktop-macos';
}

const listParameters = ['scope', 'status', 'agent', 'q', 'before', 'limit', 'browser'];
const listStatuses = ['queued', 'running', 'completed', 'idle_timeout', 'stopped', 'error'];
export const sessionTemplates = ['browser-linux', 'browser-mac', 'github-runner', 'github-runner-mac'];

function listValues(values: string[]): string[] {
  return values.flatMap((value) => value.split(',')).map((value) => value.trim()).filter((value) => value !== '');
}

function listStatus(lease: FakeLease): string {
  if (lease.state === 'queued' || lease.state === 'provisioning') return 'queued';
  if (lease.state === 'ready' || lease.state === 'recovering' || lease.state === 'releasing') return 'running';
  if (lease.endReason === 'user' || lease.endReason === 'credits_exhausted') return 'stopped';
  if (lease.endReason === 'idle') return 'idle_timeout';
  if (lease.endReason && ['setup_failed', 'no_capacity', 'device_lost', 'billing_unavailable'].includes(lease.endReason)) return 'error';
  return 'completed';
}

export function ulid(now: number): string {
  let time = '';
  for (let value = now, index = 0; index < 10; index++, value = Math.floor(value / 32)) time = crockford[value % 32] + time;
  let random = '';
  for (const byte of randomBytes(16)) random += crockford[byte % 32];
  return time + random;
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
