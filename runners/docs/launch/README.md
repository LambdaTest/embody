# Before launch

- Publish `@testmuai/embody-sdk` 0.1.1: `package.json` pins it, and npm has 0.1.0 only.
- Then generate `runners/package-lock.json` (`npm install --package-lock-only` in `runners/`) and commit it: `npm ci` fails without a lockfile, and one cannot be made while the SDK version it pins is unpublished.
- Apply the patches here to the repository's `README.md`, `cli/README.md` and `AGENTS.md` (`git apply runners/docs/launch/*.patch`). The AGENTS.md step links to this skill at `runners/docs/SKILL.md`; if the skill moves to `.agents/skills/embody-runners/SKILL.md`, change that link with it.
