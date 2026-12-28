import { createHmac, randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { apiError, json, type Reply } from './http.ts';
import { iso, ulid, type Clock, type FakeLease, type FakeUser, type LeaseService, type Principal } from './leases.ts';
import { LnrcMachine } from './machines/lnrc.ts';

export interface GitHubFakeOptions {
  // GET of a finished job with a kept log has log_url, a signed link to /cdn/…, and its /logs answers 410, as a
  // service that signs CDN links (proposed).
  logLinks?: boolean;
  keepAliveMs?: number;
}

export interface FakeJobLine {
  seq: number;
  time: string;
  step: number;
  step_name: string;
  text: string;
}

export interface FakeJob {
  orgId: number;
  view: Record<string, any>;
  steps: Record<string, any>[];
  machine: 'linux' | 'mac';
  live?: { lines: FakeJobLine[]; ended: boolean };
  kept?: string;
  // A finished job without a kept log: pending while it may still be kept (409), else it was not (404).
  log?: 'pending';
  streams: Set<ServerResponse>;
}

// What becomes of a job's log once it ends: kept, still to come, or never kept.
export type FakeJobLog = 'kept' | 'pending' | 'lost';

const jobParameters = ['status', 'conclusion', 'repository', 'machine', 'q', 'run_id', 'lease_id', 'before', 'limit'];
const jobStatuses = ['queued', 'in_progress', 'completed'];
const jobConclusions = ['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required'];
const jobMachines = ['linux', 'mac'];
const repository = 'example-org/example-app';
const linuxLabel = 'embody-2vcpu-ubuntu-2404';
const macLabel = 'embody-macos';
const linkSeconds = 1800;
const notSetUpHint = "install the TestMu AI Cloud GitHub App on your GitHub organization if you haven't yet, then run a job with runs-on: embody-…; its jobs are listed here once they run (an installation is seen at its first job)";

// Every /v1/github/ route of an API whose GitHub App is not configured.
export function runnersNotAvailable(): Reply {
  return apiError(
    404,
    'TestMu Embody Runners (GitHub Actions runners) is not served by this TestMu Embody API: its GitHub App is not configured',
    'point the client at the default TestMu Embody API URL, or ask TestMu AI support which region serves TestMu Embody Runners',
    'RUNNERS_NOT_AVAILABLE',
  );
}

// Jobs, and the runner sessions they ran in, of the first user's org. Every name, ID and line is made up.
export class GitHubService {
  readonly jobs = new Map<number, FakeJob>();
  private readonly clock: Clock;
  private readonly options: GitHubFakeOptions;
  private readonly publicUrl: () => string;
  private readonly linkSecret = randomBytes(16);

  constructor(options: { clock: Clock; github: GitHubFakeOptions; publicUrl: () => string; leases: LeaseService; owner: FakeUser }) {
    this.clock = options.clock;
    this.options = options.github;
    this.publicUrl = options.publicUrl;
    this.seed(options.leases, options.owner);
  }

  private seed(leases: LeaseService, owner: FakeUser): void {
    const now = this.clock.now();
    const session = (template: string, osVersion: string, createdAt: number, endedAt?: number): string => {
      const id = `lse-github-runner-${ulid(createdAt)}`;
      const lease: FakeLease = {
        id,
        user: owner,
        template,
        osVersion,
        region: 'us-east-1',
        state: endedAt === undefined ? 'ready' : 'ended',
        createdAt,
        provisioningAt: createdAt,
        readyDueAt: createdAt + 5_000,
        readyAt: createdAt + 5_000,
        expiresAt: now + 5 * 24 * 3600_000,
        ttlSeconds: 5 * 24 * 3600,
        idleTimeoutSeconds: 5 * 24 * 3600,
        lastActivityAt: now,
        epoch: 0,
        unusableMs: 0,
        machine: new LnrcMachine(template === 'github-runner-mac' ? 'darwin' : 'linux', randomBytes(8).toString('hex'), 0),
        name: `runner-${template}`,
      };
      if (endedAt !== undefined) {
        lease.endedAt = endedAt;
        lease.endReason = 'user';
      }
      leases.leases.set(id, lease);
      return id;
    };
    const running = session('github-runner', 'ubuntu-2404', now - 135_000);
    const mac = session('github-runner-mac', 'tahoe', now - 3600_000, now - 3000_000);
    const lint = session('github-runner', 'ubuntu-2404', now - 7200_000, now - 6900_000);
    const older = session('github-runner', 'ubuntu-2404', now - 86_400_000, now - 85_800_000);
    const step = (number: number, name: string, startedAt: number | null, completedAt: number | null, conclusion = 'success') => ({
      number,
      name,
      status: completedAt !== null ? 'completed' : startedAt !== null ? 'in_progress' : 'queued',
      conclusion: completedAt !== null ? conclusion : '',
      started_at: startedAt === null ? null : iso(startedAt),
      completed_at: completedAt === null ? null : iso(completedAt),
      duration_seconds: startedAt !== null && completedAt !== null ? Math.round((completedAt - startedAt) / 1000) : null,
    });
    const job = (fields: {
      id: number;
      name: string;
      runId: number;
      machine: 'linux' | 'mac';
      leaseId: string;
      createdAt: number;
      startedAt?: number;
      completedAt?: number;
      conclusion?: string;
      branch?: string;
      steps: Record<string, any>[];
      kept?: string;
      live?: FakeJobLine[];
    }) => {
      const status = fields.completedAt !== undefined ? 'completed' : fields.startedAt !== undefined ? 'in_progress' : 'queued';
      const failed = fields.steps.find((item) => item.conclusion === 'failure');
      const view = {
        id: fields.id,
        name: fields.name,
        workflow: 'CI',
        repository,
        url: `https://github.com/${repository}/actions/runs/${fields.runId}/job/${fields.id}`,
        label: fields.machine === 'mac' ? macLabel : linuxLabel,
        status,
        conclusion: status === 'completed' ? (fields.conclusion ?? 'success') : '',
        branch: fields.branch ?? 'main',
        commit: fields.id.toString(16).padStart(40, 'a'),
        run: { id: fields.runId, attempt: 1 },
        runner: fields.leaseId ? { name: `embody-runner-${fields.id}`, lease_id: fields.leaseId } : { name: '', lease_id: '' },
        created_at: iso(fields.createdAt),
        started_at: fields.startedAt === undefined ? null : iso(fields.startedAt),
        completed_at: fields.completedAt === undefined ? null : iso(fields.completedAt),
        queued_seconds: fields.startedAt === undefined ? null : Math.round((fields.startedAt - fields.createdAt) / 1000),
        duration_seconds: fields.startedAt !== undefined && fields.completedAt !== undefined ? Math.round((fields.completedAt - fields.startedAt) / 1000) : null,
        credits_used: fields.leaseId ? 0.4 : null,
        credits_per_min: fields.leaseId ? (fields.machine === 'mac' ? 1 : 0.2) : null,
        failed_step: failed ? { number: failed.number, name: failed.name } : null,
      };
      const fake: FakeJob = { orgId: owner.orgId, view, steps: fields.steps, machine: fields.machine, streams: new Set() };
      if (fields.kept !== undefined) fake.kept = fields.kept;
      if (fields.live) fake.live = { lines: fields.live, ended: false };
      this.jobs.set(fields.id, fake);
    };
    const keptLog = (at: number, lines: string[]) => '﻿' + lines.map((text, index) => `${iso(at + index * 1000).replace('Z', '0000Z')} ${text}`).join('\n') + '\n';
    const liveStart = now - 120_000;
    job({ id: 9005, name: 'deploy', runId: 7002, machine: 'linux', leaseId: '', createdAt: now - 30_000, steps: [] });
    job({
      id: 9004,
      name: 'test (linux)',
      runId: 7002,
      machine: 'linux',
      leaseId: running,
      createdAt: now - 150_000,
      startedAt: liveStart,
      branch: 'feature/login',
      steps: [step(1, 'Set up job', liveStart, liveStart + 2_000), step(2, 'Run tests', liveStart + 2_000, null)],
      live: [
        { seq: 1, time: iso(liveStart), step: 1, step_name: 'Set up job', text: 'Current runner version: 2.300.0' },
        { seq: 2, time: iso(liveStart + 1_000), step: 1, step_name: 'Set up job', text: 'Runner name: embody-runner-9004' },
        { seq: 3, time: iso(liveStart + 2_000), step: 2, step_name: 'Run tests', text: '> example-app@1.0.0 test' },
      ],
    });
    job({
      id: 9003,
      name: 'build (mac)',
      runId: 7001,
      machine: 'mac',
      leaseId: mac,
      createdAt: now - 3620_000,
      startedAt: now - 3600_000,
      completedAt: now - 3000_000,
      steps: [step(1, 'Set up job', now - 3600_000, now - 3590_000), step(2, 'Build', now - 3590_000, now - 3000_000)],
      kept: keptLog(now - 3600_000, ['Current runner version: 2.300.0', 'Building example-app', '', 'Build succeeded']),
    });
    job({
      id: 9002,
      name: 'lint',
      runId: 7001,
      machine: 'linux',
      leaseId: lint,
      createdAt: now - 7210_000,
      startedAt: now - 7200_000,
      completedAt: now - 6900_000,
      conclusion: 'failure',
      steps: [step(1, 'Set up job', now - 7200_000, now - 7190_000), step(2, 'Lint', now - 7190_000, now - 6900_000, 'failure')],
    });
    job({
      id: 9001,
      name: 'test (linux)',
      runId: 7000,
      machine: 'linux',
      leaseId: older,
      createdAt: now - 86_410_000,
      startedAt: now - 86_400_000,
      completedAt: now - 85_800_000,
      steps: [step(1, 'Set up job', now - 86_400_000, now - 86_390_000), step(2, 'Run tests', now - 86_390_000, now - 85_800_000)],
      kept: keptLog(now - 86_400_000, ['Current runner version: 2.300.0', 'All tests passed']),
    });
  }

  private visible(principal: Principal): FakeJob[] {
    return [...this.jobs.values()]
      .filter((job) => job.orgId === principal.user.orgId)
      .sort((a, b) => (a.view.created_at === b.view.created_at ? b.view.id - a.view.id : a.view.created_at < b.view.created_at ? 1 : -1));
  }

  private find(principal: Principal, idParam: string): FakeJob | Reply {
    const id = Number(idParam);
    if (!/^\d+$/.test(idParam) || !Number.isSafeInteger(id)) return apiError(400, "a job ID is GitHub's number of the job", 'find it with GET /v1/github/jobs');
    const job = this.jobs.get(id);
    if (!job || job.orgId !== principal.user.orgId) return apiError(404, 'unknown GitHub job');
    return job;
  }

  list(principal: Principal, query: URLSearchParams): Reply {
    for (const name of query.keys()) {
      if (!jobParameters.includes(name)) return apiError(400, `unknown query parameter "${name}"`, `use ${jobParameters.join(', ')}`);
    }
    const statuses = values(query.getAll('status'));
    const accepted = [...jobStatuses, ...jobConclusions];
    if (statuses.some((status) => !accepted.includes(status))) return apiError(400, 'unknown status', `use ${accepted.join(', ')}`);
    const machines = values(query.getAll('machine'));
    if (machines.some((machine) => !jobMachines.includes(machine))) return apiError(400, 'unknown machine', `use ${jobMachines.join(', ')}`);
    const conclusion = query.get('conclusion') ?? '';
    if (conclusion && !jobConclusions.includes(conclusion)) return apiError(400, 'unknown conclusion', `use ${jobConclusions.join(', ')}`);
    const repositories = values(query.getAll('repository'));
    const search = (query.get('q') ?? '').trim().toLowerCase();
    const leaseId = query.get('lease_id') ?? '';
    const runId = positive(query.get('run_id'));
    if (runId === null) return apiError(400, 'run_id must be a positive number', "pass a job's run.id");
    const before = positive(query.get('before'));
    if (before === null) return apiError(400, 'before must be a positive number', 'pass the next_before of the previous page');
    let limit = 50;
    if (query.has('limit')) {
      limit = Number(query.get('limit'));
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) return apiError(400, 'limit must be 1 to 50', 'read further pages with before=<next_before>');
    }
    const visible = this.visible(principal);
    let jobs = visible.filter(
      (job) =>
        (statuses.length === 0 || statuses.includes(job.view.status) || statuses.includes(job.view.conclusion)) &&
        (!conclusion || job.view.conclusion === conclusion) &&
        (repositories.length === 0 || repositories.includes(job.view.repository)) &&
        (machines.length === 0 || machines.includes(job.machine)) &&
        (!leaseId || job.view.runner.lease_id === leaseId) &&
        (!runId || job.view.run.id === runId) &&
        (!search || [job.view.name, job.view.workflow, job.view.repository, job.view.branch].some((field: string) => field.toLowerCase().includes(search))),
    );
    if (before) {
      const index = jobs.findIndex((job) => job.view.id === before);
      if (index < 0) return apiError(400, 'before is not a job of this list', 'pass the next_before of the previous page');
      jobs = jobs.slice(index + 1);
    }
    const page = jobs.slice(0, limit).map((job) => ({ ...job.view }));
    const body: Record<string, unknown> = { jobs: page };
    if (page.length === limit) body.next_before = page[page.length - 1]!.id;
    // As the service: an org with no job seen (and here no installation) gets its empty list with a hint.
    if (visible.length === 0) Object.assign(body, { code: 'RUNNERS_NOT_SET_UP', next_step: notSetUpHint });
    return json(200, body);
  }

  get(principal: Principal, idParam: string): Reply {
    const job = this.find(principal, idParam);
    if (!isJob(job)) return job;
    const view: Record<string, unknown> = { ...job.view, steps: job.steps };
    if (this.options.logLinks && job.view.status === 'completed' && job.kept !== undefined) view.log_url = this.link(job.view.id);
    return json(200, view);
  }

  logs(principal: Principal, idParam: string, query: URLSearchParams, lastEventId: string): Reply {
    const job = this.find(principal, idParam);
    if (!isJob(job)) return job;
    const afterParam = lastEventId || query.get('after') || '0';
    const after = Number(afterParam);
    if (!/^\d+$/.test(afterParam)) return apiError(400, 'after must be the number of the last line read');
    if (job.view.status === 'completed') {
      if (job.kept === undefined && job.log === 'pending') return apiError(409, 'the GitHub job has no output yet', 'retry in a few seconds');
      if (job.kept === undefined) return apiError(404, "the GitHub job's log was not kept", "read it on GitHub, at the job's url");
      if (!this.options.logLinks) return { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: job.kept };
      return apiError(410, 'the GitHub job is over, or its live output is gone', "once the log is kept, read it here or at the job's log_url, else on GitHub");
    }
    if (!job.live) return apiError(409, 'the job has no output yet', 'retry in a few seconds');
    const live = job.live;
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'private, no-store' },
      stream: (response) => {
        for (const line of live.lines) if (line.seq > after) writeLine(response, line);
        if (live.ended) {
          response.end('event: end\ndata: {}\n\n');
          return;
        }
        job.streams.add(response);
        const keepAlive = setInterval(() => response.write(': keep-alive\n\n'), this.options.keepAliveMs ?? 15_000);
        response.on('close', () => {
          clearInterval(keepAlive);
          job.streams.delete(response);
        });
      },
    };
  }

  // The CDN: no credentials, only the link's signature.
  cdn(path: string, query: URLSearchParams, authorization: string): Reply | undefined {
    const match = /^\/cdn\/github-jobs\/(\d+)\/job\.log$/.exec(path);
    if (!match) return undefined;
    if (authorization) return { status: 400, headers: { 'content-type': 'text/plain' }, body: 'credentials are not taken here' };
    const id = Number(match[1]);
    const expires = Number(query.get('expires'));
    const job = this.jobs.get(id);
    if (!job?.kept || query.get('verify') !== this.signature(id, expires) || expires * 1000 < this.clock.now()) {
      return { status: 403, headers: { 'content-type': 'text/plain' }, body: 'forbidden' };
    }
    return { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: job.kept };
  }

  // Appends lines to a running job's live output; with end, the job ends and its log becomes log (kept by default).
  appendLines(id: number, texts: string[], end = false, log: FakeJobLog = 'kept'): void {
    const job = this.jobs.get(id);
    if (!job?.live) throw new Error(`job ${id} has no live output`);
    const now = this.clock.now();
    const lastStep = job.live.lines.at(-1);
    for (const text of texts) {
      const line: FakeJobLine = { seq: job.live.lines.length + 1, time: iso(now), step: lastStep?.step ?? 1, step_name: lastStep?.step_name ?? '', text };
      job.live.lines.push(line);
      for (const stream of job.streams) writeLine(stream, line);
    }
    if (!end) return;
    job.live.ended = true;
    Object.assign(job.view, { status: 'completed', conclusion: 'success', completed_at: iso(now) });
    if (job.view.started_at) job.view.duration_seconds = Math.round((now - Date.parse(job.view.started_at)) / 1000);
    this.setLog(id, log);
    for (const stream of job.streams) stream.end('event: end\ndata: {}\n\n');
    job.streams.clear();
  }

  // Keeps a finished job's log, leaves it to come, or loses it.
  setLog(id: number, log: FakeJobLog): void {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`no job ${id}`);
    delete job.kept;
    delete job.log;
    if (log === 'pending') job.log = 'pending';
    if (log === 'kept') job.kept = '﻿' + (job.live?.lines ?? []).map((line) => `${line.time} ${line.text}`).join('\n') + '\n';
  }

  // Closes a job's open streams before its end, as the service's 30-minute limit or a proxy does.
  cutStreams(id: number): void {
    const job = this.jobs.get(id);
    for (const stream of job?.streams ?? []) stream.end();
    job?.streams.clear();
  }

  private link(id: number): string {
    const expires = Math.floor(this.clock.now() / 1000) + linkSeconds;
    return `${this.publicUrl()}/cdn/github-jobs/${id}/job.log?expires=${expires}&verify=${this.signature(id, expires)}`;
  }

  private signature(id: number, expires: number): string {
    return createHmac('sha256', this.linkSecret).update(`${id}|${expires}`).digest('base64url');
  }
}

function writeLine(response: ServerResponse, line: FakeJobLine): void {
  response.write(`id: ${line.seq}\nevent: line\ndata: ${JSON.stringify(line)}\n\n`);
}

function isJob(value: FakeJob | Reply): value is FakeJob {
  return 'view' in value;
}

function values(given: string[]): string[] {
  return given.flatMap((value) => value.split(',')).map((value) => value.trim()).filter((value) => value !== '');
}

// undefined: not given; null: not a positive number.
function positive(value: string | null): number | undefined | null {
  if (value === null || value === '') return undefined;
  const number = Number(value);
  return /^\d+$/.test(value) && number >= 1 && Number.isSafeInteger(number) ? number : null;
}
