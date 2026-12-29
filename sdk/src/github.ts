import type { LeasesAPI, LeasePage } from './client.ts';
import { AgentInfraError } from './errors.ts';
import type { Lease } from './lease.ts';
import { sleep, type Transport } from './transport.ts';
import type { GitHubJob, GitHubJobList, GitHubJobLogLine, LeaseListStatus } from './types.ts';

export interface ListJobsOptions {
  // A status or, as GitHub's runs API takes it, a conclusion.
  status?: string | string[];
  conclusion?: string;
  repository?: string | string[];
  machine?: 'linux' | 'mac' | ('linux' | 'mac')[];
  q?: string;
  runId?: number;
  leaseId?: string;
  before?: number;
  limit?: number;
}

export interface JobPage {
  jobs: GitHubJob[];
  nextBefore?: number;
  // RUNNERS_NOT_SET_UP and how to set TestMu Embody Runners up, on an empty list of an org that has not.
  code?: string;
  nextStep?: string;
}

export interface ListRunnersOptions {
  before?: string;
  limit?: number;
  status?: LeaseListStatus | LeaseListStatus[];
  q?: string;
  scope?: 'mine' | 'org';
}

// ended: the job ended. kept: the job was over already and its whole kept log came. quiet: nothing came for quietMs.
// closed: the stream closed before the job's end. cut_short: the job ended while the output was being read from
// `after`, and its last lines may be missing (the kept log is numbered apart, so it is not read on from there).
// not_kept: the job ended while the output was being read from `after`, and its log was not kept: it is on GitHub only.
export type JobLogsStop = 'ended' | 'kept' | 'quiet' | 'closed' | 'cut_short' | 'not_kept';

export interface JobLogsOptions {
  after?: number;
  // Read until the job ends: wait for a job that has not started, reconnect a stream that closed or went silent.
  follow?: boolean;
  // How long a silent stream has caught up (without follow) or is broken (with follow); the service sends a
  // keep-alive every 15 s.
  quietMs?: number;
  retryWaitMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
}

const pageSize = 50;
const runnerTemplates = ['github-runner', 'github-runner-mac'];
const runnerIdPrefix = 'lse-github-runner';
const caughtUpMs = 2_000;
const stalledMs = 45_000;
const retryWaitMs = 3_000;
const maxRetries = 5;
const keptStallMs = 30_000;
const readOutput = 'read job output';
const noJobsHint = 'the TestMu Embody API at this URL serves no GitHub jobs';
const jobHint = 'client.github.jobs.list() shows the jobs you can see';
const linkHint = "retry, which gets a new link, or read the job's log on GitHub";
const cutShortHint = "read the log again without after, once the job's log is kept, for the whole log";
const notKeptHint = "read the job's log on GitHub";
// Refusals before the job's output was read, and a lost or unanswered request: a follow tries them again.
const retriedStatuses = [429, 502, 503, 504];
const quiet = Symbol('quiet');
type ReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>;

const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export class GitHubAPI {
  readonly jobs: GitHubJobsAPI;
  readonly runners: GitHubRunnersAPI;

  constructor(transport: Transport, leases: LeasesAPI) {
    this.jobs = new GitHubJobsAPI(transport);
    this.runners = new GitHubRunnersAPI(leases);
  }
}

export class GitHubJobsAPI {
  readonly transport: Transport;

  constructor(transport: Transport) {
    this.transport = transport;
  }

  private url(path: string): string {
    return this.transport.options.baseUrl + path;
  }

  // Newest first, without their steps; pass nextBefore as before for the next page.
  async list(options: ListJobsOptions = {}): Promise<JobPage> {
    const query = new URLSearchParams({ limit: String(options.limit ?? pageSize) });
    for (const [name, value] of [['status', options.status], ['repository', options.repository], ['machine', options.machine]] as const) {
      for (const item of value === undefined ? [] : [value].flat()) query.append(name, item);
    }
    if (options.conclusion) query.set('conclusion', options.conclusion);
    if (options.q) query.set('q', options.q);
    if (options.leaseId) query.set('lease_id', options.leaseId);
    if (options.runId) query.set('run_id', String(options.runId));
    if (options.before) query.set('before', String(options.before));
    const page = await this.read<GitHubJobList>(`/v1/github/jobs?${query}`, 'list jobs', noJobsHint);
    const result: JobPage = { jobs: page.jobs ?? [] };
    if (page.next_before) result.nextBefore = page.next_before;
    if (page.code) result.code = page.code;
    if (page.next_step) result.nextStep = page.next_step;
    return result;
  }

