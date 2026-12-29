# Conformance scenarios

`scenarios.json` lists behaviour every SDK must show against the fake (`fake/`). Each SDK's test suite reads the
file and runs every scenario through a small interpreter: TypeScript (`test/conformance.test.ts`, `startFake` in process)
and Python (`python/tests/test_conformance.py`, the fake out of process through `fake/bin/serve.ts`, matcher in
`python/tests/match.py`).

Start the fake for a scenario with `node fake/bin/serve.ts '<FakeOptions JSON>'`; it prints `{"url", "control"}`
and serves the control API below (`POST /inject`, `/recovering`, `/expire`, `/exhaust-credits`, `/advance`, `/never-prepare`;
`GET /calls?id=`, `/lease?id=`, `/leases` (`{count, leases: [{id, state}]}`, oldest first), `/requests`,
`/credentials?user=`, `/agent-key?user=`; with `github`: `POST /github/append {id, texts, end, log}`, `/github/log {id, log}` (`kept`, `pending` or `lost`), `/github/cut {id}`). It stops when its stdin closes. `defaults.fake` merged with `scenario.fake` gives the options. A scenario
without `fake` may share one fake with the other such scenarios; one with `fake` (even `{}`) gets its own.

## Scenario

```
{ "name": "group/what-it-shows", "fake": {...}?, "steps": [ { "do": op, "as"?: name, "lease"?: name, "args"?: {...}, "expect"?: {...} } ] }
```

- `as` names the lease a `leases.create` returns; `lease` picks a named lease for lease-scoped ops.
- `{{name}}` in any string of `args` or `expect` is replaced by that lease's ID.
- `{"$repeat": "é", "times": 2500}` anywhere in `args` or `expect` becomes the repeated string.
- `expect.result` matches the step's canonical result; `expect.error` the canonical error. A step without
  `expect.error` must succeed; a step with it must fail. `expect.max_elapsed_ms` bounds the step's wall time.

## Client

A scenario starts with a client built from `defaults.client`. `client.new` replaces it; its args:
`user` (fake user, Basic auth), `access_key` (overrides the user's), `token` (`agent-key:<user>` for the fake's
scoped key, else used as is), `auth: "none"` (no credentials, empty environment), `auth: "env"` (credentials and
base URL only through the environment variables), `not_ready_timeout_ms`, `timeout_ms` (the per-request default),
`retry: {base_delay_ms, max_delay_ms}`.

## Ops

