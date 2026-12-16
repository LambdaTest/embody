// Prints the version to publish: exact if given, else the higher of the repo's version and published + bump.
//   node scripts/next-version.mjs <published> <repo> <patch|minor|major> [exact]
const [published, repo, bump, exact] = process.argv.slice(2);
const parse = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v ?? "");
  if (!m) throw new Error(`not a version: ${v}`);
  return m.slice(1).map(Number);
};
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const pub = parse(published);
let next;
if (exact) next = parse(exact);
else {
  const [major, minor, patch] = pub;
  const bumped = bump === "major" ? [major + 1, 0, 0] : bump === "minor" ? [major, minor + 1, 0] : [major, minor, patch + 1];
  const own = parse(repo);
  next = cmp(own, bumped) > 0 ? own : bumped;
}
if (cmp(next, pub) <= 0) {
  console.error(`${next.join(".")} is not above the published ${published}`);
  process.exit(1);
}
console.log(next.join("."));
