// The API URL and the caller's credentials: the environment's with a flag's or the environment's URL, else the saved file's.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { RunnerError } from "./api.js";
import { NAME } from "./args.js";

export const DEFAULT_API_URL = "https://embody-api.lambdatest.com";
export const ENV_API_URL = "EMBODY_API_URL";
export const ENV_TOKEN = "EMBODY_TOKEN";
export const ENV_USERNAME = "LT_USERNAME";
export const ENV_ACCESS_KEY = "LT_ACCESS_KEY";
export const SOURCE_ENVIRONMENT = "environment";
export const SOURCE_FILE = "file";

// Windows sets USERPROFILE, not HOME, and os.homedir() reads it.
export function configPath(env) {
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "embody", "config.json");
  const home = env.HOME || homedir();
  if (home) return join(home, ".config", "embody", "config.json");
  throw new Error("no home directory: set HOME or XDG_CONFIG_HOME");
}

export function load(path) {
  let data;
  try {
    data = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(`read the saved sign-in: ${error.message}`);
  }
  try {
    const file = JSON.parse(data);
    return file && typeof file === "object" ? file : {};
  } catch (error) {
    throw new Error(`read the saved sign-in ${path}: ${error.message}`);
  }
}

// Written for its owner only, replacing an earlier one in one step.
export function save(path, file) {
  const dir = dirname(path);
  const saved = {};
  for (const key of ["username", "access_key", "api_url"]) if (file[key]) saved[key] = file[key];
  const temp = join(dir, `config.json.${randomBytes(6).toString("hex")}`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(temp, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw new Error(`save the sign-in: ${error.message}`);
  }
}

export function remove(path) {
  try {
    rmSync(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw new Error(`remove the saved sign-in: ${error.message}`);
  }
}

// Credentials are a token, or a username and access key: the environment's, or else the saved ones. A URL and a key go
// together, so a key reaches only an API it is meant for: the environment's key goes to --api-url, EMBODY_API_URL or
// the default, and the saved key only to the URL it was saved for. savedFor names that URL when it is not the one asked.
export function resolve(env, flagUrl) {
  const path = configPath(env);
  const file = load(path);
  const asked = askedUrl(env, flagUrl);
  const settings = { path, apiUrl: asked || DEFAULT_API_URL, username: "", accessKey: "", token: "", source: "", savedFor: "" };
  const token = oneLine(env[ENV_TOKEN], ENV_TOKEN, tokenNextStep);
  const username = oneLine(env[ENV_USERNAME], ENV_USERNAME);
  const accessKey = oneLine(env[ENV_ACCESS_KEY], ENV_ACCESS_KEY);
  if (token) return Object.assign(settings, { token, source: SOURCE_ENVIRONMENT });
  if (username && accessKey) return Object.assign(settings, { username, accessKey, source: SOURCE_ENVIRONMENT });
  const saved = { username: oneLine(file.username, `the username in ${path}`, relogin), accessKey: oneLine(file.access_key, `the access key in ${path}`, relogin) };
  if (!saved.username || !saved.accessKey) return settings;
  const savedUrl = file.api_url ? cleanUrl(file.api_url) : DEFAULT_API_URL;
  if (asked && asked !== savedUrl) return Object.assign(settings, { savedFor: savedUrl });
  return Object.assign(settings, { apiUrl: savedUrl, ...saved, source: SOURCE_FILE });
}

// The URL the caller named, with --api-url or EMBODY_API_URL, or "".
export function askedUrl(env, flagUrl) {
  const raw = flagUrl || env[ENV_API_URL];
  return raw ? cleanUrl(raw) : "";
}

const tokenNextStep = "set it on one line: on Linux, `base64 -w0` does not wrap it at 76 characters";
const relogin = `run \`${NAME} auth login\` again`;

// A credential without the spaces around it. One with a line break inside cannot go in a header, and the error fetch
// gives for it shows it, so it is refused here without being shown.
export function oneLine(value, what, nextStep = "set it on one line") {
  const text = String(value ?? "").trim();
  if (/[\r\n]/.test(text)) throw new RunnerError("NO_CREDENTIALS", `${what} has a line break inside`, { nextStep });
  return text;
}

export function signedIn(settings) {
  return Boolean(settings.token || (settings.username && settings.accessKey));
}

// Refuses a URL that would send the credentials in the clear or to a second place.
export function cleanUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw).trim().replace(/\/+$/, ""));
  } catch {
    parsed = undefined;
  }
  if (!parsed || !parsed.host || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`the API URL must be a URL like ${DEFAULT_API_URL}, without a username, query or fragment`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const local = host === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(host) || host === "::1";
  if (parsed.protocol !== "https:" && (parsed.protocol !== "http:" || !local)) {
    throw new Error("the API URL must be https; http is allowed for localhost only");
  }
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
}
