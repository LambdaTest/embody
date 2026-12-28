export type ErrorCode =
  | 'NO_CREDENTIALS'
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'INVALID_ARGUMENT'
  | 'CONFLICT'
  | 'GONE'
  | 'IDEMPOTENCY_MISMATCH'
  | 'LEASE_NOT_READY'
  | 'LEASE_ENDED'
  | 'LEASE_FAILED'
  | 'LEASE_RECOVERING'
  | 'RATE_LIMITED'
  | 'AUTH_UNAVAILABLE'
  | 'UNAVAILABLE'
  | 'INSUFFICIENT_CREDITS'
  | 'BILLING_UNAVAILABLE'
  | 'MACHINE_UNREACHABLE'
  | 'UNSUPPORTED_ON_MACHINE'
  | 'WRONG_APP_TYPE'
  | 'APP_NOT_FOUND'
  | 'APP_STORAGE_UNAVAILABLE'
  | 'NOT_IMPLEMENTED'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'INTERNAL'
  | (string & {});

export interface ErrorDetails {
  leaseId?: string;
  idempotencyKey?: string;
  releaseReason?: string;
  step?: number;
  allowed?: string[];
  serverCode?: string;
  retryAfterSeconds?: number;
}

export class AgentInfraError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly nextStep: string;
  readonly details: ErrorDetails;

  constructor(code: ErrorCode, message: string, options: { status?: number; nextStep?: string; details?: ErrorDetails; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AgentInfraError';
    this.code = code;
    this.status = options.status ?? 0;
    this.nextStep = options.nextStep || defaultNextStep[code] || '';
    this.details = options.details ?? {};
  }
}

const defaultNextStep: Record<string, string> = {
  NO_CREDENTIALS: 'pass username and accessKey (or a token) to new Client(), or set LT_USERNAME and LT_ACCESS_KEY (or EMBODY_TOKEN)',
  UNAUTHORIZED: 'check the LambdaTest username and access key, or the agent token',
  NOT_FOUND: 'list your leases with client.leases.list()',
  LEASE_NOT_READY: 'wait for the lease: client.leases.get(id, { wait: 60 })',
  LEASE_ENDED: 'create a new lease',
  LEASE_FAILED: 'create a new lease; try another os_version or device if it keeps failing',
  LEASE_RECOVERING: 'the phone is briefly unusable and not billed; retry the same call in a few seconds, do not release the lease',
  RATE_LIMITED: 'slow down and retry',
  AUTH_UNAVAILABLE: 'retry in a few seconds',
  UNAVAILABLE: 'retry in a few seconds',
  INSUFFICIENT_CREDITS: 'add credits to the LambdaTest account, then try again',
  BILLING_UNAVAILABLE: 'retry in a few seconds',
  MACHINE_UNREACHABLE: 'retry; if it keeps failing, release the lease and create a new one',
  APP_NOT_FOUND: 'check the lt:// ID in LambdaTest app storage; it must belong to this account',
  APP_STORAGE_UNAVAILABLE: 'retry in a few seconds',
  TIMEOUT: 'retry, or raise the timeout',
};

const codeAliases: Record<string, ErrorCode> = {
  INVALID_ARGS: 'INVALID_ARGUMENT',
  UNSUPPORTED: 'UNSUPPORTED_ON_MACHINE',
};

// Four error shapes arrive: lease API {error, next_step}, proxy {error, code, next_step}, LNRC and the emulator
// {error: "…", allowed?}, the real device {error: {code, message, step?}}.
export function errorFromResponse(status: number, raw: string, headers: Headers, context: string): AgentInfraError {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const nested = parsed && typeof parsed.error === 'object' && parsed.error !== null ? parsed.error : undefined;
  const message: string = (nested?.message ?? (typeof parsed?.error === 'string' ? parsed.error : '')) || raw.trim() || `HTTP ${status}`;
  const serverCode: string = nested?.code ?? parsed?.code ?? '';
  const nextStep: string = nested?.next_step ?? parsed?.next_step ?? '';
  const details: ErrorDetails = {};
  if (serverCode) details.serverCode = serverCode;
  if (typeof nested?.step === 'number') details.step = nested.step;
  if (Array.isArray(parsed?.allowed)) details.allowed = parsed.allowed;
  const retryAfter = retryAfterSeconds(headers);
  if (retryAfter !== undefined) details.retryAfterSeconds = retryAfter;
  const code = codeAliases[serverCode] ?? (serverCode || codeForStatus(status, message));
  const suffix = details.allowed ? ` (allowed: ${details.allowed.join(', ')})` : '';
  return new AgentInfraError(code, `${context}: ${message}${suffix}`, { status, nextStep, details });
}

function codeForStatus(status: number, message: string): ErrorCode {
  switch (status) {
    case 400:
    case 422:
      return 'INVALID_ARGUMENT';
    case 401:
    case 403:
      return 'UNAUTHORIZED';
    case 402:
      return 'INSUFFICIENT_CREDITS';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 410:
      return 'GONE';
    case 429:
      return 'RATE_LIMITED';
    case 501:
      return 'UNSUPPORTED_ON_MACHINE';
    case 502:
    case 504:
      return 'MACHINE_UNREACHABLE';
    case 503:
      return /authentication/i.test(message) ? 'AUTH_UNAVAILABLE' : 'UNAVAILABLE';
  }
  return status >= 500 ? 'INTERNAL' : 'INVALID_ARGUMENT';
}

export function retryAfterSeconds(headers: Headers): number | undefined {
  const value = headers.get('retry-after');
  if (value === null || value.trim() === '') return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, (date - Date.now()) / 1000);
}