  // With its run, its runner session and its steps.
  async get(id: number): Promise<GitHubJob> {
    return this.read<GitHubJob>(jobPath(id), `get job ${id}`, jobHint);
  }

  // A running job's output as it comes, or a finished job's whole kept log, from the service or from the signed link
  // its job has. `stop` says why the lines ended once the iteration is over.
  logs(id: number, options: JobLogsOptions = {}): JobLogs {
    return new JobLogs(this, id, options);
  }

  private async read<T>(path: string, context: string, notFound: string): Promise<T> {
    try {
      return (await this.transport.request({ method: 'GET', url: this.url(path), context, idempotent: true })).json<T>();
    } catch (error) {
      throw withHint(error, notFound);
    }
  }

  async *readOnce(id: number, after: number, quietMs: number, signal: AbortSignal | undefined, state: { kept: boolean }): AsyncGenerator<GitHubJobLogLine, JobLogsStop> {
    const reading = new AbortController();
    const combined = signal ? AbortSignal.any([signal, reading.signal]) : reading.signal;
    try {
      const headers: Record<string, string> = { accept: 'text/event-stream, text/plain' };
      if (after > 0) headers['last-event-id'] = String(after);
      let response: Response;
      try {
        response = await this.transport.stream({ method: 'GET', url: this.url(`${jobPath(id)}/logs`), context: readOutput, headers, signal: combined });
      } catch (error) {
        if (error instanceof AgentInfraError && error.status === 410 && after === 0) {
          yield* this.linkedLog(id, error, combined, state);
          return 'kept';
        }
        throw withHint(error, jobHint);
      }
      const media = response.headers.get('content-type') ?? '';
      if (media.startsWith('text/plain')) {
        state.kept = true;
        if (after > 0) return 'kept';
        yield* keptLines(new LineReader(response.body, signal));
        return 'kept';
      }
      if (!media.startsWith('text/event-stream')) {
        throw new AgentInfraError('INTERNAL', `${readOutput}: the answer is neither a stream nor a log`, { status: response.status });
      }
      const lines = new LineReader(response.body, signal);
      let name = '';
      let data = '';
      for (;;) {
        const line = await lines.line(quietMs);
        if (line === quiet) return 'quiet';
        if (line === undefined) return 'closed';
        if (line === '') {
          const event = name;
          const payload = data;
          name = data = '';
          if (event === 'end') return 'ended';
          if (event !== 'line') continue;
          let parsed: GitHubJobLogLine;
          try {
            parsed = JSON.parse(payload) as GitHubJobLogLine;
          } catch (error) {
            throw new AgentInfraError('INTERNAL', `${readOutput}: a line is not the JSON expected`, { cause: error });
          }
          yield parsed;
          continue;
        }
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') name = value;
        else if (field === 'data') data += value;
      }
    } finally {
      reading.abort();
    }
  }

  // The link opens without the caller's credentials, so they are not sent there, and no error shows the link.
  private async *linkedLog(id: number, gone: AgentInfraError, signal: AbortSignal, state: { kept: boolean }): AsyncGenerator<GitHubJobLogLine> {
    const job = await this.read<GitHubJob>(jobPath(id), readOutput, jobHint);
    if (!job.log_url) throw gone;
    state.kept = true;
    let response: Response;
    try {
      response = await this.transport.stream({ method: 'GET', url: job.log_url, context: `${readOutput}: open the log's link`, authorization: '', redirect: 'manual', signal });
    } catch (error) {
      if (!(error instanceof AgentInfraError) || error.status === 0) throw error;
      throw new AgentInfraError('UNAVAILABLE', `${readOutput}: the log's link answered HTTP ${error.status}`, { status: error.status, nextStep: linkHint });
    }
    const media = response.headers.get('content-type') ?? '';
    if (response.status !== 200 || !media.startsWith('text/plain')) {
      await response.body?.cancel().catch(() => undefined);
      throw new AgentInfraError('UNAVAILABLE', `${readOutput}: the log's link answered HTTP ${response.status}, "${media}"`, { status: response.status, nextStep: linkHint });
    }
    yield* keptLines(new LineReader(response.body, signal));
  }
}

