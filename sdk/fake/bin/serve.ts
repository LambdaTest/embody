// Starts the fake on a free port plus a control server, and prints one JSON line {url, control} for tests in
// other languages. Options: a FakeOptions JSON object as the first argument. Exits when stdin closes.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startFake, type Fault, type FakeOptions, type LnrcMachine } from '../src/index.ts';

const options: FakeOptions = JSON.parse(process.argv[2] || '{}');
const fake = await startFake({ ...options, port: 0, host: '127.0.0.1' });

type Handler = (input: any, query: URLSearchParams) => unknown;

const routes: Record<string, Handler> = {
  'POST /inject': (input) => {
    const fault: Fault = { ...input };
    if (typeof input.path_pattern === 'string') fault.path = new RegExp(input.path_pattern);
    delete (fault as any).path_pattern;
    fake.inject(fault);
    return {};
  },
  'POST /recovering': (input) => fake.setRecovering(input.id, input.ms),
  'POST /expire': (input) => fake.expire(input.id),
  'POST /exhaust-credits': (input) => fake.exhaustCredits(input.id),
  'POST /advance': (input) => fake.advance(input.ms),
  'POST /github/append': (input) => fake.appendJobLines(input.id, input.texts ?? [], { end: input.end === true, ...(input.log ? { log: input.log } : {}) }),
  'POST /github/log': (input) => fake.setJobLog(input.id, input.log),
  'POST /github/cut': (input) => fake.cutJobStreams(input.id),
  'POST /never-prepare': (input) => {
    fake.lease(input.id).prepareDueAt = Number.MAX_SAFE_INTEGER;
  },
  'POST /simulator-screen': (input) => {
    (fake.machine(input.id) as LnrcMachine).simulatorScreen = input.screen;
  },
  'GET /calls': (_, query) => fake.machine(query.get('id')!).calls,
  'GET /lease': (_, query) => {
    const lease = fake.lease(query.get('id')!);
    return { id: lease.id, state: lease.state, release_reason: lease.endReason ?? '' };
  },
  'GET /leases': () => ({
    count: fake.service.leases.size,
    leases: [...fake.service.leases.values()].map((lease) => ({ id: lease.id, state: lease.state })),
  }),
  'GET /requests': () => fake.requests,
  'GET /credentials': (_, query) => fake.credentials(query.get('user') || 'alice'),
  'GET /agent-key': (_, query) => ({ key: fake.agentKey(query.get('user') || 'alice', query.get('audience') || 'ci') }),
};

async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://control');
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const handler = routes[`${request.method} ${url.pathname}`];
  let status = 200;
  let body: unknown;
  if (!handler) {
    status = 404;
    body = { error: `no control route ${request.method} ${url.pathname}` };
  } else {
    try {
      const raw = Buffer.concat(chunks).toString('utf8');
      body = (await handler(raw ? JSON.parse(raw) : {}, url.searchParams)) ?? {};
    } catch (error) {
      status = 400;
      body = { error: (error as Error).message };
    }
  }
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

const control = createServer((request, response) => void serve(request, response));
await new Promise<void>((resolve) => control.listen(0, '127.0.0.1', resolve));
const port = (control.address() as AddressInfo).port;
process.stdout.write(JSON.stringify({ url: fake.url, control: `http://127.0.0.1:${port}` }) + '\n');

const stop = async () => {
  control.closeAllConnections();
  control.close();
  await fake.close();
  process.exit(0);
};
process.stdin.on('end', () => void stop());
process.stdin.on('close', () => void stop());
process.stdin.resume();
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
