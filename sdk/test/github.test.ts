import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { Fake } from '../fake/src/index.ts';
import { AgentInfraError, Client, type ClientOptions, type GitHubJobLogLine, type JobLogs } from '../src/index.ts';
import { setup } from './helpers.ts';

let fake: Fake | undefined;

afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

async function start(options: Parameters<typeof setup>[0] = { github: true }, clientOptions: ClientOptions = {}) {
  const started = await setup(options);
  fake = started.fake;
  return { fake: started.fake, client: started.client(clientOptions) };
}

const jobUrl = (run: number, id: number) => `https://github.com/example-org/example-app/actions/runs/${run}/job/${id}`;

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

async function collect(logs: JobLogs, each?: (line: GitHubJobLogLine) => void): Promise<number[]> {
  const seqs: number[] = [];
  for await (const line of logs) {
    seqs.push(line.seq);
    each?.(line);
  }
  return seqs;
}

const waitFor = async (check: () => boolean) => {
  for (let tries = 0; !check(); tries++) {
    assert.ok(tries < 200, 'condition never held');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe('usage', () => {
  it("reads the org's credits and its leases against the plan's limit, runner sessions left out", async () => {
    const { client } = await start();
    const lease = await client.leases.create({ template: 'ubuntu' });
    assert.deepEqual(await client.usage(), { credits: { available: 250.5, used_today: 12.25 }, concurrency: { running: 1, queued: 0, limit: 5 } });
    await lease.release();
  });

  it('gives null when the credits used today are unknown', async () => {
    const { fake } = await start();
    const bob = new Client({ baseUrl: fake.url, ...fake.credentials('bob'), env: {} });
    assert.equal((await bob.usage()).credits.used_today, null);
  });
});

describe('github.jobs', () => {
  it('pages the jobs newest first with nextBefore and filters them', async () => {
    const { client } = await start();
    const first = await client.github.jobs.list({ limit: 2 });
    assert.deepEqual(first.jobs.map((job) => job.id), [9005, 9004]);
    assert.equal(first.nextBefore, 9004);
    assert.equal(first.jobs[0]!.steps, undefined);
    const rest = await client.github.jobs.list({ before: first.nextBefore! });
    assert.deepEqual(rest.jobs.map((job) => job.id), [9003, 9002, 9001]);
    assert.equal(rest.nextBefore, undefined);
    assert.deepEqual((await client.github.jobs.list({ status: ['in_progress', 'failure'] })).jobs.map((job) => job.id), [9004, 9002]);
    assert.deepEqual((await client.github.jobs.list({ machine: 'mac' })).jobs.map((job) => job.id), [9003]);
    assert.deepEqual((await client.github.jobs.list({ q: 'LOGIN' })).jobs.map((job) => job.id), [9004]);
    assert.deepEqual((await client.github.jobs.list({ runId: 7001, conclusion: 'failure' })).jobs.map((job) => job.id), [9002]);
    const session = (await client.github.jobs.get(9003)).runner.lease_id;
    assert.deepEqual((await client.github.jobs.list({ leaseId: session })).jobs.map((job) => job.id), [9003]);
  });

  it('passes on the hint of an org that has not set TestMu Embody Runners up, and only then', async () => {
    const { fake, client } = await start();
    const bob = new Client({ baseUrl: fake.url, ...fake.credentials('bob'), env: {} });
    const empty = await bob.github.jobs.list();
    assert.deepEqual(empty.jobs, []);
    assert.equal(empty.code, 'RUNNERS_NOT_SET_UP');
    assert.match(empty.nextStep!, /TestMu AI Cloud GitHub App/);
    const none = await client.github.jobs.list({ q: 'no such job' });
    assert.deepEqual(none, { jobs: [] });
  });

  it('refuses a before that is not a job of the list', async () => {
    const { client } = await start();
    const error = await rejectsWith(client.github.jobs.list({ before: 1 }), 'INVALID_ARGUMENT');
    assert.equal(error.status, 400);
    assert.match(error.nextStep, /next_before/);
  });

  it('gets one job with its steps and failed step', async () => {
    const { client } = await start();
    const job = await client.github.jobs.get(9002);
    assert.equal(job.conclusion, 'failure');
    assert.deepEqual(job.failed_step, { number: 2, name: 'Lint' });
    assert.deepEqual(job.steps?.map((step) => step.name), ['Set up job', 'Lint']);
    assert.equal(job.log_url, undefined);
    const error = await rejectsWith(client.github.jobs.get(1), 'NOT_FOUND');
    assert.match(error.nextStep, /github\.jobs\.list/);
  });

  it("passes on RUNNERS_NOT_AVAILABLE of a service whose GitHub App is not configured", async () => {
    const { client } = await start({});
    const error = await rejectsWith(client.github.jobs.list(), 'RUNNERS_NOT_AVAILABLE');
    assert.equal(error.status, 404);
    assert.match(error.message, /GitHub App is not configured/);
    assert.match(error.nextStep, /default TestMu Embody API URL/);
  });

  it('names an older service without GitHub runners on a 404 without a JSON body', async () => {
    const { fake } = await start({});
    const plain: typeof fetch = async (input, init) =>
      String(input).includes('/v1/github/') ? new Response('404 page not found\n', { status: 404, headers: { 'content-type': 'text/plain' } }) : fetch(input, init);
    const client = new Client({ baseUrl: fake.url, ...fake.credentials('alice'), env: {}, fetch: plain });
    const error = await rejectsWith(client.github.jobs.list(), 'NOT_FOUND');
    assert.match(error.nextStep, /serves no GitHub jobs/);
  });
});

describe('github.jobs.logs', () => {
  it("reads a finished job's kept log whole, numbered from 1, with GitHub's timestamps split off", async () => {
    const { client } = await start();
    const logs = client.github.jobs.logs(9003);
    const lines = await logs.lines();
    assert.equal(logs.stop, 'kept');
    assert.deepEqual(lines.map((line) => [line.seq, line.text]), [[1, 'Current runner version: 2.300.0'], [2, 'Building example-app'], [3, ''], [4, 'Build succeeded']]);
    assert.match(lines[0]!.time!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/);
  });

  it("reads a running job's output so far and stops once it is quiet, from after", async () => {
    const { client } = await start();
    const logs = client.github.jobs.logs(9004, { quietMs: 200 });
    const lines = await logs.lines();
    assert.equal(logs.stop, 'quiet');
    assert.deepEqual(lines.map((line) => [line.seq, line.step, line.step_name]), [[1, 1, 'Set up job'], [2, 1, 'Set up job'], [3, 2, 'Run tests']]);
    assert.deepEqual(await collect(client.github.jobs.logs(9004, { quietMs: 200, after: 2 })), [3]);
  });

  it('follows a running job to its end', async () => {
    const { fake, client } = await start();
    const logs = client.github.jobs.logs(9004, { follow: true });
    const seqs = await collect(logs, (line) => {
      if (line.seq === 3) fake.appendJobLines(9004, ['4 passing', 'done'], { end: true });
    });
    assert.deepEqual(seqs, [1, 2, 3, 4, 5]);
    assert.equal(logs.stop, 'ended');
  });

  it('reconnects a stream that closed before the end from the last line read', async () => {
    const { fake, client } = await start();
    const logs = client.github.jobs.logs(9004, { follow: true, retryWaitMs: 10 });
    let cut = false;
    const seqs = await collect(logs, (line) => {
      if (line.seq === 3 && !cut) {
        cut = true;
        fake.cutJobStreams(9004);
        setTimeout(() => fake.appendJobLines(9004, ['after the cut'], { end: true }), 100);
      }
    });
    assert.deepEqual(seqs, [1, 2, 3, 4]);
    assert.equal(logs.stop, 'ended');
    assert.equal(fake.requests.filter((request) => request.path === '/v1/github/jobs/9004/logs').length, 2);
  });

  it('says the output was cut short when the job ended between a cut and the reconnect', async () => {
    const { fake, client } = await start();
    const logs = client.github.jobs.logs(9004, { follow: true, retryWaitMs: 50 });
    const seqs = await collect(logs, (line) => {
      if (line.seq === 3) {
        fake.cutJobStreams(9004);
        fake.appendJobLines(9004, ['lost'], { end: true });
      }
    });
    assert.deepEqual(seqs, [1, 2, 3]);
    assert.equal(logs.stop, 'cut_short');
  });

  it('closes the stream when the reader stops early', async () => {
    const { fake, client } = await start();
    for await (const line of client.github.jobs.logs(9004, { follow: true })) if (line.seq === 1) break;
    await waitFor(() => fake.github!.jobs.get(9004)!.streams.size === 0);
  });

  it('refuses a job without output yet unless following, which waits until cancelled', async () => {
    const { fake, client } = await start();
    const error = await rejectsWith(client.github.jobs.logs(9005).lines(), 'CONFLICT');
    assert.equal(error.status, 409);
    const cancelled = await rejectsWith(client.github.jobs.logs(9005, { follow: true, retryWaitMs: 20, signal: AbortSignal.timeout(300) }).lines(), 'TIMEOUT');
    assert.match(cancelled.message, /cancelled/);
    assert.ok(fake.requests.filter((request) => request.path === '/v1/github/jobs/9005/logs').length > 2);
  });

  it('retries a lost stream while following, and gives up after maxRetries failures in a row', async () => {
    const { fake, client } = await start();
    fake.inject({ path: '/v1/github/jobs/9004/logs', drop: 'before' });
    await rejectsWith(client.github.jobs.logs(9004, { follow: true, retryWaitMs: 10, maxRetries: 0 }).lines(), 'NETWORK');
    fake.inject({ path: '/v1/github/jobs/9004/logs', drop: 'before' });
    const seqs: number[] = [];
    const logs = client.github.jobs.logs(9004, { follow: true, retryWaitMs: 10 });
    for await (const line of logs) {
      seqs.push(line.seq);
      if (line.seq === 3) fake.appendJobLines(9004, [], { end: true });
    }
    assert.deepEqual(seqs, [1, 2, 3]);
    fake.inject({ path: '/v1/github/jobs/9001/logs', status: 503, body: { error: 'the job\'s machine did not answer' }, times: 10 });
    await rejectsWith(client.github.jobs.logs(9001, { follow: true, retryWaitMs: 10, maxRetries: 2 }).lines(), 'UNAVAILABLE');
    assert.equal(fake.requests.filter((request) => request.path === '/v1/github/jobs/9001/logs').length, 3);
  });

  it('does not retry without follow', async () => {
    const { fake, client } = await start();
    fake.inject({ path: '/v1/github/jobs/9004/logs', drop: 'before' });
    await rejectsWith(client.github.jobs.logs(9004).lines(), 'NETWORK');
  });

  it('answers NOT_FOUND for a finished job whose log was not kept, and GONE as an older service does', async () => {
    const { fake, client } = await start();
    const error = await rejectsWith(client.github.jobs.logs(9002).lines(), 'NOT_FOUND');
    assert.equal(error.status, 404);
    assert.match(error.nextStep, /GitHub/);
    fake.inject({ path: '/v1/github/jobs/9002/logs', status: 410, body: { error: 'the job is over', next_step: "read the job's log on GitHub" } });
    assert.equal((await rejectsWith(client.github.jobs.logs(9002).lines(), 'GONE')).status, 410);
  });

  it('stops not_kept, pointing to the job on GitHub, when a read from after finds no log kept', async () => {
    const { client } = await start();
    const logs = client.github.jobs.logs(9002, { after: 5 });
    assert.deepEqual(await logs.lines(), []);
    assert.equal(logs.stop, 'not_kept');
    assert.equal(logs.nextStep, `read the job's log on GitHub: ${jobUrl(7001, 9002)}`);
    const unknown = await rejectsWith(client.github.jobs.logs(1, { after: 5 }).lines(), 'NOT_FOUND');
    assert.match(unknown.nextStep, /github\.jobs\.list/);
  });

  it('stops cut short when a read from after finds the log not kept yet (409) or an older service answers 410', async () => {
    const { fake, client } = await start();
    fake.appendJobLines(9004, [], { end: true, log: 'pending' });
    const logs = client.github.jobs.logs(9004, { after: 3 });
    assert.deepEqual(await logs.lines(), []);
    assert.equal(logs.stop, 'cut_short');
    assert.match(logs.nextStep!, /without after/);
    assert.equal((await rejectsWith(client.github.jobs.logs(9004).lines(), 'CONFLICT')).status, 409);
    fake.inject({ path: '/v1/github/jobs/9003/logs', status: 410, body: { error: 'the job is over' } });
    const older = client.github.jobs.logs(9003, { after: 2 });
    assert.deepEqual(await older.lines(), []);
    assert.equal(older.stop, 'cut_short');
  });

  it('follows a job whose log is not kept yet until it is found not kept, and ends not_kept', async () => {
    const { fake, client } = await start();
    const logs = client.github.jobs.logs(9004, { follow: true, retryWaitMs: 20 });
    const seqs = await collect(logs, (line) => {
      if (line.seq !== 3) return;
      fake.cutJobStreams(9004);
      fake.appendJobLines(9004, ['lost'], { end: true, log: 'pending' });
      setTimeout(() => fake.setJobLog(9004, 'lost'), 200);
    });
    assert.deepEqual(seqs, [1, 2, 3]);
    assert.equal(logs.stop, 'not_kept');
    assert.equal(logs.nextStep, `read the job's log on GitHub: ${jobUrl(7002, 9004)}`);
    assert.ok(fake.requests.filter((request) => request.path === '/v1/github/jobs/9004/logs').length > 3);
  });

  it('retries 429 (after its Retry-After), 502, 504 and a timeout while following, within maxRetries', async () => {
    const { fake, client } = await start({ github: true }, { timeoutMs: 200, retry: { baseDelayMs: 5, maxDelayMs: 5_000 } });
    const path = '/v1/github/jobs/9001/logs';
    fake.inject({ path, status: 429, headers: { 'retry-after': '1' }, body: { error: 'too many requests' } });
    fake.inject({ path, status: 502, body: { error: 'bad gateway' } });
    fake.inject({ path, status: 504, body: { error: 'gateway timeout' } });
    fake.inject({ path, delayMs: 1_000 });
    const started = Date.now();
    const logs = client.github.jobs.logs(9001, { follow: true, retryWaitMs: 10, maxRetries: 4 });
    assert.equal((await logs.lines()).length, 2);
    assert.equal(logs.stop, 'kept');
    assert.ok(Date.now() - started >= 1_000, 'the Retry-After was not waited for');
    assert.equal(fake.requests.filter((request) => request.path === path).length, 5);
    fake.inject({ path, status: 502, body: { error: 'bad gateway' }, times: 10 });
    await rejectsWith(client.github.jobs.logs(9001, { follow: true, retryWaitMs: 10, maxRetries: 2 }).lines(), 'MACHINE_UNREACHABLE');
    assert.equal(fake.requests.filter((request) => request.path === path).length, 8);
  });

  it("retries a failed read of the job for its link while following, though the client itself does not retry", async () => {
    const { fake, client } = await start({ github: { logLinks: true } }, { retry: { maxRetries: 0 } });
    fake.inject({ path: /^\/v1\/github\/jobs\/9003$/, status: 503, body: { error: 'unavailable' } });
    const logs = client.github.jobs.logs(9003, { follow: true, retryWaitMs: 10 });
    assert.equal((await logs.lines()).length, 4);
    assert.equal(logs.stop, 'kept');
  });

  it("reads a finished job's log from its signed link without the account's credentials", async () => {
    const { fake, client } = await start({ github: { logLinks: true } });
    assert.match((await client.github.jobs.get(9003)).log_url!, /\/cdn\/github-jobs\/9003\/job\.log\?/);
    const logs = client.github.jobs.logs(9003);
    assert.deepEqual((await logs.lines()).map((line) => line.text), ['Current runner version: 2.300.0', 'Building example-app', '', 'Build succeeded']);
    assert.equal(logs.stop, 'kept');
    const cdn = fake.requests.filter((request) => request.path.startsWith('/cdn/'));
    assert.deepEqual(cdn.map((request) => request.authorization), ['']);
    await rejectsWith(client.github.jobs.logs(9002).lines(), 'NOT_FOUND');
  });

  it('names a link that does not open as UNAVAILABLE, without the link', async () => {
    const { fake, client } = await start({ github: { logLinks: true } });
    fake.inject({ path: '/cdn/github-jobs/9003/job.log', status: 403, body: { error: 'forbidden' } });
    const error = await rejectsWith(client.github.jobs.logs(9003).lines(), 'UNAVAILABLE');
    assert.match(error.message, /link answered HTTP 403/);
    assert.doesNotMatch(error.message, /verify=/);
    assert.match(error.nextStep, /new link/);
  });

  it('says cut short when a read from after finds the job over', async () => {
    const { client } = await start();
    const logs = client.github.jobs.logs(9003, { after: 10 });
    assert.deepEqual(await logs.lines(), []);
    assert.equal(logs.stop, 'cut_short');
  });
});

describe('leases.list filters and github.runners', () => {
  it('lists runner sessions only with browser=true and filters by q, status and limit', async () => {
    const { client } = await start();
    assert.equal((await client.leases.list()).leases.length, 0);
    const all = await client.leases.list({ browser: true, q: 'lse-github-runner' });
    assert.equal(all.leases.length, 4);
    assert.equal(all.total, 4);
    const running = await client.leases.list({ browser: true, status: 'running' });
    assert.deepEqual(running.leases.map((lease) => lease.view.template), ['github-runner']);
    const page = await client.leases.list({ browser: true, limit: 1 });
    assert.equal(page.leases.length, 1);
    assert.equal(page.nextBefore, page.leases[0]!.id);
  });

  it('refuses scope=org while the service has it off', async () => {
    const { client } = await start();
    const error = await rejectsWith(client.leases.list({ scope: 'org' }), 'ORG_SCOPE_DISABLED');
    assert.equal(error.status, 403);
  });

  it("pages runner sessions and leaves out the caller's other leases", async () => {
    const { client } = await start();
    const lease = await client.leases.create({ template: 'ubuntu', name: 'lse-github-runner lookalike' });
    const first = await client.github.runners.list({ limit: 3 });
    assert.ok(first.leases.every((item) => item.view.template.startsWith('github-runner')));
    assert.equal(first.leases.length, 3);
    assert.equal(first.nextBefore, first.leases[2]!.id);
    const rest = await client.github.runners.list({ before: first.nextBefore! });
    assert.equal(rest.leases.length, 1);
    assert.equal(rest.nextBefore, undefined);
    assert.equal((await client.github.runners.get(rest.leases[0]!.id)).view.state, 'ended');
    const error = await rejectsWith(client.github.runners.get(lease.id), 'NOT_FOUND');
    assert.match(error.message, /not a GitHub runner session/);
    await lease.release();
  });
});
