# TestMu Embody

![TestMu Embody: real machines for AI agents. Lease an iPhone, Android, Mac, Linux machine or browser through one MCP server. Wiped after every lease.](docs/images/embody-banner.png)

[![LambdaTest/embody MCP server](https://glama.ai/mcp/servers/LambdaTest/embody/badges/score.svg)](https://glama.ai/mcp/servers/LambdaTest/embody)
[![@testmuai/embody on npm](https://img.shields.io/npm/v/@testmuai/embody?label=%40testmuai%2Fembody)](https://www.npmjs.com/package/@testmuai/embody)
[![@testmuai/embody-sdk on npm](https://img.shields.io/npm/v/@testmuai/embody-sdk?label=%40testmuai%2Fembody-sdk)](https://www.npmjs.com/package/@testmuai/embody-sdk)

**Give your AI agent its own machine or browser: a real iPhone, a real Android phone, an Android emulator, the iOS Simulator on a macOS VM, a Linux desktop, or a cloud Chrome browser. The agent sees the screen, taps, types, clicks, runs commands, installs builds and reads device logs, like a person would, then releases the machine or closes the browser, and it is wiped for the next user.**

![TestMu Embody dashboard, Live view: every session your agents run on one screen, with its machine, status, time and credits, and the live screen of each one.](docs/images/embody-live.gif)

**Every agent, live.** Each session your agents run, on one screen, in the [TestMu Embody dashboard](https://embody.lambdatest.com).

For machines, TestMu Embody provides a hosted [Model Context Protocol](https://modelcontextprotocol.io) server. It works with Claude Code, Cursor, VS Code / GitHub Copilot, Codex, Claude Desktop and any MCP client that speaks Streamable HTTP.

For web-only work, the [browser skill](.agents/skills/embody-browser/SKILL.md) connects Playwright or Puppeteer directly to cloud Chrome over CDP. It works independently of the MCP server. Browser sessions and machine leases share credits and a concurrency limit.

| Get it | |
|---|---|
| npm | [`@testmuai/embody`](https://www.npmjs.com/package/@testmuai/embody): `npx @testmuai/embody` adds the MCP server to your AI clients and installs the skills |
| SDK | [`@testmuai/embody-sdk`](https://www.npmjs.com/package/@testmuai/embody-sdk): lease and drive machines from your own code or CI (TypeScript, [`sdk/`](sdk/README.md)) |
| Skills | `embody` (machines) and `embody-browser` (cloud Chrome): `npx @testmuai/embody --no-mcp`, or `npx skills add LambdaTest/embody` ([more ways](#install-the-skills)) |
| Runners | GitHub Actions jobs on TestMu Embody: [set up and run a sample workflow](#testmu-embody-runners-github-actions) |
| Releases | [Changelog](CHANGELOG.md) and [version tags](https://github.com/LambdaTest/embody/tags) |
| Marketplace | [TestMu Embody on the TestMu AI marketplace](https://www.testmuai.com/marketplace/embody/) |
| MCP Registry | `com.testmuai/embody`, hosted at `https://embody-mcp.lambdatest.com/mcp` |

## Start with one prompt

Give your agent this prompt and replace the example task with your own.

```text
Read https://raw.githubusercontent.com/LambdaTest/embody/main/SKILL.md
Use TestMu Embody to check my web app in Chrome and on a real iPhone.
Choose the right tool for each check, tell me what you verified, and close
the browser and release the phone when done, even if a check fails.
```

The [global skill](SKILL.md) works from one URL. For repeat use, [install both specialized skills](#install-the-skills). Installation alone uses no credits.

Not sure what to ask? See the [use cases](docs/use-cases/README.md): machines and cloud Chrome, each with a prompt to try.

---

## Connect to machines through MCP

One command adds the server to Claude Code, Cursor, VS Code, Codex CLI and Gemini CLI, whichever you have, and installs the skills ([npm](https://www.npmjs.com/package/@testmuai/embody), [details](cli/README.md)):

```bash
npx @testmuai/embody
```

Or add it by hand:

| Client | Add the server |
|---|---|
| Claude Code | `claude mcp add --transport http embody https://embody-mcp.lambdatest.com/mcp`, then `/mcp` → embody → Authenticate |
| Cursor | `.cursor/mcp.json`: `{"mcpServers": {"embody": {"url": "https://embody-mcp.lambdatest.com/mcp"}}}` |
| VS Code / Copilot | `.vscode/mcp.json`: `{"servers": {"embody": {"type": "http", "url": "https://embody-mcp.lambdatest.com/mcp"}}}` |
| Codex CLI | `codex mcp add embody --url https://embody-mcp.lambdatest.com/mcp`, then `codex mcp login embody` |
| Claude Desktop / Claude.ai | Settings → Connectors → Add custom connector, URL `https://embody-mcp.lambdatest.com/mcp` |
| Gemini CLI | `~/.gemini/settings.json`: `{"mcpServers": {"embody": {"httpUrl": "https://embody-mcp.lambdatest.com/mcp"}}}` |
| Any other client | `{"mcpServers": {"embody": {"command": "npx", "args": ["-y", "mcp-remote@latest", "https://embody-mcp.lambdatest.com/mcp"]}}}` |
| A client with no browser sign-in, or no account | `{"mcpServers": {"embody": {"command": "npx", "args": ["-y", "@testmuai/embody", "mcp"]}}}`: signs in with `LT_USERNAME` / `LT_ACCESS_KEY`, or starts the [free trial](docs/free-trial.md) |

Sign-in is OAuth with your TestMu AI account, in the browser. For CI, send `Authorization: Basic base64(username:access_key)` from secrets; see [AGENTS.md](AGENTS.md#connect).

Or paste this into your agent:

```text
Set me up for TestMu Embody.
1. Add the TestMu Embody MCP server, named embody: https://embody-mcp.lambdatest.com/mcp
2. Install the TestMu Embody skill from https://github.com/LambdaTest/embody/tree/main/.claude/skills/embody
3. Sign me in: tell me the step to authenticate in this client, then wait until I say it is done.
4. List what my account can lease, start a session on an Android emulator, take a screenshot, and release it.
```

## Try it free, no account

Ask your agent: *"Lease a free Android emulator on TestMu Embody and take a screenshot."* With no TestMu AI account, it can start a free trial by itself after asking you: 60 minutes and 100 credits on free-tier real iPhones and Android phones, the Android emulator, Linux and macOS with the iOS Simulator, no sign-up and no browser. It gives you a link to keep the work in a real account. How it works, for agents: [docs/free-trial.md](docs/free-trial.md).

Or sign up (the free plan includes TestMu Embody credits): https://www.testmuai.com/register/?redirectTo=https://embody.lambdatest.com

## Machines

| Template | What it is | Good for |
|---|---|---|
| `real-ios` | a real iPhone | hardware, real performance, what the Simulator cannot show |
| `real-android` | a real Android phone | hardware, OEM behaviour, real performance |
| `android-emulator` | Android emulator, with shell and files | Android apps, fast iteration |
| `ios-simulator` | macOS VM with the iOS Simulator already booted | running an iOS app quickly |
| `macos-…` | macOS VM with Xcode; the Simulator runs inside it | building iOS and macOS apps, Mac tools |
| `ubuntu` | Linux desktop VM | scripts, CLI tools, browsers on Linux |

Run [Playwright](https://playwright.dev) and [Vitest](https://vitest.dev) jobs on any TestMu Embody machine: your agent starts the machine, runs the suite, reads the results and releases the machine.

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

## Tools

Every tool the server offers. Your client shows each one's full description and arguments.

<!-- generated:tools:start (from agent-infra-mcp; edit there, not here) -->
| Tool | What it does |
|---|---|
| `lease_create` | Lease a machine. Lease a macOS VM, an iOS Simulator (template ios-simulator: a macOS VM with the Simulator booted when ready), Linux VM, Android emulator, real Android phone or real iPhone. |
| `lease_get` | Read or list leases. With lease_id: its state, time left, capabilities, release_reason. |
| `lease_extend` | Extend a lease. Push expires_at out by seconds and restart the idle clock. |
| `lease_release` | Release a lease. End the lease now. |
| `lease_metrics` | Read machine metrics. The lease's machine per minute from ready on: max CPU %, max memory, MB in and out and peak Mbit/s. |
| `dashboard` | Open the lease on the TestMu Embody dashboard. The lease's page on the TestMu Embody dashboard (dashboard_url), where the person watches it live: screen, activity, recording. |
| `look` | Look at the screen. Screenshot (JPEG, long edge ≤1024 phones / ≤1280 desktops) plus, where the machine has one (phones, the emulator, macOS desktops), a compact numbered UI tree of interactive and labelled nodes. |
| `record` | Record the screen. On-demand screen recording on the machine: action start, then stop. |
| `act` | Act on the screen. Run 1-20 steps in order; stops at the first failure unless stop_on_error is false. |
| `wait_for` | Wait for the screen. Wait until text appears and/or gone disappears (needs a UI tree), or until the screen (or, with target simulator, the iOS Simulator) is unchanged for stable_ms. |
| `simulator` | iOS Simulator. The iOS Simulator inside a macOS lease: list, boot (returns booting past 45 s; poll list), open_url, install (a zipped .app on the VM), launch. |
| `app_upload` | Upload and install an app. Put a build on the lease and install it: url (https). |
| `app_control` | Control an app. install (source: https URL, lt:// on a real phone or the android-emulator, or a zipped .app path on a macOS VM), launch, stop, reset, uninstall. |
| `device_control` | Device buttons and system. home, back, volume_up, volume_down (phones); open_url (the iOS Simulator on macOS only: on a real phone act launch the browser and type the URL). |
| `logs` | Read logs. source actions (default): what agents did on this lease, one entry per call on the machine whichever client made it (exec commands and typed text are never shown), live while the lease runs and kept after it ends. |
| `device_logs` | Read device logs. The device's logs (logcat / iOS syslog), ~64 KB at a time. |
| `exec` | Run a shell command. Run a command on the machine as the lease user (macOS, Linux, Android emulator). |
| `file_transfer` | Move files. push (content, content_base64) to remote_path, pull remote_path (inline up to 256 KB; on macOS a larger file in parts with offset and length), list a directory. |
| `browser_endpoint` | Get a cloud browser endpoint. The CDP WebSocket endpoint of a cloud Chrome, with no lease: for web work, connect your Playwright or Puppeteer code to it with the returned headers. |
| `runner_jobs` | Find GitHub Actions jobs. The account's GitHub Actions jobs on TestMu Embody runners. |
| `runner_job_logs` | Read a GitHub Actions job's log. The end of a job's log: a running job's output up to now, or the finished log. |
| `guide` | Read a guide. How-to for this server, from the server itself: getting-started, choosing-a-machine, look-and-act, apps, desktop, simulator, real-phones, errors, limits, security, credits, plans, runners. |
| `report_issue` | Report an issue. Build a link that opens a pre-filled bug report or feature request in the public LambdaTest/embody GitHub repo. |
| `credits_balance` | Check credits. How many TestMu AI credits the signed-in account has left, how many it used today, and whether this account can buy more. |
| `buy_credits` | Buy credits. Buy TestMu AI credits for the signed-in account with the wallet the user gave you. |
| `plan_status` | Check the agent plan. The signed-in account's TestMu Embody and Kane plans (bought with a recurring payment token; one of each at a time): status, next charge, and whether a renewal needs a new approval from the person. |
| `subscribe_plan` | Subscribe to an agent plan. Subscribe the signed-in account to a TestMu Embody plan (such as Starter, Builder or Team: monthly credits and a set number of parallel sessions) or a Kane plan (Starter, Pro or Max), paid with a recurring payment token the person approves in their wallet. |
| `cancel_plan` | Cancel the agent plan. Ends the signed-in account's plan at the end of its paid period: no more charges; the plan and its credits stay until then. |
| `set_billing_details` | Add billing details. Adds the signed-in account's billing details (name, email, address) when it has none, as a purchase answering BILLING_DETAILS_REQUIRED asks. |
<!-- generated:tools:end -->

Prompts, for clients that show them:

<!-- generated:prompts:start (from agent-infra-mcp; edit there, not here) -->
| Prompt | What it does |
|---|---|
| `test-app` | Test an app. Lease the right machine, install and launch the app, walk the flows, capture screenshots, report pass/fail, release |
| `reproduce-bug` | Reproduce a bug. Follow the steps exactly, capture screenshots, the action log and available logs at the failure, write a bug report, release |
| `explore-device` | Explore a device. Lease a machine, look at the screen, describe it and what can be done there, release |
| `run-on-desktop` | Run on a desktop VM. Lease a macOS or Linux VM, run a command or task with exec and file_transfer, report the output, release |
| `move-to-runners` | Move a workflow to TestMu Embody runners. Propose a runs-on change to a GitHub Actions workflow, apply it only after the person agrees, then check the first job |
<!-- generated:prompts:end -->

## TestMu Embody Runners (GitHub Actions)

TestMu Embody Runners runs your GitHub Actions jobs on TestMu Embody machines. GitHub still handles triggers, pull requests and checks.

### Set up runners

You need a GitHub organization and a TestMu AI account. The Free plan works.

1. Open **Runners** in the [TestMu Embody dashboard](https://embody.lambdatest.com) and connect GitHub.
2. Install the [TestMu AI Cloud GitHub App](https://github.com/apps/testmu-ai-cloud) on your organization and choose the repositories it can use. An organization owner has to approve it.
3. Save [this example](examples/github-actions/embody-check.yml) as `.github/workflows/embody-check.yml` in one of those repositories, and push it:

```yaml
name: Embody check

on:
  push:
  workflow_dispatch:

permissions: {}

jobs:
  hello:
    runs-on: embody-2vcpu-ubuntu-2404
    timeout-minutes: 5
    steps:
      - name: Show the machine
        run: |
          echo "Hello from TestMu Embody" | tee -a "$GITHUB_STEP_SUMMARY"
          echo "Runner: $RUNNER_NAME ($(uname -m), $(nproc) vCPUs)" | tee -a "$GITHUB_STEP_SUMMARY"
```

The run gets a green **hello** check on GitHub, and its summary shows the runner name and size. The Free plan includes this machine.

To move a job you already have, change its `runs-on` to a TestMu Embody label. The dashboard can open a pull request with that change. To undo it, put the old `runs-on` back.

### Runner limits

- **Free plan:** `embody-2vcpu-ubuntu-2404` or `embody-2vcpu-ubuntu-2604` only, one job at a time, 30 minutes a job and 600 minutes in total.
- **Paid plans:** larger Linux machines, Arm and macOS. The API lists [every label](https://embody-api.lambdatest.com/v1/github/labels).
- **macOS:** no Homebrew or `sudo` yet.
- **Not offered:** Windows, and runners for personal GitHub accounts.
- Jobs use TestMu AI credits. When credits run out, running jobs stop and new ones wait.

See the [Runners documentation](https://www.testmuai.com/support/docs/embody-runners/) and [plans and prices](https://www.testmuai.com/embody/github-actions-runners/#pricing).

### Runners from the command line

`npx @testmuai/embody runners` is the command line for them (Node.js 22.18 or later). It only reads.

```bash
npx @testmuai/embody runners setup     # signed in? set up? the runs-on line to use
```

| Command | What it shows |
|---|---|
| `embody runners auth login --username NAME --access-key-stdin < FILE` | Checks your username and access key and saves them (`~/.config/embody/config.json`, mode 0600). `auth status`, `auth logout` |
| `embody runners setup` | Whether TestMu Embody Runners is set up for your organization, and what to do next |
| `embody runners usage` | Credits left and used today, leases against the plan's limit |
| `embody runners list`, `embody runners get ID` | Runner sessions, newest first, and one session |
| `embody runners jobs list` | GitHub jobs, newest first: `--repo`, `--status`, `--conclusion`, `--run`, `--lease`, `--limit`, `--before` |
| `embody runners jobs view JOB_ID` | A job with its run, runner and steps |
| `embody runners jobs logs JOB_ID [--follow]` | A finished job's log, or a running job's output as it comes |
| `embody runners jobs metrics JOB_ID` | How much CPU, memory, disk and network the job used |

Every command takes `--json` and `--api-url`. In CI, skip `auth login` and set `LT_USERNAME` and `LT_ACCESS_KEY` (or `EMBODY_TOKEN`); the environment wins over the saved sign-in. The access key is read from standard input only, never from an argument. Exit codes: 0 done, 1 failed, 2 usage, 3 not signed in. `embody runners --help` lists everything.

From TypeScript, use the [SDK](sdk/README.md). [This example](examples/sdk-runners/runner-report.ts) reports a repository's latest job: steps, log, peak CPU and memory, and credits. The demo uses made-up jobs, so it needs no account (Node.js 22.18 or later):

```bash
cd examples/sdk-runners && npm install
npm run demo                       # made-up jobs
node runner-report.ts OWNER/REPO   # yours, with LT_USERNAME and LT_ACCESS_KEY set
```

## Documentation

| | |
|---|---|
| [AGENTS.md](AGENTS.md) | Full instructions for agents: every client's setup, CI, tools, limits, errors |
| [Agent skill](.claude/skills/embody/SKILL.md) | The TestMu Embody skill for Claude Code (mirrored in [`.agents/skills`](.agents/skills/embody/SKILL.md) for other agents) |
| [Browser skill](.claude/skills/embody-browser/SKILL.md) | A cloud Chrome over the Chrome DevTools Protocol for web-only work, used alongside the TestMu Embody skill (mirrored in [`.agents/skills`](.agents/skills/embody-browser/SKILL.md)) |
| [docs/guide](docs/guide/README.md) | The server's guide topics: getting started, choosing a machine, look and act, apps, desktop, simulator, real phones, errors, limits, security, credits, plans |
| [Use cases](docs/use-cases/README.md) | What agents do with machines and with cloud Chrome, with a prompt to try for each |

### Install the skills

[`npx @testmuai/embody --no-mcp`](https://www.npmjs.com/package/@testmuai/embody) installs or updates both skills for Claude Code (`~/.claude/skills`) and for Codex CLI and Gemini CLI (`~/.agents/skills`); `npx @testmuai/embody uninstall --no-mcp` removes them. `npx skills add LambdaTest/embody` also works.

Or, without Node, run this from your project to install both skills for agents that read `.agents/skills`. For Claude Code, change the destination to `.claude/skills` or `~/.claude/skills`. The command replaces matching files.

```bash
mkdir -p .agents/skills && curl -fsSL https://codeload.github.com/LambdaTest/embody/tar.gz/main | tar -xz -C .agents/skills --strip-components=3 embody-main/.agents/skills/embody embody-main/.agents/skills/embody-browser
```

To install only one skill, omit the other archive path at the end. Keep the archive paths unchanged when changing the destination. Follow the [machine setup](#connect-to-machines-through-mcp) or [browser setup](.agents/skills/embody-browser/SKILL.md) for the task. The installer copies instructions and helpers only.

## Report a bug or ask for a feature

[Open an issue](https://github.com/LambdaTest/embody/issues/new/choose), or ask your agent to call `report_issue`, which pre-fills one for you to review and submit. Include the lease ID, the template and OS version, your MCP client and the error code with its `Next:` line. **Never paste access keys, tokens or screenshots with private data.** Security issues: see [SECURITY.md](SECURITY.md).

## License

Documentation and skill files: [Apache-2.0](LICENSE). The TestMu Embody service is provided under the TestMu AI terms of service.
