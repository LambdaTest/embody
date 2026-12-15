# Embody by TestMu AI

**Give your AI agent its own machine: a real iPhone, a real Android phone, an Android emulator, the iOS Simulator on a macOS VM, or a Linux desktop. The agent sees the screen, taps, types, runs commands, installs builds and reads device logs, like a person would, then releases the machine and it is wiped for the next user.**

Embody is a hosted [Model Context Protocol](https://modelcontextprotocol.io) server. It works with Claude Code, Cursor, VS Code / GitHub Copilot, Codex, Claude Desktop and any MCP client that speaks Streamable HTTP.

This repository holds the documentation, the agent skill and the issue tracker for Embody. The server itself is hosted by TestMu AI; there is nothing to build or run from here.

---

## Connect in one step

| Client | Add the server |
|---|---|
| Claude Code | `claude mcp add --transport http embody https://embody-mcp.lambdatest.com/mcp`, then `/mcp` → embody → Authenticate |
| Cursor | `.cursor/mcp.json`: `{"mcpServers": {"embody": {"url": "https://embody-mcp.lambdatest.com/mcp"}}}` |
| VS Code / Copilot | `.vscode/mcp.json`: `{"servers": {"embody": {"type": "http", "url": "https://embody-mcp.lambdatest.com/mcp"}}}` |
| Codex CLI | `codex mcp add embody --url https://embody-mcp.lambdatest.com/mcp`, then `codex mcp login embody` |
| Claude Desktop / Claude.ai | Settings → Connectors → Add custom connector, URL `https://embody-mcp.lambdatest.com/mcp` |
| Any other client | `{"mcpServers": {"embody": {"command": "npx", "args": ["-y", "mcp-remote@latest", "https://embody-mcp.lambdatest.com/mcp"]}}}` |

Sign-in is OAuth with your TestMu AI account, in the browser. For CI, send `Authorization: Basic base64(username:access_key)` from secrets; see [AGENTS.md](AGENTS.md#1-connect).

Or paste this into your agent:

```text
Set me up for Embody by TestMu AI.
1. Add the Embody MCP server, named embody: https://embody-mcp.lambdatest.com/mcp
2. Install the Embody skill from https://github.com/LambdaTest/embody/tree/main/.claude/skills/embody
3. Sign me in: tell me the step to authenticate in this client, then wait until I say it is done.
4. List what my account can lease, start a session on an Android emulator, take a screenshot, and release it.
```

## Try it free, no account

Ask your agent: *"Lease a free Android emulator on Embody and take a screenshot."* With no TestMu AI account, it can start a free trial by itself after asking you: 60 minutes and 100 credits on the Android emulator, Linux and macOS with the iOS Simulator, no sign-up and no browser. It gives you a link to keep the work in a real account. How it works, for agents: [docs/free-trial.md](docs/free-trial.md).

Or sign up (the free plan includes Embody credits): https://www.testmuai.com/register/?redirectTo=https://embody.lambdatest.com

## Machines

| Template | What it is | Good for |
|---|---|---|
| `real-ios` | a real iPhone | hardware, real performance, what the Simulator cannot show |
| `real-android` | a real Android phone | hardware, OEM behaviour, real performance |
| `android-emulator` | Android emulator, with shell and files | Android apps, fast iteration |
| `ios-simulator` | macOS VM with the iOS Simulator already booted | running an iOS app quickly |
| `macos-…` | macOS VM with Xcode; the Simulator runs inside it | building iOS and macOS apps, Mac tools |
| `ubuntu` | Linux desktop VM | scripts, CLI tools, browsers on Linux |

Real phones come from a shared pool and can queue until one is free. `lease_get` lists what your account may lease. More in [Choosing a machine](docs/guide/choosing-a-machine.md).

## The loop

```text
lease_create {template, name}     → a machine of your own (waits up to 45 s; poll lease_get if it is still provisioning)
look {lease_id}                   → screenshot + numbered UI tree (@e1, @e2…)
act {lease_id, screenshot_id, steps: [{action: "tap", ref: "@e3"}, …]}
wait_for {lease_id, text}         → verify; never assume an action worked
lease_release {lease_id}          → the machine is wiped
```

Plus `exec` and `file_transfer` on desktops and the emulator, `simulator` on macOS, `app_upload` / `app_control` for builds, `device_logs` for logcat and the iOS syslog, `record` for screen recordings, `lease_metrics`, `report_issue` for a pre-filled bug report or feature request here, and `guide {topic}` for how-to from the server itself. Leases use TestMu AI credits per minute; see [Credits](docs/guide/credits.md).

## Documentation

| | |
|---|---|
| [AGENTS.md](AGENTS.md) | Full instructions for agents: every client's setup, CI, tools, limits, errors |
| [Agent skill](.claude/skills/embody/SKILL.md) | The Embody skill for Claude Code (mirrored in [`.agents/skills`](.agents/skills/embody/SKILL.md) for other agents) |
| [docs/guide](docs/guide/README.md) | The server's guide topics: getting started, choosing a machine, look and act, apps, desktop, simulator, real phones, errors, limits, security, credits, plans |

### Install the skill

Claude Code (this project, or `~/.claude/skills/` for every project):

```bash
mkdir -p .claude/skills && cd .claude/skills
curl -fsSL https://codeload.github.com/LambdaTest/embody/tar.gz/main | tar -xz --strip-components=3 embody-main/.claude/skills/embody
```

Other agents (Codex, Cursor, Gemini, Copilot): use [`.agents/skills/embody`](.agents/skills/embody) the same way, or point the agent at [AGENTS.md](AGENTS.md).

## Report a bug or ask for a feature

[Open an issue](https://github.com/LambdaTest/embody/issues/new/choose), or ask your agent to call `report_issue`, which pre-fills one for you to review and submit. Include the lease ID, the template and OS version, your MCP client and the error code with its `Next:` line. **Never paste access keys, tokens or screenshots with private data.** Security issues: see [SECURITY.md](SECURITY.md).

## License

Documentation and skill files: [Apache-2.0](LICENSE). The Embody service is provided under the TestMu AI terms of service.
