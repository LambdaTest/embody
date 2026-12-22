import type { AgentInfraError } from './errors.ts';

export type ConflictKind = 'not_prepared' | 'lease_state' | 'lease_expired' | 'idempotency_in_flight' | 'idempotency_mismatch' | 'other';

// Codes win; the strings below are the only messages the SDK reads, matched where a service sends no code yet.
export const conflictCodes: Record<string, ConflictKind> = {
  LEASE_EXPIRED: 'not_prepared',
  LEASE_NOT_READY: 'lease_state',
  IDEMPOTENCY_IN_FLIGHT: 'idempotency_in_flight',
  IDEMPOTENCY_MISMATCH: 'idempotency_mismatch',
};

export const conflictMessages: ReadonlyArray<{ kind: ConflictKind; pattern: RegExp; source: string }> = [
  { kind: 'not_prepared', pattern: /must be prepared first/, source: 'LNRC before prepare' },
  { kind: 'not_prepared', pattern: /no emulator is confined/, source: 'MB emulator before prepare' },
  { kind: 'lease_expired', pattern: /^lease has expired/, source: 'proxy, expired lease the sweeper has not ended' },
  { kind: 'lease_state', pattern: /^lease is \w+/, source: 'proxy, lease not ready' },
  { kind: 'idempotency_in_flight', pattern: /still being handled/, source: 'lease service, first request with the key still inserting' },
];

export function classifyConflict(error: AgentInfraError): ConflictKind {
  if (error.status !== 409) return 'other';
  const byCode = error.details.serverCode ? conflictCodes[error.details.serverCode] : undefined;
  if (byCode) return byCode;
  const message = error.message.slice(error.message.indexOf(': ') + 2);
  return conflictMessages.find((entry) => entry.pattern.test(message))?.kind ?? 'other';
}
