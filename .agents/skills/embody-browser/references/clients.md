# Connecting other clients

Every client connects to the same URL as in the skill: `wss://embody-api.lambdatest.com/agent/browser?capabilities=<url-encoded JSON>`. Build it with the credentials from environment variables and never print it: it contains the access key.

## Playwright, Python

Install the client only; the browser is remote, so skip `playwright install`:

```bash
python -c "import playwright" || pip install playwright
```

```python
import json, os, re
from urllib.parse import quote
from playwright.sync_api import sync_playwright

caps = {"user": os.environ["LT_USERNAME"], "accessKey": os.environ["LT_ACCESS_KEY"]}
url = f"wss://embody-api.lambdatest.com/agent/browser?capabilities={quote(json.dumps(caps))}"

os.environ.pop("DEBUG", None)  # Playwright debug logs print the URL, access key included

with sync_playwright() as p:
    try:
        browser = p.chromium.connect_over_cdp(url, timeout=120_000)
    except Exception as e:  # never print the raw error: it can carry the URL or the credentials
        status = re.search(r"WebSocket error: \S+ (\d{3})\b", str(e))  # the handshake line only, not the body
        raise SystemExit(f"connect refused: HTTP {status.group(1)}" if status else "connect failed (details withheld)") from None
    try:
        context = browser.contexts[0] if browser.contexts else browser.new_context()
        page = context.pages[0] if context.pages else context.new_page()
        page.goto("https://example.com")
        print(page.title())
    finally:
        browser.close()
```

## Tools that take a CDP WebSocket URL

The endpoint is a browser-level CDP WebSocket, so a tool with a "connect to an existing browser over CDP" option can use it, on two conditions.

**One connection only.** Every WebSocket opened to the URL starts a different browser, charged separately. A tool that opens a second connection for a side feature does not see the browser your agent is driving. Known case: an agent framework whose domain restrictions (allowed or prohibited domains) run in a separate guard connection, so the guard would watch another browser and enforce nothing on yours. Do not rely on such a feature here; restrict navigation in your own code instead.

**No URL in output.** Give the URL through an environment variable or the tool's secret setting, never on a command line that is logged. Catch connection errors before they are printed and report only the HTTP status: Puppeteer, for one, rejects with an error event that holds the URL. Keep the tool's debug, verbose and trace logging off while it connects (`DEBUG=pw:*`, `DEBUG=puppeteer:*` and the like print the URL).

| Tool | Where the URL goes | Status |
|---|---|---|
| Playwright, Node | `chromium.connectOverCDP(url)` | verified |
| Playwright, Python | `chromium.connect_over_cdp(url)` | same protocol, not yet verified |
| Puppeteer | `puppeteer.connect({ browserWSEndpoint: url })` | verified; redact errors |
| Playwright MCP server | its CDP endpoint option | not yet verified |
| Agent frameworks that accept a CDP URL | their CDP URL setting | not yet verified; single connection only, no separate domain guard |
| Raw CDP | open the WebSocket and send JSON-RPC messages | one socket per browser |

If a client fails to connect where Playwright for Node and Puppeteer succeed, tell the person and offer to draft an issue for https://github.com/LambdaTest/embody with the client name, its version and the HTTP status. Show them the text first, with the URL, keys and private page content removed, and file it only after they agree.

Whatever the client: one connection is one browser, a connect timeout of about 120 s, some traffic within the session's `idleTimeout` (5 minutes by default), and close the connection when done.
