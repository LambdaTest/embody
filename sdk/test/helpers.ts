import { startFake, type Fake, type FakeOptions } from '../fake/src/index.ts';
import { Client, type ClientOptions } from '../src/index.ts';

export async function setup(options: FakeOptions = {}) {
  const fake = await startFake({ timings: { queueMs: 10, provisionMs: 40 }, recoveringRetryAfter: '0', ...options });
  const client = (extra: ClientOptions = {}) =>
    new Client({ baseUrl: fake.url, ...fake.credentials('alice'), env: {}, retry: { baseDelayMs: 5, maxDelayMs: 50 }, ...extra });
  return { fake, client };
}

export function machineCalls(fake: Fake, leaseId: string, path: string) {
  return fake.machine(leaseId).calls.filter((call) => call.path === path);
}

export const zipBytes = (size = 64) => {
  const data = new Uint8Array(size);
  data.set([0x50, 0x4b, 0x03, 0x04]);
  return data;
};
