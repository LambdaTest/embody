---
name: embody-test-app
description: >
  Test a mobile or desktop app build on an Embody machine and report pass or
  fail per check, with screenshots as evidence. Picks the machine from the
  build (.apk → Android emulator, simulator .app/.zip → iOS Simulator on a Mac,
  .ipa or lt:// → a real phone), installs and launches it, walks the flows the
  user named, and releases the machine. Use when the user asks to test,
  verify, smoke-test or check an app, a build, an APK or IPA, a feature or a
  flow on Android, iOS, an emulator, the Simulator or a real phone with Embody.
license: Apache-2.0
metadata:
  author: TestMu AI
  version: "1.0"
  updated: "2026-12-15"
  requires: embody
---

# Test an app on Embody

This skill is a procedure on top of the `embody` skill. If the `embody` tools are not connected yet, follow that skill's Step 1 first. The server's `test-app` prompt gives the same plan for a given build: use it when the client offers prompts.

## Inputs to get from the user

- **The build:** an https URL or an `lt://` app ID. The hosted server cannot read files on the user's computer, so a local path does not work: ask for a URL.
- **What to verify:** the checks, in order, as the user would describe them ("sign in with the demo account and reach the home feed"). If they are vague, propose 3 to 6 concrete checks and confirm them.
- **Test account details**, if a check needs a sign-in. Type them with `sensitive: true`. Never ask for or use the user's own personal account unless they say so.

## 1. Pick the machine

| Build | Machine | Install |
|---|---|---|
| `.apk` (https) | `android-emulator` | `app_upload {lease_id, url}` → `app_id` |
| `lt://…`, Android | `android-emulator` or `real-android` | `app_control {lease_id, action: "install", source: "lt://…"}`, or `app` at `lease_create` on a real phone |
| Zipped simulator `.app` (https) | `ios-simulator` | `exec` `curl -fLo ~/agent-apps/app.zip '<url>'`, then `simulator {lease_id, action: "install", path: "~/agent-apps/app.zip"}` |
| `.ipa` or `lt://…`, iOS | `real-ios` | `app` at `lease_create`, or `app_control {action: "install", source}` (re-signed for the phone: push, App Groups and associated domains do not work) |

Use the emulator or the Simulator unless a check needs real hardware: a device model, camera, sensors, cellular, real performance. Real phones come from a shared pool and may queue. `lease_get {}` lists the templates and versions the account may lease; pick only from it.

## 2. Lease, install, launch

1. `lease_create {template, os_version?, device?, name: "test <app> <check>", ttl_seconds, idempotency_key}`. Set `ttl_seconds` for the whole test plus margin. Poll `lease_get {lease_id, wait_seconds: 30}` until `ready`.
2. Install as the table says. If the install fails, report the error with its code and stop: do not retry in a loop or lease more machines.
3. Launch: `app_control {lease_id, action: "launch", app_id}` (the iOS Simulator: `simulator {action: "launch", bundle_id}`), or find the icon with `look` and tap it.
4. `look` to confirm the app is on screen. On a real phone, if `look` is wider than tall, rotate to portrait first: `device_control {action: "rotate", orientation: "portrait"}`.
5. For a check that may need replaying, start a recording: `record {lease_id, action: "start"}`.

## 3. Run each check

For every check, in order:

1. `look` → `act {lease_id, screenshot_id, steps}` with a short batch of steps. Target refs or selectors where `capabilities.tree` is true; otherwise x,y in the screenshot's pixels.
2. Confirm with `wait_for {text | gone | stable_ms}` or a new `look`. Never mark a check passed on the strength of `act` answering done.
3. Keep the `look` at the checkpoint, and at any failure, as evidence.
4. On a failure, read the device's side before moving on: `logs {lease_id, source: "crash"}` or `device_logs {lease_id}` on phones and the emulator.
5. A failed check does not stop the run unless the next checks depend on it; say which were skipped and why.

Read `warnings` on every answer: if the lease is about to end or credits are low, tell the user and extend or wrap up.

## 4. Report and release

1. `record {lease_id, action: "stop"}` if you started one; keep its `url`.
2. `logs {lease_id, source: "actions"}` for the action log.
3. `lease_release {lease_id}`, also when a check failed or the user stopped you.
4. Report:

```
App: <build>   Machine: <template> <device> <os_version>   Lease: <lease_id>
| # | Check | Result | Expected | Seen |
|---|---|---|---|---|
| 1 | … | PASS / FAIL / SKIPPED | … | … |
Evidence: the screenshot for each checkpoint and failure; recording <url>; crash or log excerpt for each failure.
```

A failure in the app is the app's bug: report it to the user. Only a failure of Embody itself (a tool error `Next` does not fix, or something Embody cannot do) is for `report_issue`, with the user's agreement.
