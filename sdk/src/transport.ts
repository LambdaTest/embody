import { AgentInfraError, errorFromResponse, retryAfterSeconds } from './errors.ts';

export interface RetryOptions {
  maxRetries?: number;
  maxDelayMs?: number;
  baseDelayMs?: number;
}

export interface TransportOptions {
  baseUrl: string;
  authorization: string;
  fetch: typeof fetch;
  retry: Required<RetryOptions>;
  timeoutMs: number;
  userAgent: string;
}

export interface RequestOptions {
  method: string;
  url: string;
  context: string;
  authorization?: string;
  json?: unknown;
  body?: Uint8Array | string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
  // Safe to resend after a lost response: reads, releases, and creates carrying an Idempotency-Key.
  idempotent?: boolean;
}

export interface RawResponse {
  status: number;
  headers: Headers;
  body: Uint8Array;
  text(): string;
  json<T>(): T;
}

// Node's fetch gives up after 300 s without an answer. Calls allowed longer than that lift its limit: timeoutMs bounds them.
const nodeFetchLimitMs = 300_000;
const nodeDispatcher = Symbol.for('undici.globalDispatcher.1');

type Dispatcher = NonNullable<RequestInit['dispatcher']>;

function withoutFetchLimit(): { dispatcher?: Dispatcher } {
  const dispatcher = (globalThis as { [nodeDispatcher]?: Dispatcher })[nodeDispatcher];
  if (!dispatcher) return {};
  const dispatch: Dispatcher['dispatch'] = (options, handler) => dispatcher.dispatch({ ...options, headersTimeout: 0, bodyTimeout: 0 }, handler);
  return { dispatcher: { dispatch } as Dispatcher };
}

export class Transport {
  readonly options: TransportOptions;

  constructor(options: TransportOptions) {
    this.options = options;
  }

  async request(request: RequestOptions): Promise<RawResponse> {
    const { retry } = this.options;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      let body: Uint8Array;
      try {
        ({ response, body } = await this.once(request));
      } catch (error) {
        if (error instanceof AgentInfraError && error.code === 'TIMEOUT') throw error;
        if (request.signal?.aborted) throw new AgentInfraError('TIMEOUT', `${request.context}: cancelled`, { cause: error });
        const failure = new AgentInfraError('NETWORK', `${request.context}: ${(error as Error).message}`, { cause: error, nextStep: 'check the network and retry' });
        if (!request.idempotent || attempt >= retry.maxRetries) throw failure;
        await sleep(backoff(attempt, retry), request.signal);
        continue;
      }
      const raw = wrap(response, body);
      if (response.status < 300) return raw;
      // 429 and 503 are refusals before the machine saw the call (rate limit, recovering phone, auth or route
      // lookup unavailable), so even exec may be resent.
      if ((response.status === 429 || response.status === 503) && attempt < retry.maxRetries) {
        const after = retryAfterSeconds(response.headers);
        const delay = after === undefined ? backoff(attempt, retry) : Math.min(after * 1000, retry.maxDelayMs);
        await sleep(delay, request.signal);
        continue;
      }
      throw errorFromResponse(response.status, raw.text(), response.headers, request.context);
    }
  }

  // The timeout covers the body too: a stalled or cut-off download fails here like a failed send.
  private async once(request: RequestOptions): Promise<{ response: Response; body: Uint8Array }> {
    const headers: Record<string, string> = { 'user-agent': this.options.userAgent, ...request.headers };
    const authorization = request.authorization ?? this.options.authorization;
    if (authorization) headers.authorization = authorization;
    let body: RequestInit["body"];
    if (request.json !== undefined) {
      body = JSON.stringify(request.json);
      headers['content-type'] ??= 'application/json';
    } else if (request.body !== undefined) {
      body = request.body as RequestInit["body"];
      headers['content-type'] ??= 'application/octet-stream';
    }
    const timeoutMs = request.timeoutMs ?? this.options.timeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    try {
      const response = await this.options.fetch(request.url, { method: request.method, headers, body, signal, ...(timeoutMs > nodeFetchLimitMs ? withoutFetchLimit() : {}) });
      return { response, body: new Uint8Array(await response.arrayBuffer()) };
    } catch (error) {
      if (timeout.aborted && !request.signal?.aborted) {
        throw new AgentInfraError('TIMEOUT', `${request.context}: no answer within ${timeoutMs} ms`, { cause: error });
      }
      throw error;
    }
  }
}

function wrap(response: Response, body: Uint8Array): RawResponse {
  return {
    status: response.status,
    headers: response.headers,
    body,
    text: () => new TextDecoder().decode(body),
    json: <T>() => JSON.parse(new TextDecoder().decode(body)) as T,
  };
}

function backoff(attempt: number, retry: Required<RetryOptions>): number {
  const exponential = retry.baseDelayMs * 2 ** attempt;
  return Math.min(retry.maxDelayMs, exponential / 2 + Math.random() * (exponential / 2));
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AgentInfraError('TIMEOUT', 'cancelled while waiting to retry', { cause: signal?.reason }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
