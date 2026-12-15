# @testmuai/embody-skill

Installs the TestMu Embody skills for Claude Code, Codex CLI and Gemini CLI.

```bash
npx @testmuai/embody-skill             # install or update
npx @testmuai/embody-skill uninstall   # remove
```

It installs two skills: `embody` (phones, emulators, simulators, Mac and Linux machines) and `embody-browser` (cloud Chrome). It copies instructions only. Connect the MCP server next: https://github.com/LambdaTest/embody#connect-to-machines-through-mcp

It installs only for the agents it finds: `~/.claude/skills` when `~/.claude` exists, and `~/.agents/skills` when `~/.codex` or `~/.gemini` exists (Codex CLI and Gemini CLI both read that folder). It skips the others and says so.

It marks each skill folder it creates with a `.embody-skill` file. A folder without that file also counts as its own when its `SKILL.md` frontmatter has that skill's `name` and `author: TestMu AI` under `metadata`, as the curl install in the main README leaves it. It will not replace or remove any other same-named folder, such as a skill you wrote yourself. Add `--force` to replace or remove it anyway.

Requires Node.js 18 or higher. License: Apache-2.0.
