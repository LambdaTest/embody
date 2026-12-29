#!/usr/bin/env node
import { startFake } from './server.ts';

const port = Number.parseInt(process.env.FAKE_PORT ?? '8790', 10);
const fake = await startFake({
  port,
  host: process.env.FAKE_HOST ?? '127.0.0.1',
  timings: {
    queueMs: Number.parseInt(process.env.FAKE_QUEUE_MS ?? '1000', 10),
    provisionMs: Number.parseInt(process.env.FAKE_PROVISION_MS ?? '3000', 10),
  },
  github: process.env.FAKE_GITHUB === '0' ? false : { logLinks: process.env.FAKE_GITHUB_LOG_LINKS === '1' },
});
const alice = fake.credentials('alice');
console.log(`agent-infra fake on ${fake.url}`);
console.log(`  lease API      ${fake.url}/v1/templates, ${fake.url}/v1/leases`);
console.log(`  usage, GitHub  ${fake.url}/v1/usage, ${fake.url}/v1/github/jobs (FAKE_GITHUB=0: no jobs)`);
console.log(`  toolbox proxy  ${fake.url}/v1/leases/{id}/toolbox/...`);
console.log(`  OAuth          ${fake.url}/.well-known/oauth-authorization-server`);
console.log(`  user           LT_USERNAME=${alice.username} LT_ACCESS_KEY=${alice.accessKey} (fake)`);
const stop = () => fake.close().then(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
