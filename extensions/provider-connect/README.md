# kineticRouter Connect

A small Chrome and Brave extension for the provider dashboard. Some Sub2API panels protect sign-in with a captcha (Cloudflare Turnstile, Tencent or Aliyun), so the kineticRouter server cannot sign in by itself. You sign in by hand in the browser, and this extension hands that sign-in to your kineticRouter console once.

## What it does

1. On a provider's page in the console, you press **Connect**. The console asks the extension to open the panel's sign-in page in a new tab. The toolbar icon shows **1** while a connect is waiting.
2. You sign in on the panel yourself, solving the captcha or two-step code.
3. You click the **kineticRouter Connect** button in the toolbar, then **Send this sign-in to kineticRouter**.
4. The extension reads the sign-in from that tab and posts it once to your console. The console checks it with the panel, swaps it straight away for a new pair the browser never saw, and keeps that pair encrypted.
5. The extension removes the used sign-in from the tab, closes the tab and takes you back to the console, where the provider shows **Connected as …**.

## What it can read, and what it keeps

- **Only the tab you click on, and only when you click.** It uses Chrome's `activeTab`, so it has no standing access to any panel or other site. (The one exception is a panel whose sign-in you keep in Chrome and allow it to reach; see [Keeping the sign-in in Chrome](#keeping-the-sign-in-in-chrome-browserrelay).)
- **Only on the panel you pressed Connect for.** If the tab is any other address, it reads nothing.
- **Only four values** that a Sub2API panel keeps in that site's local storage: `auth_token`, `refresh_token`, `token_expires_at` and `auth_user`. From `auth_user` only the ID, email and user name leave the tab, as a hint; the rest of it (an uploaded avatar, for one) is never read out.
- **It sends them to one place:** the console that started the connect (`http://localhost:5174` in development, `https://console.kineticrouter.com` in production), with a one-time ticket that lasts 10 minutes. No cookies are sent with it.
- **It stores no token.** The waiting connect (the ticket and its one-time secret) is kept in the browser's memory storage, readable by this extension only. It is cleared when the send succeeds, when you cancel, and when it expires. The extension writes nothing to the browser console. (A sign-in kept in Chrome is the one exception: its tokens stay in the extension's own storage until you stop it.)

| Permission | Why |
|---|---|
| `activeTab` | Read the tab you click the button on, that one time. |
| `scripting` | Run the small reader in that tab, in the extension's own isolated world, so the page cannot interfere. |
| `storage` | Keep the waiting connect in memory (`chrome.storage.session`). |
| Host access to the two console addresses | Post the sign-in to the console. |
| `externally_connectable` for the same two addresses | Let the console page start and cancel a connect. No other site can message it. |

## Install

The extension is loaded from this folder; there is no build step.

**Chrome**
1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Press **Load unpacked** and choose this folder, `extensions/provider-connect`.
4. Check that the ID on its card is `kaenonhiabgpccaiobgbdeaaflppmgoi`. The console only talks to that ID; the `key` in `manifest.json` fixes it.
5. Pin it: the puzzle-piece icon in the toolbar, then the pin next to **kineticRouter Connect**.

**Brave:** the same steps, starting at `brave://extensions`.

Keep the folder where it is: the browser loads it from disk each time it starts. After pulling a new version, press the reload arrow on the extension's card.

## How to use it

1. In the console, open the provider, choose **Sign in through your browser** as its sign-in, save, and press **Connect**.
2. In the tab that opens, sign in to the panel.
3. Click the **kineticRouter Connect** button in the toolbar. On the panel's tab it offers **Send this sign-in to kineticRouter (provider name)**. Press it.
4. You see **Connected as …**, the tab closes, and you are back in the console.

If the popup says:
- **Sign in on this page first:** the tab has no sign-in yet. Sign in, then click the button again.
- **This tab is not the panel you started Connect for:** switch to the panel's tab first, or press **Open the sign-in page**.
- **This connect has expired:** press **Connect** again in the console. A connect lasts 10 minutes from when the console handed it over, counted on this computer's clock (the console decides when it really ends).
- **The extension did not answer:** check the provider's page in the console first; the sign-in may have arrived. The extension waits up to 25 seconds for the console.
- Anything else comes from the console, in plain words. Once the console has started taking a sign-in over, the connect is used up: if it then fails, the extension forgets it and you press **Connect** again in the console.

