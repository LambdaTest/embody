# Changelog

Changes to the Embody service, its tools and these docs that users and agents notice. The server reports its version in `serverInfo` when a client connects.

## 2026-12-14

- Public docs, agent skill (`SKILL.md` 1.2) and issue templates published here, documenting the service as of this date:
  - `device_logs` can start capture mid-lease, and reads the log kept after release.
  - `ttl_seconds` up to 21600 s (6 h); a free account's leases last at most 1800 s. `lease_extend` restarts the idle clock; `lease_get` shows `idle_seconds_left`.
  - `record` covers real phones; `logs` reads `app`, `system` and `crash` from a phone's or the emulator's device log.
