---
name: embody-repro-bug
description: >
  Reproduce a reported bug on an Embody machine and write a bug report with
  evidence: screenshots at the failure, the device's logs (logcat, iOS
  syslog, crash lines), a screen recording and the action log. Follows the
  reported steps exactly on the platform, device and OS version the report
  names. Use when the user asks to reproduce, confirm, triage or investigate
  a bug, crash, ANR, freeze or "it doesn't work on <device>" report, or wants
  logs for a failure, on an Android or iOS app, the emulator, the Simulator or
  a real phone with Embody.
license: Apache-2.0
metadata:
  author: TestMu AI
  version: "1.0"
  updated: "2026-12-15"
  requires: embody
---

# Reproduce a bug on Embody

This skill is a procedure on top of the `embody` skill. If the `embody` tools are not connected yet, follow that skill's Step 1 first. The server's `reproduce-bug` prompt gives the same plan: use it when the client offers prompts.

## Inputs

From the report or the user:
- **Steps**, in order. **Expected** and **actual** behaviour.
- **Where it happens:** platform, device model, OS version. Match them: a bug seen on a real phone may not show on the emulator.
- **The build** (an https URL or `lt://` ID), if the bug is in an app.
- Test account details, typed with `sensitive: true`.

Missing a step or the environment? Ask once, then go with the most likely reading and say which you assumed.

## 1. Set up to capture everything

1. Pick the machine the report names. Otherwise: `android-emulator` for Android, `ios-simulator` for an iOS simulator build, a real phone when the report is about a device or hardware. `lease_get {}` lists what the account may lease.
2. `lease_create {template, os_version, device, device_logs: true, name: "repro <short title>", ttl_seconds, idempotency_key}` (and `app` for an `lt://` build on a real phone). `device_logs: true` captures the logs from the first second; without it, lines before your first `device_logs` call are missing.
3. Install and launch the build (see the `embody-test-app` skill's table, or `guide {topic: "apps"}`).
4. `record {lease_id, action: "start"}`.
5. On a real phone, if `look` is wider than tall, rotate to portrait before tapping: `device_control {action: "rotate", orientation: "portrait"}`.

## 2. Follow the steps exactly

- One `act` per reported step. `look` before and after each one, and keep those screenshots.
- Do not work around the bug, and do not "fix" the steps. If a step is impossible as written, note exactly where and why.
- At the failure: `look {lease_id, tree: "full"}` (with the tree where the machine has one), then the logs:
  - phones and the emulator: `logs {lease_id, source: "crash"}` for FATAL EXCEPTION, ANR, tombstones, iOS Exception Type; `logs {lease_id, source: "app", app_id}` for the app's own lines; `device_logs {lease_id}` for the full stream (pass `next_offset` to page).
  - the iOS Simulator: `exec {lease_id, command: "xcrun simctl spawn booted log show --last 5m --style compact"}`.
- If it does not reproduce: relaunch the app (or reinstall), try once more from the start, then report it as not reproduced, with the same evidence.

Read `warnings` on every answer and keep the lease alive with `lease_extend` while you are still collecting.

## 3. Report and release

1. `record {lease_id, action: "stop"}` → the video `url`.
2. `logs {lease_id, source: "actions"}` → the action log.
3. `lease_release {lease_id}`. After release, `device_logs {lease_id}` still reads the log kept at release.
4. Write the report:

```
Title: <what fails, where>
Environment: <template> <device> <os_version>, build <version or URL>, lease <lease_id>
Reproduced: yes (N of M tries) | no
Steps: 1. … 2. …
Expected: …
Actual: … (what you saw)
Evidence: screenshots before/at the failure; recording <url>; log excerpt (the crash lines, timestamped)
Notes: assumptions, differences from the report
```

Quote only the relevant log lines, and never credentials, tokens or personal data you saw on screen or in the logs.

The bug belongs to the app's team. Use `report_issue` only for a problem with Embody itself, with the user's agreement.