In development, open the console at exactly `http://localhost:5174` (not `127.0.0.1:5174`), or the extension will not answer it.

## What never to do

- **Do not press the panel's Log out before sending.** It ends the very sign-in you are about to send.
- **Never press "Sign out everywhere" (revoke all sessions) on the panel,** and do not change or reset the panel password. Both end kineticRouter's sign-in too, and the provider then needs **Connect** again.
- **After sending, closing the tab is enough.** The extension already does it. Signing in to the panel again later, and logging out of that new sign-in, does not affect kineticRouter's.

## Keeping the sign-in in Chrome (BrowserRelay)

**What it is for.** Some Sub2API panels tie each sign-in to the browser and internet address it was made from ("session binding"): a request from anywhere else gets `401 SESSION_BINDING_MISMATCH`, and the panel ends the whole sign-in. Those panels often have a captcha too, so the server can neither sign in by itself nor use a sign-in handed over with Connect. For such a provider, the console starts Connect with the sign-in **kept in Chrome**: the sign-in never leaves this browser, and the extension makes the panel calls kineticRouter needs from here, with this browser's address and User-Agent, and sends the replies to the console.

**How it starts.** The same Connect as above, with two differences:
1. When you press **Send**, Chrome asks you to let kineticRouter Connect reach that one panel (for example `https://panel.example.com/*`). Choose **Allow**. If you refuse, nothing is read or sent; press Send again to be asked again. If the popup closes when Chrome asks, click the button again and press Send.
2. The extension checks the sign-in with the panel itself (`GET /api/v1/auth/me`), sends the console **only the account** (email or user name), and keeps the sign-in in this extension's own storage. The panel tab's copy is removed and the tab closes, so only the extension renews the sign-in from then on. **Close other tabs of the same panel first**: a tab that renews the sign-in by itself would end the extension's copy.

**What the extension may do with it.**
- Call **only the listed routes** (`PROVIDER_RELAY_ROUTES` in the contract: the account, groups, rates, model list, channels, usage, error list and keys to read; keys to create and delete), **only on that one panel**, plus `GET /api/v1/auth/me` (the check at Send) and `POST /api/v1/auth/refresh` (to renew the sign-in). Never sign-in, sign-out, password or payment pages. Any other request from the console is refused without reaching the panel.
- Pass on only the headers `accept`, `accept-language`, `content-type` and `idempotency-key`, and add the sign-in itself. No cookies, no cache, no referrer; a redirect is never followed.
- Keep the tokens **only in this Chrome's extension storage** (`chrome.storage.local`, for the extension's own pages only). The console gets the panel's replies, never a token. Nothing is written to the browser console.
- **Nothing happens while Chrome is closed**: the console then says Chrome is not checking in, and its syncs wait.
- If the panel refuses to renew the sign-in, the extension stops using it and the popup shows **Ended: sign in again from kineticRouter**; the console asks for Connect again.

**How to stop it.** Open the popup: each sign-in kept here is listed as **Read through this Chrome: provider — account**, with **Stop**, which deletes it with its tokens. Or remove the site's permission (`chrome://extensions` → kineticRouter Connect → Details → Site access): no call is made without it. Removing the provider in kineticRouter, or connecting it again, makes the extension forget the old pairing at its next check-in.