| op | args | result |
|---|---|---|
| `client.new` | see above | none |
| `templates` | | template catalog JSON |
| `usage` | | usage JSON (`GET /v1/usage`) |
| `github.jobs.list` | `limit, before, status, machine` | `{jobs, next_before?}` |
| `github.jobs.get` | `id` | job JSON |
| `github.jobs.logs` | `id, after, follow, quiet_ms, retry_wait_ms` | `{lines, stop, next_step?}`: every line read, why the read stopped (`ended`, `kept`, `quiet`, `closed`, `cut_short`, `not_kept`), and after `cut_short` or `not_kept` where the rest is |
| `github.runners.list` | `limit, before` | `{lease_ids, next_before?}`: runner sessions only |
| `leases.create` | `template, os_version, device, ttl_seconds, idle_timeout_seconds, app, idempotency_key, wait` (default true), `wait_timeout_ms`, `track_progress`, `abort_after_ms` (the caller cancels the call) | lease |
| `leases.get` | (lease) | lease |
| `leases.list` | `id` (with `as`: names that listed lease, which carries no token) | `{lease_ids}` |
| `lease.refresh`, `lease.release`, `lease.close` | | lease |
| `lease.wait_until_ready` | `timeout_ms` | lease |
| `lease.extend` | `seconds` | lease plus `expiry_moved_ms` |
| `lease.capabilities` | | capability set |
| `lease.start_recording` / `lease.stop_recording` | `view` / | `{view, started_at}` / the recording kept |
| `lease.activity` | `offset` | `{entries, next_offset, size}`: the lease's activity log from `offset` |
| `lease.look` | `target, max_edge, tree` (false to skip) | look |
| `screen.size` | | `{width, height}` |
| `screen.rotate` | `orientation` | `{orientation}` |
| `screen.set_posture` | `fold, orientation` | `{fold?, orientation?, screen?}` |
| `screen.screenshot` | `target, max_width` | screenshot |
| `input.<tap,double_tap,long_press,right_click,swipe,scroll,type,key>` | `x, y, x2, y2, duration_ms, amount, text, key, target` | none |
| `process.exec` | `command, env, cwd` | exec result JSON |
| `fs.read` / `fs.write` / `fs.list` | `path`, `text` | `{text}` / written JSON / list JSON |
| `ui.snapshot` | `image, target` | snapshot JSON |
| `ui.act` | `steps, target` | act result JSON |
| `ui.wait` | `text, gone, timeout_ms, target` | wait result JSON |
| `apps.install` | `source` (path or URL), or `zip_bytes`/`raw_bytes` (n bytes, zip magic or zeros) with `filename` | installed app JSON |
| `apps.launch` | `app_id` | none |
| `simulator.list` / `.boot` / `.install` / `.launch` / `.open_url` / `.shutdown` | `os_version, device, udid` / `path` / `bundle_id` / `url` | devices array / booted JSON / installed JSON / none |
| `client.release_all` | | none |
| `client.active_leases` | | `{count}` |
| `fake.inject` | a fake `Fault` (`path` string prefix, or `path_pattern` regex; `drop`: `before`, `after` or `mid_body` (headers and half the body, then cut); `stallBodyMs` (half the body, then a pause)) | none |
| `fake.recovering` | (lease) `ms` | none |
| `fake.expire` / `fake.never_prepare` | (lease) | none |
| `fake.exhaust_credits` | (lease) | none; ends the lease `credits_exhausted` now |
| `fake.advance` | `ms` | none |
| `fake.mark` | | none; records lease, request and machine-call counts for `since_mark` |
| `check.machine_calls` | (lease) `path`, `since_mark` | `{count, bodies, content_types}` |
| `check.typed` | (lease) `path`, `since_mark` | `{char_lengths, byte_lengths, joined}` of the `type` bodies |
| `check.requests` | `method, path, since_mark` (marks always apply) | `{count, same_idempotency_key, credentials}`; `credentials` per request: `lease_token`, `agent_key`, `account` or `none` |
| `check.lease_count` | | `{created, states}`: leases created since the mark and their fake states, oldest first |
| `check.fake_lease` | (lease) | `{id, state, release_reason}` |

Canonical shapes (snake_case JSON):

- lease: the lease view as the service sends it, plus `kind`, plus `progress` (states seen) with `track_progress`.
- error: `{code, status, message, next_step, details: {lease_id, idempotency_key, release_reason, step, allowed, server_code, retry_after_seconds}}`.
- screenshot: `{mime_type, width, height, screen?}`; look: `{mime_type, width, height, scale, screen, target, tree?}`.

## Matching

Expected values match the actual canonical JSON:

- Objects match by subset: every expected key must match; a key missing from the actual value matches `""`, `0`,
  `false` and `null` (SDKs may omit empty fields).
- Arrays match element by element and must have the same length. `{}` matches any element.
- Operators (an object whose keys all start with `$`; all must hold): `$exact` (deep equality, no subset),
  `$absent`, `$present`, `$match` (RE2 regex, found anywhere in the string; a leading `(?i)` becomes a flag in JavaScript and Python), `$contains` (an array element matches, or a substring),
  `$contains_all` (each listed matcher matches some element), `$one_of`, `$len`, `$min_len`, `$last`,
  `$gt`, `$gte`, `$lt`, `$lte`, `$approx` (within 1e-6).
