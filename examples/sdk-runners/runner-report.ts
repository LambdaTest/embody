// Reports the latest TestMu Embody Runners job of one repository: its steps, the end of its log, the machine's peak
// CPU and memory, and the credits used. It only reads.
//
//   node runner-report.ts OWNER/REPO          your jobs (LT_USERNAME and LT_ACCESS_KEY, or EMBODY_TOKEN)
//   npm run demo                              made-up jobs from the SDK's fake backend: no account, no credits
import { AgentInfraError, Client, type GitHubJob } from '@testmuai/embody-sdk';
import { startFake } from '@testmuai/embody-sdk/fake';

const [repository, mode] = process.argv.slice(2);
if (!repository?.includes('/')) {
  console.error('usage: node runner-report.ts OWNER/REPO');
  process.exit(2);
}

const fake = mode === '--demo' ? await startFake({ github: true }) : undefined;
try {
  await report(fake ? new Client({ baseUrl: fake.url, ...fake.credentials('alice') }) : new Client(), repository);
} catch (error) {
  if (!(error instanceof AgentInfraError)) throw error;
  console.error(`${error.code}: ${error.message}${error.nextStep ? `\nnext: ${error.nextStep}` : ''}`);
  process.exitCode = 1;
} finally {
  await fake?.close();
}

async function report(client: Client, repository: string): Promise<void> {
  // 1. Choose the repository's newest finished job.
  const page = await client.github.jobs.list({ repository, status: 'completed', limit: 1 });
  const latest = page.jobs[0];
  if (latest) {
    await showJob(client, await client.github.jobs.get(latest.id));
  } else {
    console.log(`No finished jobs in ${repository}. ${page.nextStep ?? 'Run a job with runs-on: embody-2vcpu-ubuntu-2404 first.'}`);
  }

  // 5. The whole organization's credits.
  const { credits } = await client.usage();
  console.log(`\nCredits: ${credits.available} left, ${credits.used_today ?? 'unknown'} used today`);
}

async function showJob(client: Client, job: GitHubJob): Promise<void> {
  // 2. The job and its steps.
  console.log(`${job.workflow} / ${job.name}: ${job.conclusion} on ${job.label}`);
  console.log(job.url);
  console.log(`Waited ${job.queued_seconds ?? '?'} s, ran ${job.duration_seconds ?? '?'} s, ${job.credits_used ?? '?'} credits`);
  for (const step of job.steps ?? []) console.log(`  ${step.number}. ${step.name}: ${step.conclusion || step.status}`);

  // 3. The end of its log. A log that was not kept is still on GitHub.
  try {
    const lines = await client.github.jobs.logs(job.id).lines();
    console.log('\nLast log lines:');
    for (const line of lines.slice(-5)) console.log(`  ${line.text}`);
  } catch (error) {
    if (!(error instanceof AgentInfraError) || !['NOT_FOUND', 'CONFLICT', 'GONE'].includes(error.code)) throw error;
    console.log(`\nNo log here: ${error.nextStep ?? 'read it on GitHub'}`);
  }

  // 4. How much of the machine it used, to pick a size.
  if (job.runner.lease_id) {
    const { minutes } = await client.leases.metrics(job.runner.lease_id);
    const cpu = Math.max(0, ...minutes.map((minute) => minute.cpu_max_pct ?? 0));
    const memory = Math.max(0, ...minutes.map((minute) => minute.mem_max_bytes ?? 0));
    if (minutes.length > 0) console.log(`\nPeak CPU ${cpu}%, peak memory ${(memory / 1e9).toFixed(1)} GB`);
  }
}
