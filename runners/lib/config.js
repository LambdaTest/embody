// The API URL and the caller's credentials: a flag, then the environment, then the saved file.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

export const DEFAULT_API_URL = "https://embody-api.lambdatest.com";
export const ENV_API_URL = "EMBODY_API_URL";
export const ENV_TOKEN = "EMBODY_TOKEN";
export const ENV_USERNAME = "LT_USERNAME";
export const ENV_ACCESS_KEY = "LT_ACCESS_KEY";
export const SOURCE_ENVIRONMENT = "environment";
export const SOURCE_FILE = "file";

export function configPath(env) {
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "embody", "config.json");
  if (env.HOME) return join(env.HOME, ".config", "embody", "config.json");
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

// Each setting from the first place that has it. Credentials are a token, or a username and access key.
export function resolve(env, flagUrl) {
  const path = configPath(env);
  const file = load(path);
  const settings = { path, apiUrl: cleanUrl(flagUrl || env[ENV_API_URL] || file.api_url || DEFAULT_API_URL), username: "", accessKey: "", token: "", source: "" };
  if (env[ENV_TOKEN]) Object.assign(settings, { token: env[ENV_TOKEN], source: SOURCE_ENVIRONMENT });
  else if (env[ENV_USERNAME] && env[ENV_ACCESS_KEY]) Object.assign(settings, { username: env[ENV_USERNAME], accessKey: env[ENV_ACCESS_KEY], source: SOURCE_ENVIRONMENT });
  else if (file.username && file.access_key) Object.assign(settings, { username: file.username, accessKey: file.access_key, source: SOURCE_FILE });
  return settings;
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
