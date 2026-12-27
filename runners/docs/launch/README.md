# Before launch

- Publish `@testmuai/embody-sdk` 0.1.1: `package.json` pins it, and npm has 0.1.0 only.
- Then generate `runners/package-lock.json` (`npm install --package-lock-only` in `runners/`) and commit it: the release workflow runs `npm ci`, which fails without a lockfile, and one cannot be made while the SDK version it pins is unpublished.
- Optional: `git apply runners/docs/launch/cli-README.md.patch`. It changes `cli/README.md`, so merging it publishes a new `@testmuai/embody` (README only).
