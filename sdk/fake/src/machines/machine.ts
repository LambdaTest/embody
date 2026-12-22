import type { Reply } from '../http.ts';

export type Dialect = 'lnrc' | 'mb-emulator' | 'mb-device';

export interface MachineRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface RecordedCall {
  method: string;
  path: string;
  query: string;
  contentType: string;
  body: unknown;
}

export interface PrepareInput {
  leaseId: string;
  epoch: number;
  expiresAt: Date;
  iosSimulatorVersions: string[];
}

export interface Machine {
  readonly dialect: Dialect;
  readonly calls: RecordedCall[];
  prepared: boolean;
  prepare(input: PrepareInput): void;
  reset(): void;
  handle(request: MachineRequest): Promise<Reply> | Reply;
}

export function record(calls: RecordedCall[], request: MachineRequest): void {
  const contentType = String(request.headers['content-type'] ?? '');
  let body: unknown = request.body.length;
  if (contentType.includes('json') || (request.body.length > 0 && request.body[0] === 0x7b)) {
    try {
      body = JSON.parse(request.body.toString('utf8'));
    } catch {
      body = request.body.length;
    }
  }
  calls.push({ method: request.method, path: request.path, query: request.query.toString(), contentType, body });
}

// The toolboxes decode these fields into Go ints: a fraction fails the whole request the way encoding/json words it.
export function fractionError(body: Record<string, unknown>, fields: string[], struct: string): string | undefined {
  for (const field of fields) {
    const value = body[field];
    if (typeof value === 'number' && !Number.isInteger(value)) return `json: cannot unmarshal number ${value} into Go struct field ${struct}.${field} of type int`;
  }
  return undefined;
}

// A tiny shell for exec: enough to prove the call went through, never a real process.
export function fakeShell(command: string, env: Record<string, string>, files: Map<string, Buffer>, home: string, user: string, cwd: string) {
  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  for (const part of command.split('&&').map((item) => item.trim()).filter(Boolean)) {
    const [name, ...args] = part.split(/\s+/);
    const expanded = args.map((arg) => arg.replace(/^["']|["']$/g, '').replace(/\$(\w+)/g, (_, key: string) => env[key] ?? ''));
    switch (name) {
      case 'echo':
        stdout += expanded.join(' ') + '\n';
        break;
      case 'pwd':
        stdout += (cwd || home) + '\n';
        break;
      case 'whoami':
        stdout += user + '\n';
        break;
      case 'true':
        break;
      case 'false':
        exitCode = 1;
        break;
      case 'exit':
        exitCode = Number.parseInt(expanded[0] ?? '0', 10) || 0;
        break;
      case 'cat': {
        const path = (expanded[0] ?? '').replace(/^~(?=\/|$)/, home);
        const content = files.get(path);
        if (content) stdout += content.toString('utf8');
        else {
          stderr += `cat: ${expanded[0]}: No such file or directory\n`;
          exitCode = 1;
        }
        break;
      }
      default:
        stderr += `bash: ${name}: command not found\n`;
        exitCode = 127;
    }
    if (exitCode !== 0) break;
  }
  return { exit_code: exitCode, stdout, stderr, duration_ms: 3, timed_out: false, output_truncated: false };
}

export function listDirectory(files: Map<string, Buffer>, directory: string) {
  const prefix = directory.endsWith('/') ? directory : directory + '/';
  const entries = new Map<string, { name: string; size: number; is_dir: boolean }>();
  for (const [path, content] of files) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    const [name, ...deeper] = rest.split('/');
    if (!name) continue;
    entries.set(name, deeper.length > 0 ? { name, size: 0, is_dir: true } : { name, size: content.length, is_dir: false });
  }
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function appIdFromName(name: string): string {
  const base = name.split('/').pop()!.replace(/\.(zip|app|apk|ipa)$/i, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return `com.fake.${base || 'app'}`;
}