export class JobLogs implements AsyncIterable<GitHubJobLogLine> {
  stop?: JobLogsStop;
  // What to do for the rest of the log after cut_short or not_kept.
  nextStep?: string;
  private readonly api: GitHubJobsAPI;
  private readonly id: number;
  private readonly options: JobLogsOptions;

  constructor(api: GitHubJobsAPI, id: number, options: JobLogsOptions) {
    this.api = api;
    this.id = id;
    this.options = options;
  }

  [Symbol.asyncIterator](): AsyncGenerator<GitHubJobLogLine> {
    return this.iterate();
  }

  async lines(): Promise<GitHubJobLogLine[]> {
    const lines: GitHubJobLogLine[] = [];
    for await (const line of this) lines.push(line);
    return lines;
  }

  private async *iterate(): AsyncGenerator<GitHubJobLogLine> {
    const { follow = false, signal } = this.options;
    const quietMs = this.options.quietMs ?? (follow ? stalledMs : caughtUpMs);
    let last = Math.max(0, Math.floor(this.options.after ?? 0));
    let wait = 0;
    for (let failures = 0; ; await sleep(wait, signal)) {
      wait = this.options.retryWaitMs ?? retryWaitMs;
      const before = last;
      const state = { kept: false };
      let stop: JobLogsStop = 'closed';
      let failure: AgentInfraError | undefined;
      const reading = this.api.readOnce(this.id, before, quietMs, signal, state);
      try {
        for (;;) {
          const next = await reading.next();
          if (next.done) {
            stop = next.value;
            break;
          }
          last = next.value.seq;
          yield next.value;
        }
      } catch (error) {
        if (!(error instanceof AgentInfraError)) throw error;
        failure = error;
      } finally {
        await reading.return('closed');
      }
      // Lines came, so the job exists: a log kept (410 on an older service), or not kept yet without follow, ends the
      // read; 404 is a log that was not kept.
      if (before > 0 && (stop === 'kept' || failure?.status === 410 || (failure?.status === 409 && !follow))) {
        this.stop = 'cut_short';
        this.nextStep = cutShortHint;
        return;
      }
      if (before > 0 && failure?.status === 404) {
        this.nextStep = await this.onGitHub(failure);
        this.stop = 'not_kept';
        return;
      }
      const read = last > before;
      if (!failure) {
        if (stop === 'ended' || stop === 'kept' || (stop === 'quiet' && !follow) || (stop === 'closed' && !follow && !read)) {
          this.stop = stop;
          return;
        }
        failures = 0;
        continue;
      }
      if (signal?.aborted || !follow || state.kept) throw failure;
      if (failure.status === 409) continue;
      if (failure.code !== 'NETWORK' && failure.code !== 'TIMEOUT' && !retriedStatuses.includes(failure.status)) throw failure;
      if (read) failures = 0;
      if (++failures > (this.options.maxRetries ?? maxRetries)) throw failure;
      const after = failure.status === 429 ? failure.details.retryAfterSeconds : undefined;
      if (after !== undefined) wait = Math.min(after * 1000, this.api.transport.options.retry.maxDelayMs);
    }
  }

  // The job's page on GitHub, which has the log the service did not keep; a job that is not found after all is the error.
  private async onGitHub(failure: AgentInfraError): Promise<string> {
    try {
      const job = await this.api.get(this.id);
      return job.url ? `${notKeptHint}: ${job.url}` : notKeptHint;
    } catch (error) {
      if (error instanceof AgentInfraError && error.status === 404) throw failure;
      return notKeptHint;
    }
  }
}

export class GitHubRunnersAPI {
  private readonly leases: LeasesAPI;

  constructor(leases: LeasesAPI) {
    this.leases = leases;
  }

