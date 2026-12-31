// Creates the GitHub release of a published version, with GitHub's generated notes since the previous tag of the same
// kind (cli-v, sdk-v or mcp-v). Does nothing when the release exists, so it is safe to run again.
//   node scripts/create-release.mjs <tag>
import { execFileSync } from "node:child_process";

const repo = process.env.GITHUB_REPOSITORY || "LambdaTest/embody";
const products = { cli: "@testmuai/embody", sdk: "@testmuai/embody-sdk", mcp: "MCP Registry com.testmuai/embody" };

const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

function parseTag(tag) {
  const [, kind, version] = /^(cli|sdk|mcp)-v(\d+\.\d+\.\d+)$/.exec(tag) ?? [];
  return kind && { kind, version, title: `${products[kind]} ${version}` };
}

function compareVersions(a, b) {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

function releaseExists(tag) {
  try {
    gh("api", "--silent", `repos/${repo}/releases/tags/${tag}`);
    return true;
  } catch (error) {
    if (String(error.stderr).includes("HTTP 404")) return false;
    throw error;
  }
}

function previousTag({ kind, version }) {
  const refs = JSON.parse(gh("api", "--paginate", "--slurp", `repos/${repo}/git/matching-refs/tags/${kind}-v`)).flat();
  const versions = refs.map(({ ref }) => parseTag(ref.replace("refs/tags/", ""))?.version).filter((other) => other && compareVersions(other, version) < 0);
  return versions.length ? `${kind}-v${versions.sort(compareVersions).at(-1)}` : undefined;
}

const [tag] = process.argv.slice(2);
const release = parseTag(tag ?? "");
if (!release) {
  console.error("usage: node scripts/create-release.mjs <cli|sdk|mcp>-v<version>");
  process.exit(2);
}
if (releaseExists(tag)) {
  console.log(`${tag} already has a release`);
} else {
  const previous = previousTag(release);
  // Without a start tag GitHub compares with the latest release, which can be another package's.
  const notes = previous ? ["--generate-notes", "--notes-start-tag", previous] : ["--notes", `First ${release.kind}-v release.`];
  gh("release", "create", tag, "--repo", repo, "--title", release.title, `--latest=${release.kind === "cli"}`, "--verify-tag", ...notes);
  console.log(`Created the ${tag} release${previous ? `, changes since ${previous}` : ""}`);
}
