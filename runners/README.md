# embody-runners

Embody Runners runs your GitHub Actions jobs on TestMu Embody machines. Install the Embody GitHub App on your GitHub organization, then give a job an Embody label:

```yaml
jobs:
  test:
    runs-on: embody-2vcpu-ubuntu-2404
```

`embody-runners` (this package, `@testmuai/embody-runners`, Node.js 22.18 or later) is the command line for them. It only reads.

```bash
npx @testmuai/embody-runners setup            # signed in? set up? the runs-on line to use
```

| Command | What it shows |
|---|---|
| `embody-runners auth login --username NAME --access-key-stdin < FILE` | Checks your username and access key and saves them (`~/.config/embody/config.json`, mode 0600). `auth status`, `auth logout` |
| `embody-runners setup` | Whether Embody Runners is set up for your organization, and what to do next |
| `embody-runners usage` | Credits left and used today, leases against the plan's limit |
| `embody-runners list`, `embody-runners get ID` | Runner sessions, newest first, and one session |
| `embody-runners jobs list` | GitHub jobs, newest first: `--repo`, `--status`, `--conclusion`, `--run`, `--lease`, `--limit`, `--before` |
| `embody-runners jobs view JOB_ID` | A job with its run, runner and steps |
| `embody-runners jobs logs JOB_ID [--follow]` | A finished job's log, or a running job's output as it comes |
| `embody-runners jobs metrics JOB_ID` | How much CPU, memory, disk and network the job used |

Every command takes `--json` and `--api-url`. In CI, skip `auth login` and set `LT_USERNAME` and `LT_ACCESS_KEY` (or `EMBODY_TOKEN`); the environment wins over the saved sign-in. The access key is read from standard input only, never from an argument. Exit codes: 0 done, 1 failed, 2 usage, 3 not signed in. `embody-runners --help` lists everything.

