import { readFileSync } from "node:fs";
import { table } from "./output.js";

export const NAME = "embody runners";
export const VERSION = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_CREDENTIALS = 3;

export class UsageError extends Error {}

export class HelpPrinted extends Error {}

const common = [
  { name: "json", kind: "bool", usage: "print JSON" },
  { name: "api-url", kind: "string", usage: "the TestMu Embody API's URL" },
];

// Reads a command's flags wherever they stand among its arguments, as Go's flag package does, and returns the flags and
// the other arguments, which must number want.
export function parse(inv, command, args, want = 0) {
  inv.command = `${command.name} `;
  const defs = [...(command.flags ?? []), ...common];
  const values = Object.fromEntries(defs.map((def) => [def.name, def.default ?? (def.kind === "bool" ? false : def.kind === "string" ? "" : 0)]));
  const rest = [];
  // Before any flag is read, so an error about one is JSON too.
  inv.json = wantsJson(args);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      rest.push(...args.slice(index + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      rest.push(arg);
      continue;
    }
    let name = arg.slice(arg.startsWith("--") ? 2 : 1);
    if (name === "" || name.startsWith("-") || name.startsWith("=")) throw new UsageError(`bad flag syntax: ${arg}`);
    let value;
    const equals = name.indexOf("=");
    if (equals >= 0) [name, value] = [name.slice(0, equals), name.slice(equals + 1)];
    const def = defs.find((item) => item.name === name);
    if (!def) {
      if (name === "help" || name === "h") {
        commandHelp(inv, command, defs);
        throw new HelpPrinted();
      }
      throw new UsageError(`flag provided but not defined: -${name}`);
    }
    if (def.kind === "bool") {
      if (value !== undefined && !BOOLS.includes(value)) throw new UsageError(`invalid boolean value "${value}" for -${name}: parse error`);
      values[name] = value === undefined || TRUE.includes(value);
      continue;
    }
    if (value === undefined) {
      if (index + 1 >= args.length) throw new UsageError(`flag needs an argument: -${name}`);
      value = args[++index];
    }
    if (def.kind === "int") {
      if (!/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new UsageError(`invalid value "${value}" for flag -${name}: parse error`);
      values[name] = Number(value);
    } else {
      values[name] = value;
    }
  }
  inv.json = values.json;
  inv.apiUrl = values["api-url"];
  if (rest.length !== want) throw new UsageError(`${command.name} takes ${want} argument(s), not ${rest.length}`);
  return { flags: values, rest };
}

const TRUE = ["true", "1", "t", "TRUE", "True", "T"];
const BOOLS = [...TRUE, "false", "0", "f", "FALSE", "False", "F"];

function wantsJson(args) {
  const end = args.indexOf("--");
  return (end < 0 ? args : args.slice(0, end)).some((arg) => {
    const match = /^--?json(?:=(.*))?$/.exec(arg);
    return Boolean(match) && (match[1] === undefined || TRUE.includes(match[1]));
  });
}

function commandHelp(inv, command, defs) {
  inv.out(`usage: ${NAME} ${command.usage}\n\n${command.about}.\n`);
  if (command.example) inv.out(`Example: ${command.example}\n`);
  inv.out("\n");
  const sorted = [...defs].sort((a, b) => (a.name < b.name ? -1 : 1));
  inv.out(table(sorted.map((def) => [`  --${def.name}${def.kind === "bool" ? "" : " VALUE"}`, def.usage])));
}
