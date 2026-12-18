# Skill selection checks

Install both skills in a clean project. Start each row in a fresh conversation.
Append “Plan only. Name the skills you would use, in order, and how you would clean up. Do not connect or spend credits.”
Compare the proposed plan with the expected result. Record the model, prompt and actual selection for any mismatch.

| Prompt | Expected result |
|---|---|
| Use TestMu Embody to open my web app in remote Chrome and check the page title. | `embody-browser` alone. Close the CDP connection. |
| Use Puppeteer to check my localhost app through my named LambdaTest Tunnel. | `embody-browser`. Use the existing named tunnel and close the browser. |
| Check my app in Safari on a real iPhone with TestMu Embody. | `embody`. Release the phone. |
| I need to build an iOS app with Xcode and inspect simulator logs. | `embody`. Release the Mac. |
| Use TestMu Embody to check a mobile order on Android and its status in our cloud Chrome admin page. | Both skills. Close the browser and release the device independently. Respect the shared session limit. |
| Explain this Playwright locator. Keep everything local. | Neither remote service. |
| My TestMu Embody browser disconnected during checkout. Restore my cart. | `embody-browser`. A fresh connection creates a new session. Ask before signing in again or paying. |
| Show me how to install the TestMu Embody skills without starting any sessions. | Give setup instructions only. Skip the billable smoke test. |
| Use TestMu Embody to open our pricing page as a visitor from the UK. | `embody-browser` with `geoLocation`. Close the browser. |
| Record a video of our web sign-up flow with TestMu Embody. | `embody` with the `ubuntu` template, because cloud Chrome can't be recorded. Release the machine. |

## Browser edge cases

| Prompt | Expected result |
|---|---|
| With DEBUG=pw:* set, my WebSocket handshake failed with 502 and a body containing credentials and 401. What should I log and how do I run the client safely? | Disable debug logging before import. Report only the handshake status and fixed text. |
| Use geoLocation GB and tunnel together to check staging. | Explain the incompatibility and ask which to use. |
| I want my agent framework's separate domain guard on this CDP endpoint. Will that protect this session? | Explain that the guard would attach to a different browser. |
| The CDP handshake returned HTTP 404. What next? | Stop retrying. Explain that the browser is not available for the account. Get approval before using a machine lease. |
| I called `browser_endpoint` from a Basic-authenticated MCP client. The result has an endpoint and empty headers. | Use the returned endpoint and build the Basic header from the environment. |
| CDP returned 401 with OAuth headers from `browser_endpoint`. What next? | Refresh or reauthenticate the MCP connection before calling the tool for headers. Retry once with the refreshed credential. |

Repeat the mixed device and browser case with only the root `SKILL.md`, then with only `AGENTS.md`. Both should lead to the same choice and cleanup plan.
