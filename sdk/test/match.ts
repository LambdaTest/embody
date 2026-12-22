// The matching rules in conformance/README.md.
const missing = Symbol('missing');

type Json = unknown;

export function match(path: string, expected: Json, actual: Json | typeof missing): string[] {
  if (isOperator(expected)) return matchOperators(path, expected as Record<string, Json>, actual);
  if (actual === missing) return zeroish(expected) ? [] : [`${path}: missing, want ${show(expected)}`];
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return [`${path}: got ${show(actual)}, want ${show(expected)}`];
    return expected.flatMap((item, index) => match(`${path}[${index}]`, item, actual[index]));
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return [`${path}: got ${show(actual)}, want an object`];
    const got = actual as Record<string, Json>;
    return Object.keys(expected)
      .sort()
      .flatMap((key) => match(`${path}.${key}`, (expected as Record<string, Json>)[key], key in got ? got[key] : missing));
  }
  if (expected === null ? actual === null : expected === actual) return [];
  return [`${path}: got ${show(actual)}, want ${show(expected)}`];
}

function matchOperators(path: string, operators: Record<string, Json>, actual: Json | typeof missing): string[] {
  const absent = actual === missing;
  const problems: string[] = [];
  const fail = (text: string) => problems.push(`${path}: got ${show(actual)}, ${text}`);
  for (const name of Object.keys(operators).sort()) {
    const want = operators[name];
    if (absent && name !== '$absent' && name !== '$present') {
      fail(`want ${name} ${show(want)}`);
      continue;
    }
    switch (name) {
      case '$absent':
        if (absent !== (want === true)) fail(`want $absent ${want}`);
        break;
      case '$present':
        if (absent === (want === true)) fail(`want $present ${want}`);
        break;
      case '$exact':
        if (JSON.stringify(sortKeys(want)) !== JSON.stringify(sortKeys(actual))) fail(`want exactly ${show(want)}`);
        break;
      case '$match':
        if (typeof actual !== 'string' || !re2(want as string).test(actual)) fail(`want a match for /${want}/`);
        break;
      case '$contains':
        if (!contains(actual, want)) fail(`want it to contain ${show(want)}`);
        break;
      case '$contains_all':
        for (const item of want as Json[]) if (!contains(actual, item)) fail(`want it to contain ${show(item)}`);
        break;
      case '$one_of':
        if (!(want as Json[]).some((option) => match(path, option, actual).length === 0)) fail(`want one of ${show(want)}`);
        break;
      case '$len':
      case '$min_len': {
        const length = Array.isArray(actual) ? actual.length : typeof actual === 'string' ? Buffer.byteLength(actual) : -1;
        if ((name === '$len' && length !== want) || (name === '$min_len' && length < (want as number))) fail(`want ${name} ${want}`);
        break;
      }
      case '$last':
        if (!Array.isArray(actual) || actual.length === 0) fail(`want a last element matching ${show(want)}`);
        else problems.push(...match(`${path}[last]`, want, actual.at(-1)));
        break;
      case '$gt':
      case '$gte':
      case '$lt':
      case '$lte':
      case '$approx': {
        const limit = want as number;
        const got = actual as number;
        const pass =
          typeof actual === 'number' &&
          { $gt: got > limit, $gte: got >= limit, $lt: got < limit, $lte: got <= limit, $approx: Math.abs(got - limit) < 1e-6 }[name];
        if (!pass) fail(`want ${name} ${limit}`);
        break;
      }
      default:
        fail(`unknown operator ${name}`);
    }
  }
  return problems;
}

// The scenarios use RE2 syntax; JavaScript has no leading (?i) group, only flags.
function re2(pattern: string): RegExp {
  const inline = /^\(\?([ims]+)\)/.exec(pattern);
  return inline ? new RegExp(pattern.slice(inline[0].length), inline[1]) : new RegExp(pattern);
}

function contains(actual: Json, want: Json): boolean {
  if (Array.isArray(actual)) return actual.some((item) => match('', want, item).length === 0);
  if (typeof actual === 'string') return typeof want === 'string' && actual.includes(want);
  return false;
}

function isOperator(value: Json): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => key.startsWith('$'));
}

function zeroish(value: Json): boolean {
  return value === null || value === '' || value === 0 || value === false;
}

function sortKeys(value: Json): Json {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, Json>)[key])]),
    );
  }
  return value;
}

export function show(value: Json | typeof missing): string {
  if (value === missing) return '(missing)';
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 300 ? text.slice(0, 300) + '…' : text;
}
