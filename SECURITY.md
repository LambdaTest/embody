# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately through [GitHub's private vulnerability reporting](https://github.com/LambdaTest/embody/security/advisories/new) for this repository. Include what you found, how to reproduce it, and the impact you expect. We will acknowledge the report and keep you informed while we fix it.

In scope: the hosted TestMu AI - Embody MCP server, sign-in, leases and the isolation between them, and anything in this repository.

## How TestMu AI - Embody handles your data

- **Credentials.** Sign-in is OAuth in the browser. Your access key and per-lease tokens are never returned by a tool. Values marked `sensitive: true` (typed text, `exec`) are kept out of logs as `[redacted]`.
- **Machines.** Every lease gets its own machine. When it ends, a VM is replaced and a phone is wiped before the next user. On a real phone, sign out of accounts you signed into before you release it.
- **What is kept after a lease.** Screen recordings, device logs, the action log and machine metrics are kept with the session in your TestMu AI account for a limited period, then deleted.
- **Acceptable use.** No shells, adb or root tools on real phones; no USB debugging, profile installs or attempts to disable device management; no scanning or reaching internal hosts or other devices; no email, IRC, mining, torrents or traffic floods. These are blocked (`BLOCKED_BY_POLICY`) and may end the lease. See [docs/guide/security.md](docs/guide/security.md).
