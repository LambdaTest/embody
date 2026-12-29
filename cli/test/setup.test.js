import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/embody.js", import.meta.url));
const URL_ = "https://embody-mcp.lambdatest.com/mcp";

// Fake `claude` and `code` commands that keep their MCP servers in a JSON file. PATH holds only these, so the tests
// can never reach the real clients on this machine.
function fakeClis(names) {
  const bin = mkdtempSync(join(tmpdir(), "embody-bin-"));
  const state = join(bin, "state.json");
  writeFileSync(state, "{}");
  const script = (body) => `#!${process.execPath}\nconst fs=require("fs");const f=${JSON.stringify(state)};const s=JSON.parse(fs.readFileSync(f,"utf8"));const a=process.argv.slice(2);fs.appendFileSync(f+".log",JSON.stringify(a)+"\\n");\n${body}\nfs.writeFileSync(f,JSON.stringify(s));\n`;
  const scripts = {
    claude: script(`if(a[0]==="--version"){console.log("2.0")}
else if(a[1]==="get"){if(!s.claude){console.error("No MCP server found");process.exit(1)}console.log("embody:\\n  Type: http\\n  URL: "+s.claude)}
else if(a[1]==="add"){s.claude=a[a.length-1]}
else if(a[1]==="remove"){delete s.claude}`),
    code: script(`if(a[0]==="--version"){console.log("1.99")}
else if(a[0]==="--add-mcp"){const e=JSON.parse(a[1]);const p=process.env.VSCODE_MCP_JSON;const c=fs.existsSync(p)?JSON.parse(fs.readFileSync(p,"utf8")):{};c.servers={...c.servers,[e.name]:{type:e.type,url:e.url}};fs.mkdirSync(require("path").dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(c))}`),
  };
  for (const name of names) {
    writeFileSync(join(bin, name), scripts[name]);
    chmodSync(join(bin, name), 0o755);
  }
  return { bin, state: () => JSON.parse(readFileSync(state, "utf8")), calls: () => (existsSync(`${state}.log`) ? readFileSync(`${state}.log`, "utf8") : "") };
}

const vscodeMcp = (home) =>
  platform() === "darwin" ? join(home, "Library/Application Support/Code/User/mcp.json") : join(home, ".config/Code/User/mcp.json");