**Messages and endpoints** (all on the console that started the connect; the values are copied from the contract into `lib.js`):
- The ticket from `POST /portal/v1/admin/upstreams/:id/connect` has `keptIn: 'chrome'`. Any other `keptIn` is refused.
- Capture: `POST <captureUrl>` with `{ secret, panelOrigin, relay: { account } }`. The reply's `data.relay` is `{ providerId, secret, pollUrl, resultUrl }`. It is kept only when `pollUrl` and `resultUrl` are exactly `<console>/portal/v1/upstreams-relay/poll` and `…/result`, and the secret is 43 characters.
- Check-in: `POST …/upstreams-relay/poll` with `{ pairings: [{ providerId, secret }] }` (at most 50). The console holds it open up to 20 s and answers `{ ok: true, data: { jobs, forget } }`; the extension gives up after 25 s. It forgets every provider in `forget`. After three failed check-ins in a row, or a 429, it stops until the next alarm.
- Each job is `{ jobId, providerId, method, path, headers, body, timeoutMs }`; at most four run at once. The result goes to `POST …/upstreams-relay/result` with the pairing in the headers `x-kr-relay-provider` and `x-kr-relay-secret`, and the body `{ jobId, outcome }`. The outcome is `{ kind: 'reply', status, contentType, body }` (any panel status; at most 8 MiB, read as a stream) or `{ kind: 'failed', failure: 'unreachable' | 'timeout' | 'too_large' | 'refused' | 'redirected', message }`. One try, no retry.
- Waking up: an alarm (`kr-relay`, every 30 s) exists only while a pairing does. The alarm, Chrome starting, the extension being installed or updated, and a new pairing all start the check-in loop, which runs once at a time.
- Popup to worker (only from the popup page): `{ type: 'kr-connect-popup/relays' }` answers `{ ok: true, relays: [{ providerId, providerName, panelHost, account, pairedAt, ended }] }`, never a token or secret; `{ type: 'kr-connect-popup/stop-relay', providerId }` deletes one.

| Permission | Why |
|---|---|
| `alarms` | Wake the worker every 30 s to check in, only while a sign-in is kept in Chrome. |
| Optional host access (`https://*/*`, and `http://localhost` and `http://127.0.0.1` for development) | Granted one panel at a time, when you choose **Allow** on Send. Without it no call is made to that panel. |

## For developers

- Files: `manifest.json`; `background.js` (the service worker, which only registers listeners); `connect.js` (what the worker does, with the chrome API passed in); `relay.js` (BrowserRelay: the check-in loop, the panel calls and renewing the sign-in, likewise); `lib.js` (constants and pure checks); `popup.html`, `popup.css`, `popup.js`; `icons/` (made from `packages/brand-ui/assets` with sharp).
- Tests: `test/provider-connect-extension.test.ts` (run `npx vitest run test/provider-connect-extension.test.ts`). They also check the manifest's permissions, the ID derived from the key, and that the values copied from the contract still match.
- Messages from the console page, with `chrome.runtime.sendMessage('kaenonhiabgpccaiobgbdeaaflppmgoi', message, callback)`:
  - `{ type: 'kr-connect/ping' }` answers `{ ok: true, version }`. No answer, `chrome.runtime.lastError`, or no `chrome.runtime` on the page at all means it is not installed.
  - `{ type: 'kr-connect/start', ticket }` answers `{ ok: true }` or `{ ok: false, error }`. The ticket is the `ConnectTicket` from `POST /portal/v1/admin/upstreams/:id/connect`. It is refused unless it comes from one of the two console addresses, its `captureUrl` is `<that same address>/portal/v1/upstreams-connect/<ticketId>`, its panel address is `https://` and its sign-in page is on that address. A panel on `http://localhost` is accepted only from the development console. Its 10 minutes are counted from when it arrives, on this computer's clock, since the server's `expiresAt` comes from another clock. A new start replaces the one waiting.
  - `{ type: 'kr-connect/cancel', ticketId }` answers `{ ok: true }` and forgets that connect only, if it is the one waiting, so a dialog in one console tab never cancels a newer connect started in another. A bare `{ type: 'kr-connect/cancel' }` forgets whatever is waiting. A malformed `ticketId` answers `{ ok: false, error }`.
- The values shared with `packages/portal-contract/src/upstreams.ts` (the ID, the two console addresses, the capture path, the ticket lifetime, the body limit, and the BrowserRelay values: the relay path, the poll wait, the size limits, the headers, the routes with `relayRouteAllowed`, and the pairing headers) are copied into `lib.js`, because the extension cannot import the contract. Change both together; the test checks they match.
- The capture body is exactly what `connectCaptureInputSchema` accepts: `{ secret, panelOrigin, session: { accessToken, refreshToken, expiresAt?, user? } }`, at most 16 KiB, or, for a sign-in kept in Chrome, `{ secret, panelOrigin, relay: { account } }`.
