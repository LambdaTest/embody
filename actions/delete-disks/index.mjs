import { appendFileSync } from "node:fs";

const KINDS = ["builder", "docker", "git", "sticky"];

function input(name, env = process.env) {
  return (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();
}

function setOutput(name, value, env = process.env) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

// The disks of one repository, filtered by kind and name, as GET /v1/github/disks lists them.
export function matching(disks, { repository, kinds, name }) {
  const repo = repository.toLowerCase();
  return disks.filter(
    (disk) =>
      (disk.repository ?? "").toLowerCase() === repo &&
      (kinds.length === 0 || kinds.includes(disk.kind)) &&
      (!name || disk.name === name),
  );
}

export async function run({ env = process.env, fetch = globalThis.fetch, log = console.log } = {}) {
  const user = env.LT_USERNAME, key = env.LT_ACCESS_KEY;
  if (!user || !key) throw new Error("set LT_USERNAME and LT_ACCESS_KEY from the repository's secrets in this step's env");
  const repository = input("repository", env);
  if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) throw new Error(`repository must be owner/name, got "${repository}"`);
  const kinds = input("kind", env).split(",").map((kind) => kind.trim()).filter(Boolean);
  const unknown = kinds.filter((kind) => !KINDS.includes(kind));
  if (unknown.length) throw new Error(`unknown kind ${unknown.join(", ")}: use ${KINDS.join(", ")}`);
  const name = input("name", env);
  const dryRun = input("dry-run", env) === "true";
  const api = (input("api-url", env) || "https://embody-api.lambdatest.com").replace(/\/+$/, "");
  const headers = { authorization: `Basic ${Buffer.from(`${user}:${key}`).toString("base64")}`, accept: "application/json" };

  const listed = await fetch(`${api}/v1/github/disks`, { headers });
  if (!listed.ok) throw new Error(`list disks: HTTP ${listed.status} ${(await listed.text()).slice(0, 300)}`);
  const found = matching((await listed.json()).disks ?? [], { repository, kinds, name });
  let deleted = 0, skipped = 0;
  for (const disk of found) {
    const label = `${disk.kind ?? "disk"} ${disk.name ?? disk.id}`;
    if (disk.in_use) {
      skipped++;
      log(`skipped ${label}: a running job uses it`);
      continue;
    }
    if (dryRun) {
      log(`would delete ${label}`);
      continue;
    }
    const answer = await fetch(`${api}/v1/github/disks/${encodeURIComponent(disk.id)}`, { method: "DELETE", headers });
    if (answer.status === 409) {
      skipped++;
      log(`skipped ${label}: a running job uses it`);
    } else if (answer.ok || answer.status === 404) {
      deleted++;
      log(`deleted ${label}`);
    } else {
      throw new Error(`delete ${label}: HTTP ${answer.status} ${(await answer.text()).slice(0, 300)}`);
    }
  }
  if (found.length === 0) log(`no saved disks of ${repository} match`);
  setOutput("deleted", deleted, env);
  setOutput("skipped", skipped, env);
  return { deleted, skipped, matched: found.length };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  run().catch((error) => {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
