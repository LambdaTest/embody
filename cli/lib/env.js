import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PACKAGE = "@testmuai/embody";
export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
export const SERVER_NAME = "embody";

// EMBODY_HOME replaces the home folder, for tests only.
export const home = () => process.env.EMBODY_HOME || homedir();
export const mcpUrl = () => process.env.EMBODY_MCP_URL || "https://embody-mcp.lambdatest.com/mcp";
export const authUrl = () => (process.env.EMBODY_AUTH_URL || "https://auth.lambdatest.com").replace(/\/+$/, "");
export const stateDir = () => process.env.EMBODY_STATE_DIR || join(home(), ".config", "embody");
