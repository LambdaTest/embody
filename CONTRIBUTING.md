# Contributing

Thank you for helping make TestMu Embody better.

## This repository takes issues, not code

TestMu Embody is a hosted service run by TestMu AI. This repository holds its documentation, the agent skill and the issue tracker. The service's source is not here, so pull requests that change behaviour cannot be merged. Open an issue instead and we will fix it in the service and update these docs.

- **Bug:** [open a bug report](https://github.com/LambdaTest/embody/issues/new?template=bug_report.yml). Include the lease ID, template and OS version, your MCP client, the time (UTC), and the error code with its `Next:` line.
- **Feature or new machine type:** [open a feature request](https://github.com/LambdaTest/embody/issues/new?template=feature_request.yml).
- **A mistake in the docs or the skill:** open an issue quoting the line and what is wrong. Small doc fixes by pull request are welcome; we may re-apply them from the source.
- **An AI agent filing for its user:** use the agent templates; the user must agree before the issue is filed.

## Before you file

- Search existing issues first.
- Never paste access keys, tokens, `Authorization` headers, or screenshots that show private data. Redact them as `<redacted>`.
- Security problems go to [SECURITY.md](SECURITY.md), not to a public issue.

## Maintaining skills

Edit the canonical files in `.agents/skills/`. Run `python3 scripts/skills.py --sync` to refresh the Claude Code copies, then `python3 scripts/skills.py` to check mirror content and local links. Remove obsolete mirror files explicitly. Include both copies in the same change. When changing skill descriptions, run the [routing checks](tests/skill-routing.md).

## Generated files

A bot copies some files here from the repositories the service and the SDK are built in. Edit them there; a change here fails the `Check skills` workflow and would be lost at the next sync.

- From agent-infra-mcp: the pages in `docs/guide/` (not its README) and the same pages in the `embody` skill's `references/`. Each starts with a "Generated from" comment.
- From agent-infra-sdk: everything in `sdk/`.

The bot also proposes entries for CHANGELOG.md and small edits to README.md, AGENTS.md, llms.txt and the skills. Those files stay yours to edit. In CHANGELOG.md, leave the two `##` headings and the `changes-covered` comment under each, which tell the bot where to go on. Only the bot adds to the SDK section.