  // The service lists runner sessions among the caller's other leases and has no template filter, so the rest of a page
  // is dropped here: a page may hold fewer than limit sessions and still have a nextBefore.
  async list(options: ListRunnersOptions = {}): Promise<LeasePage> {
    const limit = options.limit ?? pageSize;
    const page = await this.leases.list({ ...options, q: options.q || runnerIdPrefix, browser: true, limit });
    const result: LeasePage = { leases: page.leases.filter((lease) => isRunner(lease)) };
    if (page.leases.length === limit) {
      const shown = result.leases.at(-1)?.id ?? page.nextBefore;
      if (shown) result.nextBefore = shown;
    }
    return result;
  }

  async get(id: string): Promise<Lease> {
    const lease = await this.leases.get(id);
    if (!isRunner(lease)) {
      throw new AgentInfraError('NOT_FOUND', `get runner: ${id} is a ${lease.view.template} lease, not a GitHub runner session`, {
        nextStep: 'client.github.runners.list() shows your runner sessions',
      });
    }
    return lease;
  }
}

function isRunner(lease: Lease): boolean {
  return runnerTemplates.includes(lease.view.template);
}

function jobPath(id: number): string {
  return `/v1/github/jobs/${encodeURIComponent(String(id))}`;
}

// A 404 without the API's own next step: a missing job, or with no JSON body a service without GitHub runners.
function withHint(error: unknown, notFound: string): unknown {
  if (!(error instanceof AgentInfraError) || error.status !== 404 || error.nextStep !== 'list your leases with client.leases.list()') return error;
  const { code, message, status, details } = error;
  return new AgentInfraError(code, message, { status, details, cause: error, nextStep: /page not found/.test(message) ? noJobsHint : notFound });
}

async function* keptLines(lines: LineReader): AsyncGenerator<GitHubJobLogLine> {
  for (let seq = 1; ; seq++) {
    const line = await lines.line(keptStallMs);
    if (line === undefined) return;
    if (line === quiet) throw new AgentInfraError('NETWORK', `${readOutput}: the log broke off: nothing came for ${keptStallMs} ms`, { nextStep: 'check the network and retry' });
    yield keptLine(seq, line);
  }
}

// GitHub's timestamp, a space and the text.
export function keptLine(seq: number, raw: string): GitHubJobLogLine {
  const line = raw.startsWith('﻿') ? raw.slice(1) : raw;
  const space = line.indexOf(' ');
  const at = space < 0 ? line : line.slice(0, space);
  if (!timestamp.test(at)) return { seq, time: '', text: line };
  return { seq, time: at, text: space < 0 ? '' : line.slice(space + 1) };
}

class LineReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  private readonly decoder = new TextDecoder();
  private readonly signal: AbortSignal | undefined;
  private buffer = '';
  private start = 0;
  private done: boolean;
  private pending: Promise<ReadResult> | undefined;

  constructor(body: ReadableStream<Uint8Array> | null, signal: AbortSignal | undefined) {
    this.reader = body?.getReader();
    this.done = !this.reader;
    this.signal = signal;
  }

  // The next line without its end, undefined at the end of the body, or quiet when nothing came for waitMs.
  async line(waitMs: number): Promise<string | undefined | typeof quiet> {
    for (;;) {
      const end = this.buffer.indexOf('\n', this.start);
      if (end >= 0) {
        const line = this.buffer.slice(this.start, end);
        this.start = end + 1;
        return line.endsWith('\r') ? line.slice(0, -1) : line;
      }
      if (this.done) {
        const rest = this.buffer.slice(this.start);
        this.buffer = '';
        this.start = 0;
        return rest === '' ? undefined : rest;
      }
      this.pending ??= this.reader!.read();
      let result: ReadResult | typeof quiet;
      try {
        result = await within(this.pending, waitMs);
      } catch (error) {
        if (this.signal?.aborted) throw new AgentInfraError('TIMEOUT', `${readOutput}: cancelled`, { cause: error });
        throw new AgentInfraError('NETWORK', `${readOutput}: ${(error as Error).message}`, { cause: error, nextStep: 'check the network and retry' });
      }
      if (result === quiet) return quiet;
      this.pending = undefined;
      this.buffer = this.buffer.slice(this.start);
      this.start = 0;
      if (result.done) {
        this.done = true;
        this.buffer += this.decoder.decode();
      } else {
        this.buffer += this.decoder.decode(result.value, { stream: true });
      }
    }
  }
}

function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof quiet> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof quiet>((resolve) => {
    timer = setTimeout(() => resolve(quiet), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