function setup(dirs = [], clis = []) {
  const home = mkdtempSync(join(tmpdir(), "embody-home-"));
  for (const dir of dirs) mkdirSync(join(home, dir), { recursive: true });
  const fake = fakeClis(clis);
  const run = (...args) => {
    const r = spawnSync(process.execPath, [cli, ...args, "--no-skills"], {
      env: { ...process.env, EMBODY_HOME: home, PATH: fake.bin, VSCODE_MCP_JSON: vscodeMcp(home), EMBODY_MCP_URL: "" },
      encoding: "utf8",
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  return { home, fake, run, json: (p) => JSON.parse(readFileSync(join(home, p), "utf8")), text: (p) => readFileSync(join(home, p), "utf8") };
}

test("adds the server to every client found, and a second run changes nothing", () => {
  const t = setup([".cursor", ".gemini", ".codex"], ["claude", "code"]);
  const first = t.run();
  assert.equal(first.code, 0, first.out);
  assert.deepEqual(t.json(".cursor/mcp.json"), { mcpServers: { embody: { url: URL_ } } });
  assert.deepEqual(t.json(".gemini/settings.json"), { mcpServers: { embody: { httpUrl: URL_ } } });
  assert.equal(t.text(".codex/config.toml"), `[mcp_servers.embody]\nurl = "${URL_}"\n`);
  assert.equal(t.fake.state().claude, URL_);
  assert.match(t.fake.calls(), /\["mcp","add","--scope","user","--transport","http","embody","https:\/\/embody-mcp\.lambdatest\.com\/mcp"\]/);
  assert.deepEqual(JSON.parse(readFileSync(vscodeMcp(t.home), "utf8")).servers.embody, { type: "http", url: URL_ });
  assert.match(first.out, /codex mcp login embody/);

  const second = t.run();
  assert.equal(second.code, 0);
  assert.equal((second.out.match(/already set/g) || []).length, 5);
  assert.equal(t.text(".codex/config.toml"), `[mcp_servers.embody]\nurl = "${URL_}"\n`);
});

test("keeps the rest of each config file and backs it up once", () => {
  const t = setup([".cursor", ".gemini", ".codex"]);
  writeFileSync(join(t.home, ".cursor/mcp.json"), JSON.stringify({ mcpServers: { other: { url: "https://x" } }, keep: 1 }));
  writeFileSync(join(t.home, ".gemini/settings.json"), JSON.stringify({ theme: "dark" }));
  const toml = 'model = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n';
  writeFileSync(join(t.home, ".codex/config.toml"), toml);

  assert.equal(t.run().code, 0);
  assert.deepEqual(t.json(".cursor/mcp.json"), { mcpServers: { other: { url: "https://x" }, embody: { url: URL_ } }, keep: 1 });
  assert.deepEqual(t.json(".gemini/settings.json"), { theme: "dark", mcpServers: { embody: { httpUrl: URL_ } } });
  assert.equal(t.text(".codex/config.toml"), `${toml}\n[mcp_servers.embody]\nurl = "${URL_}"\n`);
  assert.equal(t.text(".codex/config.toml.embody-backup"), toml);

  assert.equal(t.run("uninstall").code, 0);
  assert.deepEqual(t.json(".cursor/mcp.json"), { mcpServers: { other: { url: "https://x" } }, keep: 1 });
  assert.deepEqual(t.json(".gemini/settings.json"), { theme: "dark", mcpServers: {} });
  assert.equal(t.text(".codex/config.toml"), toml);
});

test("skips clients that are not installed", () => {
  const t = setup([".cursor"]);
  const { code, out } = t.run();
  assert.equal(code, 0);
  for (const name of ["Claude Code", "VS Code", "Codex CLI", "Gemini CLI"]) assert.match(out, new RegExp(`skipped ${name}: not found`));
  assert.ok(!existsSync(join(t.home, ".gemini")));
  assert.ok(!existsSync(join(t.home, ".codex")));
});

test("--client limits setup to the named clients, and an unknown one fails", () => {
  const t = setup([".cursor", ".gemini"], ["claude"]);
  assert.equal(t.run("--client=cursor").code, 0);
  assert.ok(existsSync(join(t.home, ".cursor/mcp.json")));
  assert.ok(!existsSync(join(t.home, ".gemini/settings.json")));
  assert.equal(t.fake.state().claude, undefined);
  const bad = t.run("--client=cursor,nope");
  assert.equal(bad.code, 1);
  assert.match(bad.out, /unknown client nope/);
});

test("refuses an embody entry that points elsewhere, replaces it with --force, and uninstall leaves it alone", () => {
  const t = setup([".cursor"]);
  const other = { mcpServers: { embody: { url: "https://my-own.example/mcp" } } };
  writeFileSync(join(t.home, ".cursor/mcp.json"), JSON.stringify(other));

  const refused = t.run();
  assert.equal(refused.code, 1);
  assert.match(refused.out, /refused Cursor: it already has an "embody" server \(https:\/\/my-own\.example\/mcp\)/);
  assert.deepEqual(t.json(".cursor/mcp.json"), other);

  const kept = t.run("uninstall");
  assert.equal(kept.code, 1);
  assert.deepEqual(t.json(".cursor/mcp.json"), other);

  assert.equal(t.run("--force").code, 0);
  assert.deepEqual(t.json(".cursor/mcp.json"), { mcpServers: { embody: { url: URL_ } } });
});

test("a config file that is not plain JSON is left unchanged", () => {
  const t = setup([".cursor"]);
  const withComment = '{\n  // my servers\n  "mcpServers": {}\n}\n';
  writeFileSync(join(t.home, ".cursor/mcp.json"), withComment);
  const { code, out } = t.run();
  assert.equal(code, 1);
  assert.match(out, /failed  Cursor: .*not plain JSON/);
  assert.equal(t.text(".cursor/mcp.json"), withComment);
});

test("--version, -v and version print the version and set nothing up", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const t = setup([".cursor"], ["claude"]);
  for (const args of [["--version"], ["-v"], ["version"], ["setup", "--version"]]) {
    const r = t.run(...args);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.out, `${version}\n`, args.join(" "));
  }
  assert.equal(existsSync(join(t.home, ".cursor/mcp.json")), false);
  assert.equal(t.fake.calls(), "");
});

test("an unknown option is a usage error, and sets nothing up", () => {
  const t = setup([".cursor"], ["claude"]);
  for (const option of ["--verison", "-x", "--client"]) {
    const r = t.run(option);
    assert.equal(r.code, 2, r.out);
    assert.ok(r.out.startsWith(`error: unknown option ${option}\n\nUsage: npx @testmuai/embody`), r.out);
  }
  assert.equal(existsSync(join(t.home, ".cursor/mcp.json")), false);
  assert.equal(t.fake.calls(), "");
});

test("--dry-run changes nothing", () => {
  const t = setup([".cursor", ".codex"], ["claude"]);
  const { code, out } = t.run("--dry-run");
  assert.equal(code, 0);
  assert.match(out, /Cursor: added \(dry run\)/);
  assert.ok(!existsSync(join(t.home, ".cursor/mcp.json")));
  assert.ok(!existsSync(join(t.home, ".codex/config.toml")));
  assert.equal(t.fake.state().claude, undefined);
});

test("uninstall removes the server from Claude Code and VS Code", () => {
  const t = setup([], ["claude", "code"]);
  assert.equal(t.run().code, 0);
  assert.equal(t.run("uninstall").code, 0);
  assert.equal(t.fake.state().claude, undefined);
  assert.deepEqual(JSON.parse(readFileSync(vscodeMcp(t.home), "utf8")).servers, {});
});

test("Claude Desktop gets connector steps, not a config change", () => {
  const t = setup([platform() === "darwin" ? "Library/Application Support/Claude" : ".config/Claude", ".cursor"]);
  const { out } = t.run();
  assert.match(out, /Claude Desktop: add it as a custom connector .* https:\/\/embody-mcp\.lambdatest\.com\/mcp/);
});
