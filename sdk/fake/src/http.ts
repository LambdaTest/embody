import type { IncomingMessage, ServerResponse } from 'node:http';

export interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: Buffer | string | object | undefined;
  // Writes the body itself after the headers, and ends it when it will: a stream of server-sent events.
  stream?: (response: ServerResponse) => void;
}

export function json(status: number, body: object, headers: Record<string, string> = {}): Reply {
  return { status, headers: { 'content-type': 'application/json', ...headers }, body };
}

export function bytes(status: number, contentType: string, body: Buffer, headers: Record<string, string> = {}): Reply {
  return { status, headers: { 'content-type': contentType, ...headers }, body };
}

// The lease API and the proxy answer {error, next_step?, code?}; codes appear only where the real service sends them.
export function apiError(status: number, error: string, nextStep = '', code = '', headers: Record<string, string> = {}): Reply {
  const body: Record<string, string> = { error };
  if (code) body.code = code;
  if (nextStep) body.next_step = nextStep;
  return json(status, body, headers);
}

export async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function payload(reply: Reply): Buffer | string | undefined {
  if (reply.body === undefined || Buffer.isBuffer(reply.body) || typeof reply.body === 'string') return reply.body;
  return JSON.stringify(reply.body);
}

export function send(response: ServerResponse, reply: Reply): void {
  response.writeHead(reply.status, reply.headers ?? {});
  if (reply.stream) {
    response.flushHeaders();
    reply.stream(response);
    return;
  }
  response.end(payload(reply));
}

// Sends the headers and half the body, then cuts the connection, or with stallMs finishes the body that much later.
export async function sendHalf(response: ServerResponse, reply: Reply, stallMs?: number): Promise<void> {
  const data = Buffer.from(payload(reply) ?? '');
  const half = Math.floor(data.length / 2);
  response.writeHead(reply.status, { ...reply.headers, 'content-length': String(data.length) });
  response.write(data.subarray(0, half));
  await new Promise((resolve) => setTimeout(resolve, stallMs ?? 50));
  if (stallMs === undefined) response.destroy();
  else if (!response.destroyed) response.end(data.subarray(half));
}

export function parseJSON(body: Buffer): { ok: true; value: any } | { ok: false; error: string } {
  if (body.length === 0) return { ok: false, error: 'EOF' };
  try {
    return { ok: true, value: JSON.parse(body.toString('utf8')) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

export function header(headers: Record<string, string | string[] | undefined>, name: string): string {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}
