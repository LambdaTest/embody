#!/usr/bin/env node
// Its own package, apart from @testmuai/embody: installing or running embody never loads this.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(`error: FAILED: embody-runners needs Node.js 22.18 or later, and this is ${process.versions.node}\nnext: install a newer Node.js, then run it again`);
  process.exit(1);
}
process.stdout.on("error", (error) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});
const { run } = await import("../lib/cli.js");
process.exitCode = await run(process.argv.slice(2), { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env });
