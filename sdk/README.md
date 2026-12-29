# TestMu Embody SDK (TypeScript)

`@testmuai/embody-sdk` lets your code lease a machine on [TestMu Embody](https://www.testmuai.com/embody/) and drive
it: a real iPhone or Android phone, an Android emulator, the iOS Simulator on a macOS VM, a macOS desktop or a Linux
desktop. Take screenshots, tap and type, read the UI tree, run commands, move files, install apps, record the screen
and read device logs, then release the machine; it is wiped for the next user.

It is the same client the Embody MCP server and CLI run on. It also ships a fake Embody backend
(`@testmuai/embody-sdk/fake`) so your own tests run offline.

## Install

```
npm install @testmuai/embody-sdk
```

Node 22.18 or later. No runtime dependencies (it uses `fetch`).

## Sign in

The client reads `EMBODY_TOKEN`, or `LT_USERNAME` and `LT_ACCESS_KEY` (your TestMu AI username and access key, from
your account settings), and talks to `https://embody-api.lambdatest.com` unless `EMBODY_API_URL` says otherwise.
Leases spend TestMu AI credits per minute; plans and prices are at https://www.testmuai.com/pricing/?product=embody.


```ts
import { Client } from '@testmuai/embody-sdk';

// Talks to the Embody API in production (https://embody-api.lambdatest.com) unless baseUrl or EMBODY_API_URL says
// otherwise. Credentials: username and accessKey, or LT_USERNAME / LT_ACCESS_KEY, or a token (EMBODY_TOKEN).
const client = new Client(); // or new Client({ username: 'alice', accessKey: process.env.LT_ACCESS_KEY })

const lease = await client.leases.create({ template: 'android-emulator' }); // waits until ready
try {
  const shot = await lease.look({ maxEdge: 1024 });   // screenshot + UI tree where the machine has one
  await lease.input.tap(100, 200);
  await lease.input.type('hello');
  const result = await lease.process.exec('getprop ro.build.version.release');
  console.log(shot.width, shot.height, result);
} finally {
  await lease.release();
}
```

An iOS Simulator comes ready to drive: `client.leases.create({ template: 'ios-simulator', osVersion: '26.2', device:
'iPhone 17 Pro' })` (both optional) leases the macOS template whose image has that iOS version, and the lease is ready
once the Simulator is booted; `lease.view.simulator` has its `udid`. Drive it with `lease.look({ target: 'simulator' })`
and the `simulator` calls.

`client.releaseOnExit()` releases tracked leases when the process exits; the lease TTL on the server is the real
orphan guard. Toolbox calls carry only the lease's own token (`ltl_…`), never your username and access key; a lease
from `client.leases.list()` fetches its token on first use. Errors are `AgentInfraError` with a `code`, a `nextStep` and `details` (lease ID, idempotency key, …).

macOS desktops have an accessibility tree: `lease.look()` carries it and `lease.ui.snapshot()`/`act()`/`wait()` target
elements by ref or text, as on the emulator. When the machine cannot read the tree, `look()` still returns the
screenshot, with `treeError` saying why. There `lease.windows()` lists the windows, `lease.input.swipe()` is a drag,
`lease.look({ region: { x, y, width, height } })` zooms into part of the screen (screen points, full resolution; screen
x = `origin.x` + pixel x × `scale`), and `lease.fs` adds `stat`, `remove` (`recursive`), `move`, `mkdir` and
`read(path, { offset, length })` for large files. Linux desktops have none of these.

`client.leases.metrics(id, { from })` answers the lease's machine metrics per minute (max CPU, max memory, bytes in and
out, peak rates), a day a page; pass `next` as `from`. A lease's `network` is its plan: `quota_bytes` is the internet
bytes that one lease may receive and send together, and its internet traffic stops when it reaches them.

A real device or emulator lease created with `deviceLogs: true` captures logcat or the iOS syslog.
`client.leases.deviceLogs(id, { offset })` (or `lease.deviceLogs`) reads it live as `{ text, data, nextOffset, size }` (`data` the raw bytes); pass
`nextOffset` as `offset` to read on (a call answers at most 8 MB; read on while `nextOffset < size`). After release, `client.leases.endedDeviceLogs(id)` answers the whole kept log.

`lease.activity({ offset })` (or `client.leases.activity(id, { offset })`) reads what agents did on the lease, one entry
per toolbox call whichever client made it (`{ time, method, path, status, duration_ms, detail }`, secrets redacted and
typed text as its length), as `{ entries, nextOffset, size }`: live while the lease is ready, the copy kept at release
once it ended. Pass `nextOffset` as `offset` to read only what was added since.

