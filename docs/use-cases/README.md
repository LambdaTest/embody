# TestMu Embody use cases

What agents do with TestMu Embody, with a prompt to try for each. There are two kinds of session, and some jobs use both.

| | Machines | Browsers |
|---|---|---|
| What you get | A macOS VM with Xcode, the iOS Simulator, a Linux desktop, an Android emulator, a real Android phone or a real iPhone | A cloud Chrome on Linux |
| How the agent drives it | The MCP server: `lease_create`, `look`, `act`, `exec` … `lease_release` | Playwright, Puppeteer or any CDP client, connected over one WebSocket |
| Use it when | The work needs a desktop, a shell, files, native apps, Xcode, Android or a real phone | The work is web-only and can run in Chrome |
| Use cases | [Machine use cases](machines.md) | [Browser use cases](browsers.md) |

Both kinds run on one account: the same credentials, the same credits and one limit on how many sessions run at once.

Prompts that run many sessions at once (30 URLs five at a time, 4 phones together, 50 or 100 evaluation runs) need a plan with that many parallel sessions; on a plan with fewer, extra connections are refused or wait. Lower the number to fit the plan, or run them one after another.

## Using both

Some checks span a device and the web, for example an order placed in the Android app and its record in the web admin.

> Place an order in our Android app on an emulator, note the order number, then open our admin page in cloud Chrome and check the order is there with the right total.

The agent leases the emulator through the MCP server and connects to cloud Chrome over CDP, then closes the browser and releases the emulator, also if a step fails. If the plan allows only one session at a time, it does the two parts one after the other.

To set up, see the [README](../../README.md) or [AGENTS.md](../../AGENTS.md).
