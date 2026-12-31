// Fails when a pull request changes a file generated in agent-infra-mcp or agent-infra-sdk: it is edited there, and a
// change made here is lost at the next sync.
//   node scripts/check-generated.mjs <base ref>
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
const show = (ref, path) => {
  try {
    return git("show", `${ref}:${path}`);
  } catch {
    return undefined;
  }
};
const sourceIn = (text) => /^<!-- Generated from ([\w-]+): edit there, not here\. -->/.exec(text ?? "")?.[1];

function sourceOf(path, base) {
  if (path.startsWith("sdk/")) return "agent-infra-sdk";
  const before = show(base, path);
  if (before !== undefined) return sourceIn(before);
  // The sync removes a guide page the server does not have.
  return /^docs\/guide\/[^/]+\.md$/.test(path) && !sourceIn(show("HEAD", path)) ? "agent-infra-mcp" : undefined;
}

const [base] = process.argv.slice(2);
if (!base) {
  console.error("usage: node scripts/check-generated.mjs <base ref>");
  process.exit(2);
}
git("rev-parse", "--verify", `${base}^{commit}`);
const changed = git("diff", "-z", "--name-only", "--no-renames", base, "HEAD").split("\0").filter(Boolean);
const problems = changed.flatMap((path) => {
  const source = sourceOf(path, base);
  return source ? [`${path} is generated: edit this in ${source}`] : [];
});
for (const problem of problems) console.error(process.env.GITHUB_ACTIONS ? `::error::${problem}` : problem);
if (problems.length) process.exitCode = 1;
else console.log("Generated files are untouched");