Screen recording on desktops (macOS, Linux), the iOS Simulator, the Android emulator and real phones (screen only):
`lease.startRecording({ view })` (`'screen'`, or `'simulator'` for a macOS lease's booted iOS Simulator alone) records
on the machine until `lease.stopRecording()`, the lease's end or an hour. Stop answers once the service has kept the
MP4 (in S3), as `{ name, started_at, seconds, size_bytes, saved_at, url }`; the lease's `recordings` list every kept
one, and its `url` downloads it with the same credentials (also after release).

A real phone rotates with `lease.screen.rotate('landscape')` (the emulator too). `lease.screen.setPosture({ fold?,
orientation? })` folds a foldable (`'folded' | 'book' | 'unfolded'`) and/or rotates in one call, the fold first, and answers
`{ fold?, orientation?, screen? }`. `lease.capabilities.fold` says whether the phone folds: a fold anywhere else is
`UNSUPPORTED_ON_MACHINE` before any request, and nothing rotates.

`client.usage()` answers the org's credits (`available`, and `used_today`, UTC, null when unknown) and its leases
`running` and `queued` against its plan's `limit`; GitHub runner sessions are not counted there.

`client.leases.list({ before, limit, scope, status, agent, q, browser })` takes the service's filters: `status` is
`queued`, `running`, `completed`, `idle_timeout`, `stopped` or `error` (one or a list), `q` a part of a lease's name or
ID, `scope: 'org'` the whole org's leases (403 `ORG_SCOPE_DISABLED` where the service has it off), and `browser: true`
includes browser and GitHub runner sessions. The page has `nextBefore` and `total`. There is no template filter:
`client.github.runners.list({ before, limit, status, q, scope })` lists GitHub runner sessions (templates
`github-runner` and `github-runner-mac`) by asking for `q: 'lse-github-runner', browser: true` and dropping the rest, so a
page may hold fewer than `limit` and still have a `nextBefore`; `client.github.runners.get(id)` is `NOT_FOUND` for
any other lease.

GitHub Actions jobs that ran on TestMu Embody runners, where the service runs them:
- `client.github.jobs.list({ status, conclusion, repository, machine, q, runId, leaseId, before, limit })` answers a
  page newest first, without steps, as `{ jobs, nextBefore }`; pass `nextBefore` as `before`. `status` takes a status
  (`queued`, `in_progress`, `completed`) or a conclusion, `machine` is `linux` or `mac`, `leaseId` finds a runner
  session's job. An API whose GitHub App is not configured answers every GitHub call with 404 and code
  `RUNNERS_NOT_AVAILABLE`, whose `nextStep` names the API URL to use (an older service: `NOT_FOUND` from a plain-text
  404, with a `nextStep` that says it serves no GitHub jobs). An empty page of an org that has not set TestMu Embody Runners
  up also has `code: 'RUNNERS_NOT_SET_UP'` and a `nextStep` that says how.
- `client.github.jobs.get(id)` answers one job (GitHub's job ID) with its `run`, its `runner` (`name`, `lease_id`),
  its `steps` and `failed_step`. Its runner session's metrics are `client.leases.metrics(job.runner.lease_id)`, whose
  pages carry the 5-second `samples` too.
- `client.github.jobs.logs(id, { after, follow, quietMs, signal })` is an async iterable of lines
  (`{ seq, time, step?, step_name?, text }`). A running job's output streams from line `after`; without `follow` the
  read stops once nothing came for `quietMs` (2 s): caught up. With `follow` it reads until the job ends, waits for a
  job that has not started (409), reconnects a stream that closed from the last `seq`, and retries a network error, a
  timeout, 502, 503, 504 or 429 (after its `Retry-After`) five times in a row (`maxRetries`). A finished job's whole log comes from the service as plain text, or from the job's signed
  `log_url` (fetched without your credentials), numbered from 1 with GitHub's timestamp in `time`. After the iteration,
  `logs.stop` says why it ended: `ended`, `kept`, `quiet`, `closed`, `cut_short` (the job ended while reading from
  `after`, so the last lines may be missing: its log is kept, or without `follow` not kept yet (409); read it again
  without `after` for the whole log) or `not_kept` (the job ended while reading from `after` and its log was not kept:
  404). After `cut_short` and `not_kept`, `logs.nextStep` says where the rest is: for `not_kept`, the job's page on
  GitHub (its `url`). Read from line 0, a finished job whose log was not kept is `NOT_FOUND` (404); one whose log may
  still be kept, like a job with no output yet, is `CONFLICT` (409) without `follow`, which waits for it. An older
  service's 410 for a finished job is `GONE` from line 0 and `cut_short` after it. `await logs.lines()` collects them.

## Examples

### Test a build on a real iPhone in CI

```ts
import { Client } from '@testmuai/embody-sdk';

const client = new Client(); // LT_USERNAME / LT_ACCESS_KEY from the CI secrets
client.releaseOnExit();

// app: an lt:// app storage ID or an https URL; iPhone builds are re-signed for the phone.
const lease = await client.leases.create({ template: 'real-ios', device: 'iPhone 16', app: process.env.APP_URL, deviceLogs: true });
try {
  await lease.startRecording();
  await lease.apps.launch('com.example.app');
  const home = await lease.look(); // real iPhones have no UI tree: tap by x,y from the screenshot
  await lease.input.tap(home.width / 2, home.height * 0.8);
  const video = await lease.stopRecording();
  console.log('recording:', video.url);
  console.log((await lease.deviceLogs()).text.slice(-2000));
} finally {
  await lease.release();
}
```

Use `template: 'ios-simulator'` (optionally `osVersion`, `device`) for a quick check on every commit, and `real-ios` /
`real-android` before a release.

### Drive an app by its UI on the Android emulator

```ts
const lease = await client.leases.create({ template: 'android-emulator' });
try {
  await lease.apps.install('lt://APP1234567890');
  await lease.apps.launch('com.example.app');
  // Steps stop at the first failure; refs (@e3) come from lease.look() or lease.ui.snapshot().
  await lease.ui.act([{ tap_text: 'Sign in' }, { type: 'alice@example.com' }, { key: 'enter' }]);
  const welcome = await lease.ui.wait({ text: 'Welcome', timeout_ms: 15_000 });
  if (!welcome.ok) throw new Error('no Welcome screen');
} finally {
  await lease.release();
}
```

### Build and test on a cloud Mac

```ts
import { readFile } from 'node:fs/promises';

const mac = await client.leases.create({ template: 'macos-tahoe', ttlSeconds: 3600 });
try {
  await mac.fs.write('/tmp/app.zip', await readFile('app.zip'));
  const run = await mac.process.exec('cd /tmp && unzip -q app.zip && xcodebuild test -scheme App', { timeoutSeconds: 1800 });
  console.log(run.exit_code, run.stdout.slice(-4000));
} finally {
  await mac.release();
}
```

### Give your own agent a machine

The calls an agent needs are `look` (what is on the screen), `input` / `ui.act` (do something) and `process.exec`
(run a command). Wrap them as your framework's tools and keep one lease per task:

```ts
const lease = await client.leases.create({ template: 'ubuntu' });
const tools = {
  look: async () => lease.look({ maxEdge: 1024 }),
  tap: async ({ x, y }: { x: number; y: number }) => lease.input.tap(x, y),
  type: async ({ text }: { text: string }) => lease.input.type(text),
  run: async ({ command }: { command: string }) => lease.process.exec(command, { timeoutSeconds: 120 }),
};
// … hand `tools` to the agent loop; release the lease when the task ends.
```

### Test your own code without a real machine

`startFake()` (below) runs a local fake of the service, so unit tests need no account and use no credits.

Testing your own code against the fake:

```ts
import { startFake } from '@testmuai/embody-sdk/fake';

const fake = await startFake({ timings: { queueMs: 5, provisionMs: 20 } }); // port 0
const { username, accessKey } = fake.credentials('alice');
const client = new Client({ baseUrl: fake.url, username, accessKey });
// … fake.inject({ path, status }), fake.expire(id), fake.exhaustCredits(id), fake.machine(id).calls …
await fake.close();
```

The fake also runs as a server: `npx embody-fake` (from a consumer) or `npm run fake` (here) listens on
`127.0.0.1:8790` (`FAKE_PORT`, `FAKE_HOST`, `FAKE_QUEUE_MS`, `FAKE_PROVISION_MS`). User `alice` /
`fake-access-key-alice` has the full catalog, `bob` an empty one.

`startFake({ github: true })` adds made-up GitHub jobs and runner sessions for `alice`: job 9005 queued, 9004 running
(`fake.appendJobLines(9004, texts, { end })` extends its live output, `fake.cutJobStreams(9004)` closes its streams),
9003 and 9001 finished with a kept log, 9002 failed with none (its `/logs` answers 404).
`fake.appendJobLines(9004, texts, { end: true, log: 'pending' })` ends the job with its log still to come (409), and
`fake.setJobLog(id, 'kept' | 'pending' | 'lost')` keeps it, leaves it to come or loses it (404). `github: { logLinks: true }`
gives finished jobs with a kept log a signed `log_url` and answers their `/logs` with 410, as a service with a CDN does.
Without `github`, every `/v1/github/` route answers 404 `RUNNERS_NOT_AVAILABLE`.


## Limits

- Desktop VMs have no drag, swipe or long press: `input.swipe` on macOS/Linux is `UNSUPPORTED_ON_MACHINE`.
- Real phones install `lt://` apps and https URLs (iPhone builds are re-signed for the phone), at create (`app`) or
  later with `lease.apps.install`. A raw `.ipa` is refused client-side. Uploading a local file to app storage is not in
  the SDK yet.
- Read `lease.capabilities` before relying on a feature: it says whether the machine has a UI tree, exec, files,
  recording, device logs or fold. Only an iPhone Duo folds (`screen.setPosture({ fold })`).
- Real phones have no shell, files or `exec`, by design.

## More

- Docs, skills and the MCP server: https://github.com/LambdaTest/embody
- Issues: https://github.com/LambdaTest/embody/issues (label `area: sdk`)
- License: Apache-2.0
