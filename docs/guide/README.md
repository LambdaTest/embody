# TestMu Embody guide

These pages, except [Tools, prompts and instructions](tools.md), are the TestMu Embody server's own guide topics, the same text an agent gets from `guide {topic}`. When a page and the live server disagree, the server is right. The same pages ship with the skill under `.claude/skills/embody/references/` and `.agents/skills/embody/references/`; all three copies are regenerated together from the server's guide, so [edit them there](../../CONTRIBUTING.md#generated-files).

| Topic | What it covers |
|---|---|
| [Getting started](getting-started.md) | The lease → look → act → verify → release loop, prompts and resources |
| [Choosing a machine](choosing-a-machine.md) | Which template to lease for a job, and what each one can do |
| [Look and act](look-and-act.md) | Screenshots, refs, screenshot_id, REF_STALE, selectors and coordinates |
| [Apps](apps.md) | Installing and launching builds on each machine: https, lt://, simulator .app/.zip, real phones |
| [Desktop VMs](desktop.md) | macOS and Linux VMs: exec, files, typing, clicks and their limits |
| [iOS Simulator](simulator.md) | Booting the Simulator inside a macOS lease, versions, install, launch and driving it |
| [Real phones](real-phones.md) | Real Android phones and iPhones: what works, what does not, recovering state |
| [Errors](errors.md) | The error codes the tools return and what to do next |
| [Limits](limits.md) | TTL, idle timeout, extend, waits, sizes and timeouts |
| [Security](security.md) | Sensitive values, secrets, acceptable use, what is logged and who can see what |
| [Credits and paying](credits.md) | How leases use credits, how to check the balance, and how to buy more with the user's wallet |
| [TestMu Embody and Kane plans, and billing details](plans.md) | Subscribing to a TestMu Embody or Kane plan with a recurring payment token, keeping it paid, and adding missing billing details |
| [GitHub Actions runners](runners.md) | Runner labels, moving a workflow with the person's approval, and reading jobs and logs |
| [Tools, prompts and instructions](tools.md) | Every tool, the prompts, and what the server tells an agent on connect |

Agents: start with [AGENTS.md](../../AGENTS.md) or the [TestMu Embody skill](../../.claude/skills/embody/SKILL.md).
