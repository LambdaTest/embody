#!/usr/bin/env node
// @testmuai/embody-skill: the same package, skills only (no MCP client setup), for `npx @testmuai/embody-skill`.
if (!process.argv.includes("--no-mcp")) process.argv.push("--no-mcp");
await import("./embody.js");
