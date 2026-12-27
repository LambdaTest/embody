export const NO_VALUE = "-";

// CSI, OSC, or a two-character escape sequence.
const escapeSequence = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)?|\x1b[@-Z\\^_]/g;
const control = /[\x00-\x08\x0a-\x1f\x7f-\x9f]/g;

// Drops escape sequences and control characters other than tabs, so a job's text cannot drive the terminal.
export function terminalText(text) {
  return String(text ?? "").replace(escapeSequence, "").replace(control, "");
}

export function cell(text) {
  return terminalText(text).replaceAll("\t", " ").trim() || NO_VALUE;
}

const width = (text) => [...text].length;

// Aligned columns two spaces apart; the last column is not padded.
export function table(rows) {
  const widths = [];
  for (const row of rows) row.slice(0, -1).forEach((text, index) => (widths[index] = Math.max(widths[index] ?? 0, width(text))));
  return rows.map((row) => row.map((text, index) => (index < row.length - 1 ? text + " ".repeat(widths[index] - width(text) + 2) : text)).join("")).join("\n") + "\n";
}

export function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function stamp(at) {
  if (!at) return NO_VALUE;
  const time = Date.parse(at);
  return Number.isNaN(time) ? cell(at) : new Date(time).toISOString().replace(/\.\d+Z$/, "Z");
}

// As Go prints a time.Duration of whole seconds: 0s, 8s, 4m10s, 1h2m0s.
export function duration(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours) return `${hours}h${minutes}m${rest}s`;
  if (minutes) return `${minutes}m${rest}s`;
  return `${rest}s`;
}

export function seconds(count) {
  return count === null || count === undefined ? NO_VALUE : duration(count);
}

// The time from start to end, or to now while end is not known.
export function elapsed(start, end, now) {
  if (!start) return NO_VALUE;
  const until = end ? Date.parse(end) : now;
  return duration((until - Date.parse(start)) / 1000);
}

export function credits(amount) {
  return typeof amount === "number" ? amount.toFixed(2) : NO_VALUE;
}

export function byteCount(count) {
  return count < 2 ** 30 ? `${(count / 2 ** 20).toFixed(0)} MiB` : `${(count / 2 ** 30).toFixed(1)} GiB`;
}
