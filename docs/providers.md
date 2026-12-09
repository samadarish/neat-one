# Provider dashboard

An admin-only page in the console at `/admin/providers`. It looks after the upstream providers kineticRouter buys from, panels running Sub2API, New API or One API, so the owner rarely needs to open those panels or Sub2API itself:

- each provider's groups, prices and balance, and the real cost of that balance after the owner's own top-ups;
- the margin on every group and model of the owner's Sub2API;
- which providers serve each group and model, chosen per model (on, backup or off);
- health and errors per provider, group and model, price changes, and API addresses with speed tests;
- every change previewed first, logged, and undoable.

The demo in `C:\Users\Arish\Documents\GitHub\Provider dashboard v2` (sample data only) is the reference for every screen. Its `README.md` describes each feature and how each number is worked out. Where the build plan changes how something works underneath (secrets, IDs, model lists, the address switch), the plan wins.

## Switches

All are off until the owner turns them on. Set them in the root `.env` for local work and in `deploy/.env` in production.

| Switch | Default | What it does |
|---|---|---|
| `UPSTREAMS_ENABLED` | `false` | Turns the feature on. While off, the **Providers** sidebar entry is hidden and every route under `/portal/v1/admin/upstreams` answers 404. |
| `UPSTREAMS_MODE` | `demo` | `demo`: sample data only. Nothing is contacted, and changes run through the same steps on sample stand-ins in the BFF's memory. `live`: real providers and the owner's real Sub2API (see [Live mode](#live-mode)); changes are sent only with `ENABLE_UPSTREAM_WRITES=true`. |
| `UPSTREAMS_ENCRYPTION_KEY` | none | Seals the provider logins. **Required in live mode** (with the feature on): at least 32 random characters, not a placeholder, and different from `SESSION_ENCRYPTION_KEY`. The BFF refuses to start without it. Demo mode and a BFF with the feature off start without it. |
| `UPSTREAMS_ENCRYPTION_KEY_PREVIOUS` | none | Optional. The key before a change of key: stored logins sealed with it still open, and are sealed again with the new key after their next sync. |
| `UPSTREAMS_DATABASE_URL` | the support, Playground or analytics database | Where live mode keeps its data (PostgreSQL). Left out, it uses `SUPPORT_DATABASE_URL`, then `PLAYGROUND_DATABASE_URL`, then `ANALYTICS_DATABASE_URL`. With none, the BFF still starts and the dashboard answers 503 `UPSTREAMS_DATABASE_MISSING`. |
| `ENABLE_UPSTREAM_WRITES` | `false` | Lets changes reach the owner's Sub2API and providers' panels. Live mode only; demo mode always simulates, whatever this says. While it is off, live mode answers every change with 403 `UPSTREAM_WRITES_OFF` before reading its body; previews, the log and Check again still work. |
| `UPSTREAMS_WRITE_ALLOW` | empty | Optional, for trials (**trial mode**). A comma list of typed entries: `group:<id>`, `account:<id>`, `provider:<id>` (a provider's id is the end of its page address, `/admin/providers/<id>`). A change may touch nothing else: a group op needs its group, an account op its account and every group the account is in (read fresh just before the step), a set-up its provider and group. Accounts and keys a change made stay allowed for the rest of that change and its undo. Refused with 403 `UPSTREAM_WRITE_NOT_ALLOWED`, and shown in the preview as blocked. |
| `UPSTREAMS_WRITE_KINDS` | unset (all) | Optional. A comma list of the kinds of change sent: `accounts_route` (address switch), `model_routing` (on, backup or off), `setup`, `price_test` (also covers the model speed test). Another kind answers 403 `UPSTREAM_WRITE_KIND_OFF` on apply, retry and tests. A new key and account are a set-up whatever change carries them: without `setup`, choosing On for a provider group that has no account in that group yet is blocked ("set it up first"), and a retry of a change that makes one answers 403. Undo, Clean up and Check again never need a kind, so a trial can always be cleaned up. |
| `UPSTREAMS_WRITE_PLATFORMS` | unset (all) | Optional. A comma list of the panel types set-ups and tests may change: `sub2api`, `newapi`, `oneapi`. Another type answers 403 `UPSTREAM_WRITE_PLATFORM_OFF`, and the console says "Changes on One API panels are not switched on on this server" beside the button. Undo and Clean up are never refused by it. |
| `UPSTREAMS_BACKGROUND` | `false` | Optional. The dashboard runs by itself (see [Background work](#background-work)): provider syncs every 30 minutes, free quick address tests every 6 hours, clean-up of old data, and, with the key below, a read of your Sub2API every minute. Live mode with the dashboard on only; ignored in demo mode and with the dashboard off. |
| `SUB2API_ADMIN_API_KEY` | none | Optional. A scoped, read-only admin key from your Sub2API (`adm_sc_...`) for the every-minute read of its traffic. Used only by the background work, only for GETs of `admin/usage`, `admin/ops/request-errors` and `admin/ops/upstream-errors`, never for a change, and never logged. Unset: your Sub2API is read only while an admin has the dashboard open. |
| `SUB2API_ADMIN_API_KEY_FULL_ACCESS` | `false` | Optional. Accept a key that does not start with `adm_sc_` (a full admin key). |

The three lists are read leniently everywhere and checked only with the dashboard on in live mode: there, a bare id in `UPSTREAMS_WRITE_ALLOW`, or an unknown kind or panel type, stops the BFF from starting with a message. A BFF with the dashboard off starts whatever they say. The same goes for `SUB2API_ADMIN_API_KEY`: with the dashboard on in live mode, a key that is not 16 to 512 printable ASCII characters with no spaces (a header must carry it), or (without `SUB2API_ADMIN_API_KEY_FULL_ACCESS=true`) not starting with `adm_sc_`, stops the BFF from starting. The message never includes the key. It is checked even while `UPSTREAMS_BACKGROUND` is off, though it is then not used.

The console reads the current state from `GET /portal/v1/admin/upstreams/meta` (`{ enabled, mode, writes, background, backgroundOwn, writeKinds, writePlatforms, trial }`; `background` is true only in live mode with `UPSTREAMS_BACKGROUND=true`; `backgroundOwn`, sent only while background work is on, says whether `SUB2API_ADMIN_API_KEY` is set; `trial` is `{ groups, accounts, providers }` in trial mode, else null). It shows a sample-data banner in demo mode, a **Live · real data** pill in live mode, and in trial mode "Trial mode: changes limited to group 12, accounts 345 and 346, …" in the change dialogs. Each switched-off control says why beside it.

In trial mode, a dialog whose target is not on the list (`trialRefusal` in `apps/console/src/providers/lib/trial.ts`, the same rule as `AllowList` in `ops.ts`) switches off Send, Set up, Save or Switch and names the entry to add, such as `provider:maticai-6f2b89`; if a test still stops, each model or address not sent says why ("Not sent: Trial mode: maticai (provider:maticai-6f2b89) isn’t on the trial list…", or the time limit), never a clean-up step's failure.

## Where the code lives

- `packages/portal-contract/src/upstreams.ts`: every type and zod schema, imported as `@kineticrouter/portal-contract/upstreams`. It is not exported from the package's main entry, because `moneySchema` would collide.
- `packages/upstream-client` (`@kineticrouter/upstream-client`): the pure engines, with no I/O: prices, real cost, margins, routing (`routingFromSub2Api`), price history, health, errors, days of balance left, the verdict per provider, marketplaces' seller multipliers and provider keys (`marketplace.ts`, `keys.ts`), the 10-minute traffic totals (`rollup.ts`), and the code that turns each panel type's replies into one shape.
- `apps/bff/src/upstreams/`: the routes under `/portal/v1/admin/upstreams` (behind the admin guard), the services, and the sample fixtures. The Stage 2 parts:
  - `store.ts` (the store interface and the memory store) and `postgres-store.ts` (tables `kr_upstreams_*`);
  - `secrets.ts`: provider logins sealed with `UPSTREAMS_ENCRYPTION_KEY`, bound to the provider and its panel's origin;
  - `safe-fetch.ts`: the guarded fetch every outside request goes through;
  - `http-transport.ts`: the reader for each panel type; `icons-live.ts` and `latency-live.ts`: icons and quick speed tests;
  - `own-gateway.ts`: how your Sub2API is read; `traffic.ts`: the rolling store of its traffic;
  - `group-check.ts`: Sub2API's group check of hand-made accounts (see [Which provider group each account buys from](#which-provider-group-each-account-buys-from)), kept in `kr_upstreams_group_checks`;
  - `sync.ts`, `price-history.ts`, `connection.ts`: syncs, stored price history, sign-in checks;
  - `connect.ts`, `browser-session.ts`, `panel-session.ts`: Connect (see [Captcha-protected panels](#captcha-protected-panels)): one-time tickets (table `kr_upstreams_connect_tickets`), the public capture route `POST /portal/v1/upstreams-connect/:ticketId`, and keeping a browser sign-in alive.
- The Stage 3 parts (changes, see [Changes](#changes)), also in `apps/bff/src/upstreams/`:
  - `ops.ts`: one op per step (`Op`), references to what an earlier step made (`Ref`), the handler and wire interfaces, the preview hash (`planHash`), the allow-list (`AllowList`), `toWireId` and `scrub`;
  - `plan.ts`: works a change out (address switch, on/backup/off, set-up): its ops in order, warnings, ticks to confirm, and what serves each model afterwards; `inverseOps` for undo and clean-up;
  - `executor.ts`: runs a change's ops one by one under the write lock; `changes.ts`: preview, apply, the log, Check again, Retry, Undo and Clean up, price and speed tests, and what a provider still has before it may be deleted;
  - `own-writer.ts`: the requests to your Sub2API (`own.*` ops); `panel-keys.ts`: keys on the three panel types (`provider.createKey`, `checkKey`, `deleteKey`); `probe-live.ts`: price tests and the model speed test (`provider.sendTests`, `readTestLogs`); `test-spend.ts`: what a test was charged, settled later when it was not known yet; `not-served.ts`: models a provider group said it does not serve;
  - `fixtures/fake-sub2api.ts` (`FakeSub2Api`) and `fixtures/fake-panels.ts` (`FakePanels`): your Sub2API and the three panel types as they answer those requests, used by demo mode and the tests. They decode request bodies the way Sub2API's Go code does (a string where an id is expected answers 400).
  - Tables: `kr_upstreams_change_log` with `kr_upstreams_change_steps`, `kr_upstreams_made_items` (keys and accounts a change made; a key sealed in a column of its own until it is no longer needed) and `kr_upstreams_spend` (test spend per day). The old `kr_upstreams_made` is no longer read or written.
- The Stage 4 parts (see [Background work](#background-work)), also in `apps/bff/src/upstreams/`:
  - `schedule.ts`: the intervals and when each provider's next sync and quick address test are due (pure, no timers);
  - `scheduler.ts`: the timers, the runner lock, the jobs, their logs and stopping; started only by `startBackground()` from the BFF's `index.ts`;
  - `background-reader.ts`: the every-minute read of your Sub2API's traffic with `SUB2API_ADMIN_API_KEY` (three GETs only);
  - the status the pages show (heartbeat, last clean-up, how background reading goes) is one row of `kr_upstreams_state`, key `background`.
- `extensions/provider-connect/`: the **kineticRouter Connect** extension for Chrome and Brave (plain JavaScript, no build step; its `README.md` has the install steps).
- `apps/console/src/providers/`: the pages, components, hooks and `providers.css`.

Both packages are used through their `dist` folders. After editing one, run `npm run build -w @kineticrouter/upstream-client` (or `-w @kineticrouter/portal-contract`) before typechecking or testing the BFF or console.

**What the pages read, with hundreds of providers** (8 Dec 2026):
- **The tabs' counts** come from one small reply, `GET …/summary` (`summary.ts`): providers, the red Needs attention items, health, errors, price changes, your groups and the change log. Its red-item rules copy the console's `attention.ts`; `test/upstreams-summary.test.ts` checks that both give the same items, so a rule changed in one must change in the other.
- **Compare prices** (`GET …/compare`, with `?group=`, `?provider=` or `?model=`, each at most 200 characters) sends each model's 5 cheapest provider groups (per-token prices first, then per-call ones, never compared with each other) and every one serving the selling group now; `?model=` sends all of one model's groups ("Show all"). Prices the logs disagree with and the marketplaces are always sent in full.
- **Health** sends uptime strips (one compact row of numbers each) only for rows used in the last 7 days.
- **The server** reads every provider with its last sync in one query, and works each report out once per read of your Sub2API, shared for 10 seconds.
- **The console** reads the provider list and an open provider page again only while a sync it follows runs (every second at first, then less often, stopping after 3 minutes), and once after each background sync is due. After a failed read it waits 5 minutes; a provider that is gone (404) is not read again. A change reloads only the reads it can alter (`touchedBy` in `lib/upstreams.ts`).
- **Rate limits** per admin, per minute: saving a provider 30, settings 30, routing and account choices 60, quick address tests 20. Test connection: 5 a minute per provider for all admins together. Past them the reply is 429 `RATE_LIMITED`.

## Where a provider's price comes from

Each model's price in each provider group comes from the panel's price list when it lists one, and otherwise is worked out from the provider's own usage logs for that group and model (`packages/upstream-client/src/derive.ts`, `assemble.ts`). Both are checked against **what requests really paid in the last 4 hours** (asked for by the owner on 3 Dec 2026, for every provider).

### The 4-hour average

- **The window** is the 4 hours ending at the newest billed request of that group and model (`PRICE_WINDOW_MS`, `priceWindow`). When that request is more than 4 hours older than the sync, the price is shown "as of" its time. When the 4 hours hold fewer than 3 billed requests (and no price test), the window reaches back over the requests charged at the current price, so a quiet provider is still checked.
- **The price** is the average of what each request in the window paid, per part (input, output, cache read, cache write), weighted by that part's tokens (`averagePaid`). Each request's own exact price comes from its log: New API's pricing factors, a marketplace's price fields, or Sub2API's cost per component. A part no request used takes the plain average of its price; a part the logs cannot give is the listed price moved by the same gap as the input price. Logs that give no exact price per request keep the older fit, applied to the window.
- **Left out of the average:** a request whose own price does not explain its charge (more than one quota unit and 3% away), such as one charged on an estimate because its usage was unknown. A request the panel raised to its **minimum charge** (a6api writes `other.minimum_charge`, kept as `UsageLog.minimumCharge`) counts at its own price: the floor is not a different price.
- **List or logs:** the check needs 3 billed requests in the window, or one price test. When the logs agree with the list (under 2% either way) the listed price is used. When they disagree by 2% or more, either way, every cost uses what the logs really charge: margins, Compare prices, the verdict, days of balance left, plans and Needs attention. `GroupModelPrice.listed` stays what the price list says, `charged` holds what the logs charge, and `real` is the one used, in USD. A part the list shows as free is never moved by a percentage: it comes from the logs, or its cost is unknown until they show it. The provider page shows **From your logs · last 4h** (or **as of** a time), or **Charged +X% vs list**, and its dialog shows both prices and the requests behind them (`price.window`).
- **A price that changed to its list inside the window** (not on a marketplace): when the window holds a price change and the requests since it agree with the list within 2%, the list is right and nothing calls it wrong (`charged.listedSince`): no "Charged vs list" badge, no Compare prices mark and no Needs attention item. Costs still use the window's average, which reaches the new price once the earlier requests leave the 4 hours; the badge says "From your logs" and its hover says when the price changed. A rise the list does not show is still a disagreement.
- **Listed · confirmed by N requests**, or **Listed · confirmed by test** when a price test was among them and its own charge agreed: the requests agree with the listed price within 2% (`logCheck`, with `tests` and `newestAt`). The hover says how many requests and when the newest was made. Compare prices says "listed, confirmed by its logs" only for such a price (`CompareSource.confirmed`); a marketplace cell, or one whose price changed to the list inside the 4 hours (`listedSince`), says it is the average of what your requests paid.
- **Listed only, not confirmed:** a listed price no request has checked yet (`listedOnly`). It is still used as a cost, except on a marketplace (below).
- **When the provider changes a listed price** (a model's price, or the group's multiplier, which changes every model of the group), only requests made while the new price was listed can confirm or contradict it (`sinceListing` in `derive.ts`). Older requests stay in history, Price changes and the logs. With too few since (3, or a price test), the price is "Listed only, not confirmed" again and costs use the new listed price. The hover says "The listed price changed: a sync first saw the new one on …" (`listedChangedAt`: the sync's time, since the panel may have changed it earlier). Test prices offers the cheapest unconfirmed listed price of each group, so after a multiplier change one test re-confirms only that model.
  - The change is known to lie between two syncs: the last one that saw the old price and the first one that saw the new one (`listingStarts` in `history.ts`, from the kept sync points; the BFF passes it to `assemble` as `listings`). Syncs run about every 30 minutes with `UPSTREAMS_BACKGROUND=true` (see [Background work](#background-work)) and otherwise only when someone presses Sync, so this gap can be long. A request in the gap is left out when its charge agrees with the old price (2% rule); otherwise it counts for the new one, so traffic already charged the new price before a sync noticed it still confirms it.
  - Each sync's listed price is base price × group multiplier, so a change of both that keeps the same price is no change. A sync that did not list the model passes over: the gap reaches back to the last sync that listed another price.
  - A price that goes back to an earlier value (A, then B, then A) starts again at the second A. With only one sync so far, or a trimmed history, nothing changes. Marketplaces are not affected: their list is a placeholder. Each key's check (`keyPrices`) follows the same rule.
- The newest price segment (`latestSegment`) is now used only to find price changes and draw price history.

### Which group a log counts for

Some panels write something that is not one of their groups into a log's group: a6api writes the seller channel ("Channel ID 7405", "Channel unavailable"). Such a log counts for the account's own group (New API `/api/user/self` `group`, kept on the read as `accountGroup`), or else for the panel's only group, and the label is kept as the log's channel (`labelLogs`, `labelSync` in `marketplace.ts`). This is applied when a panel is read and again whenever prices, price changes or error logs are read, so logs stored before the rule count the same way.

### Marketplaces and seller multipliers

A **marketplace** is a provider whose logs carry a seller multiplier on each request (a6api: about 8,000 seller channels, each selling a model at its own multiplier of the official price, changing often; `isMarketplace`). Nothing is a6api-only: any panel whose logs carry these fields is treated the same way.

- **Its price list is a placeholder** (a6api lists $1 / $1 for every model). A listed price nobody has paid is not used as a cost at all: the page shows **No requests yet** and the cost is unknown. One request whose log says exactly what it paid is enough to price it. Compare prices marks such a provider `marketplace` and gives it no "charged vs list" mark.
- **Seller multiplier** (`GroupModelPrice.seller`, shown under the price as "paid ×0.016 (×0.004 – ×0.024)"): the token-weighted average paid input price ÷ the token-weighted official input price over the same 4 hours, with the lowest and highest any request paid. It is worked out from the requests the price averaged (`paidRequests`), so a request left out of the price (charged on an estimate, say) is left out of it too, and "No requests yet" never has a "paid ×" beside it. The official price comes from the log (`official_input_price_micros`), else from the dashboard's catalog, else it is unknown ("×—"; the cost still works). Clicking it lists the channels that served the model: price in and out, multiplier, share of requests and of spend, newest request. The group's own multiplier (for example default ×1) is separate and unchanged. Providers whose logs carry no seller multiplier show nothing new.
- **Cache writes kept for an hour** have a price of their own on a6api (`marketplace_price_cache_write_1h_micros`; its plain cache-write price is 0, "not set"). A request's log splits its writes into 5-minute and 1-hour parts on Claude-format requests (`cache_creation_tokens_5m`, `cache_creation_tokens_1h`), and then each part is priced at its own price, and New API's own factors the same way (`cache_creation_ratio_1h`; `newApiCacheWrites`). A log that does not split them, or a part with no price set, gives no cache-write price: it is the list's moved by the input gap. a6api traffic read so far wrote no cache, so this is not yet checked against real charges.

### Keys

- Each log keeps the provider key it used (New API and One API `token_name` / `token_id`, Sub2API's API key), never the key itself. When a model's logs in a group show two or more keys, each key gets its own 4-hour price (`byKey`), shown in the same dialog as the channels. Nothing assumes one key per provider.
- **A key's price follows the group price's rules** (`keyPrices`): on a listed price that is not a marketplace, the 2% rule holds per key, so a key whose requests agree with the list (or are fewer than 3) pays the listed price; otherwise a key pays the average of what its requests paid, and a part they did not use or cannot give (cache read and write, typically) is the group's price moved by the key's own gap. An account matched to a key therefore never pays the input price for its cache tokens.
- **Each of your Sub2API's upstream accounts is matched to the provider key it uses, automatically** (`matchAccountKeys` in `keys.ts`): the same request appears in your Sub2API's usage (account, model, tokens, time; raw rows are kept 30 minutes) and in the provider's logs (key, model, tokens, time). A pair matches on the same model, equal output tokens, prompt tokens within max(8, 1%), and times within ±120 seconds. A wrong match is worse than none, so:
  - a request is looked at only once the provider's logs cover it: from 120 seconds before it started to 120 seconds after it ended, between the start of the logs read and the provider's last read (`coverage`; the BFF passes `lastSync.dataFrom`). Until then its own log may not have been read, and only other keys' logs would be there to match;
  - a provider log is matched to one request only, in later runs too (`KeyEvidence.credited`);
  - a request whose candidates carry two keys, or whose closest log is as close to another account's request, counts for neither;
  - a key needs at least 3 matched requests, 80% of the account's matched requests, and the provider's logs must show at least half of the account's requests they cover. An account whose key these logs do not show (another login at the same panel, say) stays "Key not known yet".
- The BFF compares the last 40 minutes of both logs after each read of your Sub2API and each provider sync, and keeps the evidence in `kr_upstreams_key_evidence`, so a match builds up over several reads and survives restarts.
- **My groups → Upstream accounts** shows each account's key ("key-A · matched automatically"), and the owner can choose another or hand it back to the automatic match (`PUT /portal/v1/admin/upstreams/own/accounts/:accountId/key`, body `{ upstreamId, key }`, `key: null` clears; `GET …/own/account-keys` lists both sides). A key chosen by hand is stored with the owner's other choices and always wins. Nothing is sent to Sub2API or a panel, so it works in live mode with changes off.
- An account's costs (margins, days of balance left, verdicts, plans) use its key's price when it is matched, else the group's price. A margin row's options and its cheaper alternative price each provider group the same way, so the group that serves a row is never offered as cheaper than itself.
- **The dashboard's own test keys** are named `kr-pt-<change id>-<n>` (price tests and speed tests). A sync stores their log rows once, as test rows, never as usage, so a test key is never offered as an account's key.

### Logs kept

Besides the older limits (50 per group and model, the newest 200), every usage log of the 8 hours before a provider's newest one is kept, up to 30,000 (`PRICE_LOGS_KEEP_MS`, `PRICE_LOGS_MAX`), in memory and in PostgreSQL. So every price read sees the whole 4-hour window and the 4 hours before it. A New API sync reads at most 5,000 rows (50 pages of 100): a busy panel's first sync can cover less than 4 hours, and the next syncs fill the window in. a6api, read live on 3 Dec 2026, logged about 20 requests a minute for the owner's keys, so 300 logs covered only 15 minutes.

**New API rows are told apart by `request_id`** (`newApiRowKey`), or, on a row without one, by a hash of what the row says, never by the row's `id`: some panels, such as a6api, number log rows by their position in each reply, so every new request moves every id on by one, and rows kept under those ids were written over by later syncs. An error row also adds a hash of its time, channel and message (`newApiErrorKey`), as New API writes one error row for each channel a request tried, all with its `request_id`. Rows kept before this change are read again once, by the provider's next sync, from the oldest one kept (`findOldLogs`, `retireOldLogs`); nothing is needed beyond the usual Sync.

### Price moves and alerts

- **What a move is:** one key's average price, or its seller multiplier, in one group and model, over clock-aligned 4 hours (00:00, 04:00, … UTC, at least 3 requests whose logs say what they paid), moved by 10% or more against the previous such 4 hours (`PRICE_MOVE_PCT`, `priceMove`). Each key is measured on its own (`keySeries`), so traffic shifting between keys that each pay what they paid before is never a move. The whole price's `move` is set only when its logs show one key; with several, each key's is `byKey[].move`. The provider page marks the newest move under the model's name (with the key when it is one key's), and the Price changes list records the same moves, so both give the same numbers.
- **Needs attention** gets an item for each move whose newer 4 hours began in the last day: from the pages it reads (marketplaces, providers with recorded 4-hour moves, and providers whose logs disagree with their list), else from the newest recorded move of each model and key. A rise is a warning and a cut is for information; more than three at one provider fold into one item. A price that already has an item about the same event (a charged price, or a rise or silent change within 8 hours of the move) gets no move item. So on a provider that is not a marketplace, where every change is found request by request and has its own items, a move adds an item only when nothing else says it, and only when Needs attention reads that provider's page; it does not read every provider's page, since there will be hundreds.
- **Price changes:** for a marketplace, only those 10% moves are recorded, each with its key, not every request at another seller's price, so the list does not flood (`providerLogChanges`). A move is saved once its 4 hours are over and is then shown as saved (`PriceChange.average`). Other providers keep their per-request change detection. The price history of a marketplace model steps by its 4-hour averages over all keys.

### Not built yet

- Reading a marketplace's own channel list (a6api `/api/marketplace/channels/search`) to price channels the owner's keys have not used yet.
- The provider list's "missing" count does not include a marketplace's "No requests yet" prices.
- Alerts outside the dashboard (Telegram, email).

## Which provider group each account buys from

Sub2API never shows an account's key, so **My groups → Upstream accounts** works out which provider group each account's key is in. The provider comes from the account's base URL (one of the provider's addresses, or its domain). The group comes from the first of these that knows it (`matchAccount` in `routing.ts`):

1. **What the key itself says.**
   - **Sub2API's billing snapshot:** Sub2API's own 30-minute billing check, for accounts that have it switched on ("from billing snapshot"). Accounts this dashboard makes switch it on.
   - **The group check** ("checked with its key"; asked for on 4 Dec 2026 for accounts made by hand). The dashboard asks your Sub2API `POST admin/accounts/upstream-billing-probe/group-preview` with exactly `{"account_id": <id>}`. Sub2API then calls the provider's `/v1/sub2api/billing?include=group` with the account's own stored key and answers the group's name. It stores nothing on the account, so it is a read: it needs no write switch, no plan and no change-log entry. Only providers running Sub2API can answer, so only accounts at a Sub2API provider with two or more groups are asked, and only those of type `apikey` on a Sub2API platform (others answer 400). Hover the group to see "Sub2API asked <provider> with this account's key: it is in <group>".
   - When this answer and your choice differ, this answer is used and your choice is shown under it ("You chose X, but … says Y, so that is used"). Choosing a group that differs from the group check's last answer asks the check again at once, so a key moved to another group on the provider's panel shows straight away.
   - When they agree, the group counts as yours ("chosen by you", hover: "… agrees"), so an account matched only by its domain stays trusted with changes, as any choice of yours makes it.
   - When a later check fails, or the provider suddenly gives no group name, the group an earlier check found stays in use (hover: "… so this is from an earlier one"). It is only replaced by a new answer that names a group.
2. **Your choice** ("chosen by you"), and accounts this dashboard made ("its key was made there").
3. **The key's requests in the provider's logs** ("from its key's logs"; every panel type). Once an account's key is known (matched automatically or picked with Choose, see [Keys](#keys)), its group is the group of that key's newest request. When its requests showed more than one group, the newest is used and the hover says which others it showed. The key chooser shows each key's groups next to its name, so picking a key by name is enough. When the logs disagree with your choice, your choice stays and a warning line says what the logs show. **Change group** next to the group lets you choose over the logs (or change your own choice).
   - The group is the one the panel wrote. New API logs in a group the panel does not list are counted for your account's group when prices are worked out (`labelLogs`); for a key's group that count would be a guess, so the group the panel wrote is used (`UsageLog.labelledFrom`). Marketplaces (a6api) are the exception: their logs name a seller channel there and bill your account's group.
   - When the key's newest request is in a group the last sync does not list, no group is taken from the logs (never an older one): a warning line says so, and **Choose…** stays.
4. **The panel's only group** ("only group").

Only a group the provider's last sync lists is used. A Sub2API panel can give a group an English name: the sync reads `groups/available` in English (its usual read) and once more with no language, and keeps each group's own name (`UpstreamGroup.ownName`), since the group check answers with the own name. So a translated group still matches (hover: "its untranslated name is …"). When the group check names a group the sync does not list at all (new or renamed), the group stays empty with "Sub2API says this key is in "<name>", which <provider>'s last sync doesn't list (it may be new, renamed or named differently there). Sync <provider>, or choose the group." When the provider gives no group name, or the check fails, **Choose…** stays and says why.

**How often the group check is asked** (`group-check.ts`):
- after each read of your Sub2API for a page (at most once a minute), inside the same request and with the same admin's session, at most 10 accounts, 2 at a time. Every check ends within about 5 seconds; the rest are asked after the next reads. A change's own fresh read (apply, retry, undo) asks none, so it stays quick under the change's lock;
- a found group is used for 24 hours; "no group name" waits 7 days; a failure is asked again after 1 hour, then 2, 4, … up to 24. "No group name" right after a found group counts as a failure (it is more likely a blip);
- a new base URL is asked about at once. Sub2API's `updated_at` moves with a new key, but also with every use of the account, so when it moved a found group is asked about again after 6 hours (a new key shows within that; meanwhile the last answer is shown). A moved `updated_at` never shortens a failure's back-off, so a busy account is not asked every hour;
- an account whose group comes from your choice, the billing snapshot, the panel's only group or this dashboard making it is not asked, unless an earlier check found a group for it (that one is kept fresh, whether your choice agrees or not, and even if the provider is down to one group), so a group the check named never sticks;
- answers are kept per account in `kr_upstreams_group_checks` (memory in demo mode), with the provider, the group or none, the outcome, a short reason, the time, the base URL and `updated_at` they were for, and the group an earlier check found while later ones fail. Answers for accounts that are gone are dropped;
- a 401 from your Sub2API is handled as on every read: the session is refreshed and the check sent once more; then the page asks you to sign in again. There is no other retry. A 404 without a reason (a Sub2API without the check) stops the checks for 24 hours.

Every Sub2API admin POST is also one row in Sub2API's own audit log; the body is only the account id. What was verified in the Sub2API 0.2.26 source is in `CLAUDE.md` → Verified in Sub2API 0.2.26 source.

Plans and changes still only touch accounts matched to a provider by one of its listed addresses (or chosen by you, or made here): a group found by the check or the logs does not change that.

## Stages

Work stops after each stage so the owner can look at it.

1. **Move it in, on sample data (built).** The demo's screens, routes and engines inside the console and BFF. Nothing real is contacted.
2. **Real data, read only (built, tried live).** PostgreSQL storage, provider logins encrypted with `UPSTREAMS_ENCRYPTION_KEY`, a guarded fetch (HTTPS and public addresses only), a reader for each panel type, and the owner's Sub2API read with the signed-in admin's session. Tried live with the owner (see [Before turning live mode on](#before-turning-live-mode-on)) on a Sub2API panel (apikl), two New API panels (a6api, maticai) and the owner's Sub2API. One API panels have not been tried yet.
3. **Changes, one kind at a time (built, tried live).** The address switch, on/backup/off per model, set-up, and price and speed tests, each previewed, logged and undoable (see [Changes](#changes)). Tried live with the owner on throwaway groups (see [Trials](#trials)), on Sub2API and New API panels. Not tried live yet: One API panels, Undo refusing after a hand change (Trial 1 step 4), and routing in an OpenAI group (Trial 2 step 7).
4. **Runs by itself (built, current).** With `UPSTREAMS_BACKGROUND=true`: provider syncs about every 30 minutes, free quick address tests every 6 hours, clean-up of old data, and, with a scoped, read-only admin key (`SUB2API_ADMIN_API_KEY`), your Sub2API's traffic and errors read every minute (see [Background work](#background-work)). The syncs keep browser sign-ins renewed, so they never reach the panel's 30-day limit. It never makes a change or runs a paid test. Off by default. The syncs and quick address tests ran live for a day. Not tried live yet: the every-minute read with the read-only admin key (none made yet), and two BFFs sharing the runner lock on one database. No alerts outside the dashboard.

## Live mode

With `UPSTREAMS_MODE=live` the dashboard shows the owner's real providers and Sub2API. Nothing from the sample data is loaded. Changes reach them only with `ENABLE_UPSTREAM_WRITES=true` too (see [Changes](#changes)); with it off, live mode only reads.

**What it reads**
- **Providers:** each panel, through the guarded fetch, when the owner adds it, presses Sync, or presses Test connection, and every 30 minutes with `UPSTREAMS_BACKGROUND=true` (see [Background work](#background-work)). Logs are read only from the newest one already stored, at most 8 days back.
- **Your Sub2API:** read with the signed-in admin's own session, when a page needs it and the last read is more than a minute old. With `UPSTREAMS_BACKGROUND=true` and `SUB2API_ADMIN_API_KEY`, its traffic and failures (`admin/usage` and the two `admin/ops` error lists) are also read every minute with that key, whether or not anyone has the page open; groups, accounts, prices and the rest are still read only with the admin's session. Both readers add to the same store and never count a request twice. Only new traffic is read each time and kept in the rolling store: 10-minute totals for 7 days, the last half hour request by request, and failures one by one for 7 days. Health percentiles from the totals are within about 3%. The first read stops at 20,000 requests; the page then shows a note saying from when requests are counted.
- **Who serves each model** comes from Sub2API itself: its Model Routing rules, the accounts' model lists, and paused (or expired) accounts. A model covered by a `prefix*` rule shows it; a rule for the model alone is written over it, with a warning. A composite route decides by itself, and choices for it are made in Sub2API.
- **Your Sub2API** (one fact on the My groups strip): its version, its run mode (standard or simple) and whether session binding is on, read from `settings/public`, `auth/me` and `admin/settings` at most every 10 minutes. Only those three fields are kept.
- **Which group a hand-made account's key is in** (Sub2API providers): after each read, the dashboard asks your Sub2API's group check about at most 10 accounts. It is a read, so it works with `ENABLE_UPSTREAM_WRITES` off (see [Which provider group each account buys from](#which-provider-group-each-account-buys-from)).

**What it refuses while `ENABLE_UPSTREAM_WRITES` is off**
- Every change answers 403 `UPSTREAM_WRITES_OFF`, checked before its body is read: apply, retry, undo, clean-up, price tests and the model-request speed test. Previews, the log, Check again, the price-test plan and the quick speed test still work.
- The console switches off Test prices, Switch address, Save in the provider chooser, Set up, Test speed → Model request and Undo, each with its reason.
- The provider form accepts public HTTPS addresses only (400 `ADDRESS_NOT_PUBLIC`).
- A saved login is sent only to the panel address it was saved for. If the address changes, the password or token must be typed again (400 `SECRET_REQUIRED`).
- After a panel refuses a login, the dashboard does not sign in to it again by itself until a new password or token is saved or Test connection is pressed.
- New API and One API panels can be read with an access token only; password sign-in for them is not built yet. Sub2API panels with a captcha or a two-step code turned on cannot be signed in to with a password; use Connect instead (see [Captcha-protected panels](#captcha-protected-panels)).

**What the page shows about Sub2API**
- A banner when Sub2API answers 423: the compliance notice must be accepted first.
- A note when Sub2API gives no failed requests: it keeps them only while ops monitoring is on.
- "read <time>" on each page, from when your Sub2API was last read.
- API addresses are timed from the BFF's host, which matches what Sub2API sees only when both run on the same host.

### Before turning live mode on

The owner does these, not an agent:

1. **Generate `UPSTREAMS_ENCRYPTION_KEY`** (for example `openssl rand -base64 48`), put it in `deploy/.env` (or the root `.env` locally), and **back it up** somewhere safe. Losing it means typing every provider login again. To change it later, move the old value to `UPSTREAMS_ENCRYPTION_KEY_PREVIOUS`.
2. **Check the database:** `UPSTREAMS_DATABASE_URL`, or one of the support, Playground or analytics databases, is set and reachable. The tables are made on first use.
3. **On your Sub2API:** turn **ops monitoring** on (failed requests are kept only while it is on), and accept the **compliance notice** as the admin who will use the dashboard (every admin read answers 423 until then).
4. Set `UPSTREAMS_ENABLED=true` and `UPSTREAMS_MODE=live`, keep `ENABLE_UPSTREAM_WRITES=false`, and restart the BFF.
5. **Type each provider's login into the page yourself.** Prefer access tokens for New API and One API. For Sub2API panels with a captcha, use Connect (below).
6. Turn changes on only for the [trials](#trials), one kind and one panel type at a time.
7. Optional, once the above works: let it [run by itself](#background-work).

## Background work

Stage 4. With `UPSTREAMS_BACKGROUND=true` (live mode with the dashboard on), the dashboard does its routine work without anyone having the page open. It is off by default.

**Turning it on**
1. Optional, for the every-minute read of your Sub2API: in your Sub2API's admin settings, create a **scoped, read-only admin key** (it starts with `adm_sc_`). Check that it can read `admin/usage` and `admin/ops/*`, and that its admin has accepted the compliance notice (otherwise every read answers 423). Put it in `deploy/.env` as `SUB2API_ADMIN_API_KEY=adm_sc_...`. Without a key, everything else still runs and your Sub2API is read only while an admin has the dashboard open.
2. Set `UPSTREAMS_BACKGROUND=true` and restart the BFF. The **Live** pill then says what runs by itself.

**What runs, and how often**
- **Provider syncs:** each provider about 30 minutes after its last sync (plus a stagger of up to 3 minutes, so they do not all run together), 2 at a time, one after another, so hundreds fit in 30 minutes. A sync is the same as pressing Sync: prices, balance, the provider's own error log, price changes, settling test charges, renewing a browser sign-in, and the icon once a week. Pressing Sync pushes the next background one back; pressing it while a background sync of that provider runs waits for that one instead of reading the panel twice. Background syncs do not show the "syncing" spinner. A provider whose login was refused, or whose browser sign-in needs Connect, is not synced until that is fixed, and its last sync result is left as it was.
- **Your Sub2API** (only with `SUB2API_ADMIN_API_KEY`): its traffic and failures every minute, from where the last read stopped. After the key is refused (401, 403 on requests, or 423) it waits 10 minutes before trying again. A failure list the key may not read (ops monitoring off, or a key not allowed to read it) is skipped and said on the page; requests are still counted. A signed-in page still reads groups, accounts and prices with the admin's session.
- **Free quick address tests:** each provider's addresses every 6 hours, 1 provider at a time, and at once when an address is added. A provider whose paid model speed test is less than 7 days old is left alone, so that result is not replaced. Nothing switches an address by itself: that stays a change you preview and apply.
- **Clean-up:** every 6 hours (timed from the last one, so a restart does not run it again early), and at the earliest 10 minutes after a server takes the work on. It keeps your Sub2API's traffic for 7 days (also when nobody reads it), providers' error logs for 8 days, test logs to the newest 50 per group and model and 5,000 per provider (always every one of the last 8 days), price changes for 365 days, test spend settled in full for 90 days, and Connect tickets until 1 hour after they expire. It never touches the last good sync, the sync points, the change log, or test spend that is reserved or still pending.

**What it never does:** make a change, run a paid price or speed test, make a key, press Test connection, sign in to a panel whose login was refused, hold one provider's lock while it works on another, or send anything but those three GETs to your Sub2API. No alerts outside the dashboard.

**Where the page shows it**
- **Live pill:** whether it is on, and whether your Sub2API is read in the background.
- **My groups → Your Sub2API** (the fact's helper): "Read in the background every minute, last at 14:02", or since when it fails and why, or a failure list the key could not read.
- **Needs attention:** one item when background reading of your Sub2API fails, or when no server has run the work for over 5 minutes.
- **A provider's Last sync** fact: when the next background sync is due, or why it is not synced in the background. The list shows the same as a tooltip.
- **API addresses** tab: when the next quick test is due, or until when a paid result is kept.

**One server at a time.** Only the BFF holding a PostgreSQL lock does the work (`pg_try_advisory_lock(741029125)`, on a connection of its own outside the 4 page connections, so the dashboard uses 5). A rolling deploy or a second BFF on the same database therefore never runs it twice: another BFF takes over at its next minute when the first stops or loses its connection. The runner writes a heartbeat each minute; the page reports the work stalled after 5 minutes without one. If the server running the work has no `SUB2API_ADMIN_API_KEY` while the one serving the page has, the page says the runner does not read your Sub2API rather than showing an old reading as fine.

**Starting and stopping.** Nothing starts in `createApp` or in tests: only the BFF's `index.ts` starts it, 30 seconds after the start, then every minute, on timers that never keep the process alive. `/readyz` does not depend on it. On shutdown it starts nothing new, cancels the read of your Sub2API, waits at most 5 seconds, and gives the lock up. A provider sync still running then is cut off, and the next one reads that provider again.

**Logs** use the scope `upstreams-background` with only these fields: `job`, `upstreamId`, `outcome`, `status`, `errorCode`, `durationMs` and `counts`; never a provider's message, an address, a header, an error object or the key. A line each hour gives the counts (synced, failed, skipped, addresses tested, rows cleared out); a warning comes only when something changes (reading your Sub2API starts failing or works again, the lock is taken or lost). Storage failures are logged as elsewhere, at most once every 5 seconds.

**Known limits** (the same with or without the background read): a request that shows up in `admin/usage` more than 15 minutes after it was made is missed; after a first read cut short at 20,000 requests, older rows are dropped, not counted twice; and a clock difference of more than 15 minutes between the BFF and your Sub2API can miss requests.

## Changes

Stage 3 makes four kinds of change from the dashboard. Each is **previewed** (every request in order, what it reads before and checks after, warnings, and each model's cost and margin before and after), **logged** in My groups → Change log with each step's result, and can be **undone**. Nothing is sent in live mode unless `ENABLE_UPSTREAM_WRITES=true`, and then only the kinds and panel types switched on.

**A cost that is not known yet is never left out quietly** (6 Dec 2026). When a provider serving a model has no known cost for it (a marketplace before any request, a price nobody listed, or a price of the other kind, per token for a per-call model), or some of its traffic goes through accounts with no known provider, its blended cost would leave that part out. Then no cost or margin is shown: the set-up dialog's Today and After the set-up columns, every change, undo and retry preview, the change log, My groups, the provider page's verdict and Compare prices say "a6api's cost not known yet" (or "Cost of accounts with no known provider not known yet") and keep who serves it. A new account made by a set-up counts at its equal share, so its provider is named when its price is unknown. Such a row is left out of a group's margin range and of Needs attention's "sells below cost". The engine is `unknownCostOf` in `margins.ts`; `ChangeEffect` and the verdict's `now` carry `unknownCost` and `unknownShare`.

### What each kind sends

Paths on your Sub2API are under `/api/v1/`, always with the signed-in admin's own session.

- **Address switch** (`accounts_route`): points up to 20 accounts at another of their provider's listed API addresses, keeping each account's path. One `POST admin/accounts/bulk-update` per account with exactly one account id and one credential key (`base_url`), so the key, model list and every other setting stay. An account matched to its provider only by its domain is not moved ("Add <host> to <provider> first"). Sub2API forgets the provider group its billing check last read for that account until its next check; the dashboard keeps showing the last one it knew meanwhile (in memory, so not across a restart). Allowed in simple mode.
- **On, backup or off per model** (`model_routing`):
  - **On** writes the group's own Model Routing rule for the model (`PUT admin/groups/:id` with exactly `model_routing` and `model_routing_enabled`: the whole map as read just before, with only this change's keys set or deleted; `{}` when it empties, never `null`, never an empty list). The listed accounts are used **first while they have room**; the group's other accounts that serve the model take the **overflow and outages**. Turning the rule on in a group where Model Routing was off puts its other rules into force too, and the preview says so.
  - **Model Routing works in Claude groups only** (Sub2API 0.2.26's OpenAI groups never read it). In other groups On and Off work through the accounts' model lists, Backup is not offered, and an existing rule there shows as "ignored by Sub2API 0.2.26".
  - **Backup** is a provider that is not in the rule but still serves the model: used when every provider that is on is full or unavailable.
  - **Off** takes the model out of an account's model list (`bulk-update` with `model_mapping`), only for an account in this one group (an account in two groups gets a warning instead). An empty list means every model, so it is written out in full only once "Write this account's model list out in full" is ticked; a list that allows the model only through a `prefix*` entry, and an OpenAI passthrough account, are refused; an account whose last model goes is paused instead.
  - **Putting a model back** in an account's list happens without asking only when this dashboard took it out; otherwise the preview offers "Add <model> to <account>'s model list".
  - A provider group switched on or to backup with no account in the group gets a set-up inside the same change.
- **Set-up** (`setup`, "Use in my groups"), in this order:
  1. a key on the provider, `kr-<group>-<change id>`, in the chosen provider group, with no spending limit and no expiry (Sub2API panels: `POST keys` with an `Idempotency-Key`; New API: `POST /api/token/`, read back from the key list by its name and revealed when masked; One API: `POST /api/token/`, which has no groups);
  2. a check of the key (Sub2API: its group id, then `/v1/sub2api/billing` with the key; New API: its group);
  3. the account on your Sub2API (`POST admin/accounts` with an `Idempotency-Key`), named `<provider>-<group>-<your group>-<6 characters>`, in your group only, serving the chosen models, at the provider's preferred listed address, with the priority, concurrency and load factor copied from the accounts serving those models there (none to copy from: priority 1, concurrency 10). It is **born expired** (`expires_at: 1` with auto-pause), because Sub2API has no way to create an account paused: it takes no traffic until the end. Sub2API's 30-minute billing check is on for accounts at Sub2API providers, off for others; its group sync is off;
  4. the account paused as well (a second guard);
  5. the group's Model Routing, one write carrying every chosen model (Claude groups): `main` sends the models to the new account first, `backup` keeps today's providers first;
  6. the birth expiry cleared (`PUT admin/accounts/:id` with `{"expires_at":0}` only);
  7. the account switched on, last.
  The step notes record what Sub2API read back at each point ("read back: in kr-trial, expired, paused", then "schedulable, no expiry"). Refused in simple mode. On an OpenAI group, Sub2API itself sends one paid test request through a new API-key account; the preview warns.
- **Price tests and the model speed test** (`price_test`): see [Price tests](#price-tests).

### How a change is sent

- **The preview's hash.** `POST own/plan` answers the preview with a hash. Apply sends the request, that hash and a token made for the click (`POST own/apply {request, planHash, clientToken}`). Under the lock the server reads your Sub2API's groups and accounts again, works the plan out again and compares: anything different answers 409 `PLAN_CHANGED` and nothing is sent; the console shows the new preview. The same click sent twice starts one change.
- **One change at a time** for the whole dashboard (apply, retry, Check again, undo, clean-up and tests): another one answers 409 `CHANGE_RUNNING`, naming who started the running one and when. Reading the log never refuses a change: it takes the lock only to recover a change a restart left running, and a change started meanwhile waits for it. The providers a run touches on a panel are held as a sync holds them, by apply, tests, retry, undo, clean-up, Check again and the provider's Check again alike; one still syncing after 5 seconds answers 409 `PROVIDER_BUSY` before anything is sent.
- **Step by step.** Just before each step its object is read again and compared by value: already as planned counts as done with nothing sent; something else stops the change with what differs. Each step is recorded as sent before its request goes out, sent **once**, never retried automatically, and read back after. A change stops at the first step that is not done, and starts no new step 60 seconds after its first one. Ids made by a step come only from its reply and are sent as JSON integers.
- **Add first, take away last.** New keys and accounts first, then models added, then the routing, then new accounts switched on, and only then what is taken away (models out of lists, accounts paused). A change that would leave a model with nothing serving it in a group is blocked ("This would leave <model> with nothing serving it"), and the accounts that will serve it are read again right before the first step that takes something away.
- **How long it takes:** usually a few seconds; at worst about 2 minutes for a switch, a routing change or a set-up, and about 3 for a test. The console waits 150 seconds (240 for tests); past that, or if the connection drops, it shows "Result not known yet: checking…" and finds the change again by the click's token (`GET own/log?client=<token>`), or says "It did not start. Nothing was sent."
- **Simple mode.** When your Sub2API runs in simple mode (from `auth/me`, or a group read without its routing), groups do not limit which accounts serve customers, so set-up, Off, pausing, putting models back and routing are refused: "Your Sub2API runs in simple mode: groups do not limit which accounts serve customers." Address switches and tests are still allowed.

### When a reply is lost, and what each state offers

- **Classified by Sub2API's word, not its number:** a refusal by middleware (sign-in expired, compliance, rate limit) means the request never ran: the step is "not sent". A timeout, a 5xx, an unreadable reply or a 404 without a known reason means the outcome is not known, and the object is read back: a create by its exact name (one match passing every check is done; one failing a check is kept so Clean up can delete it; none counts as "not found yet" until 60 seconds after it was sent).
- **States in the log:** Applied (Undo); **Nothing changed** (every failure was a definite refusal or not sent: Try again, from a fresh preview); **Stopped** part-way (Retry from step N with the same requests and the same Idempotency-Keys, or Clean up); **Needs a check** (a result is not known: Check again, then Retry or Clean up); Undoing; Undone or Cleaned up; **Undo stopped** (Retry undo); Paid (a test). Stopped, not known and undo-stopped changes, and temporary keys left over, are listed in Needs attention.
- **Not needed:** a step on a key or account that was never made (the change stopped before its create, or the create was refused) is "Not needed: this key was never made." (or account), never a failure, and offers no Check again or Clean up. A test's delete of such a key is not sent at all. Entries logged before this show the same way.
- **Check again** (`POST own/log/:id/check`) only reads, so it works with changes off. A step first sent more than a day ago is looked for by its name before Retry sends it again.
- **Your Sub2API's 401** is recorded as not sent, then the console signs in again as on any page. **A provider's 401** renews that panel's sign-in and records "not sent; press Retry"; it never signs the admin out.
- **At shutdown** the BFF starts no new step (a step whose reads were under way when shutdown began is not sent either) and records the step in flight as soon as its write returns; anything cut off shows as interrupted after the restart, and Check again finds out what happened. A change the restart caught between two steps says so ("The server restarted before step N was sent") and offers Retry and Clean up.
- **Retry, Undo and Check again by another admin** are found again by that admin's own click after a lost reply; the change keeps who made it.

### Undo and Clean up

- `POST own/log/:id/undo/plan` previews the reverse steps, each as "now X → after undo Y", with the cost effects; `POST own/log/:id/undo {planHash, clientToken}` sends them under the same lock. Undo writes back only this change's fields.
- **Refused when a value moved:** if something this change set was changed since (in Sub2API by hand, say), Undo answers 409 `UNDO_REFUSED` and lists each field as set by this change and now. Change it back in Sub2API, or undo the later change first.
- **Blocked by a later change** to the same thing (the same routing key, the same account, or who serves the same model in the same group through a model list): "Undo "<later change>" first", linked. Changing model B never blocks undoing model A.
- **Never leaves a model with nothing serving it unasked:** when nothing else would serve a model in a group once the undo ran (an account paused by hand meanwhile, say), the preview says so and asks "Undo anyway" (or "Clean up anyway"); otherwise the accounts that keep serving it are read again right before the step that takes it away, and the undo stops there if none does.
- **An Off that wrote an empty model list out in full** is undone by putting the empty list (every model) back, only while the list reads exactly as that change wrote it.
- **Model Routing stays on** in a group when rules were added or changed since this change turned it on.
- **A set-up's undo** pauses the account, takes it out of the routing it wrote, deletes it, then deletes the key, each step naming the account and key by their real names (never `{changeId6}`). It refuses while another routing rule names the account, and asks "Delete it anyway" when the account was changed in Sub2API since it was made.
- **Clean up** reverses only what a stopped or not-known change made, after looking again by name for every create that was ever sent, so something that appeared late is not left behind. For a test, Clean up deletes a temporary key left over, and one whose create reply was lost and that appeared later. An account Sub2API made outside its group (the group was deleted meanwhile) is paused and deleted in the groups it is in now, proved this change's by its name, platform, address and notes.

### Price tests

- **Limits** (editable in Settings): at most $5 a test (default $0.50), $2 per provider a day and $10 a day in all (UTC days). At apply, the test's limit is the smallest of its limit and the two budgets left. It is held while the test runs; afterwards today's budget books only what the panel shows it charged. A limit too small for the first request answers 409 `BUDGET_EXCEEDED`.
- **What a test was charged** (the owner's rule, 5 Dec 2026): only what the panel shows, never an estimate, a key's spending cap or the run's limit, in the result, the change log or the budget. Each key's charge is its log rows when every request that may have been charged has one, else the key's own used counter when it shows more than the rows and only one request still waits for its row (a counter lags as the rows do, so a counter that shows nothing more says nothing), else **not known yet**: only what is known counts, and the result says "Not known yet" with why (the key's cap is shown only as a limit). A refused request, or one never sent, costs nothing. Each later sync fills a charge not known yet in from the panel's rows of that key, for 7 days (`test-spend.ts`); the result, its log line and the budget follow. After 7 days a charge still not known is closed as "Not known: the panel's logs no longer show it": it keeps what the panel showed (never less than was booked), adds nothing, and is no longer looked for. A hold left by a restart is released when the next change starts; when the run's result was already kept, the budget books what it says.
- **One run** covers at most 3 provider groups and 12 requests, and about 60 seconds ("Testing the first N; run again for the rest"). The preview (`POST :id/probe/plan`) shows the steps, the estimate, "about N s" and the budget left; `POST :id/probe` sends exactly the plan shown.
- **Steps:** a temporary key `kr-pt-<change id>-<n>` per provider group, with a spending cap (its share of what is left of the limit: a hard limit on the panel, never counted as spent) and an expiry (Sub2API: 1 day; New API and One API: 2 hours), checked before any request (a Sub2API key showing no quota is deleted at once); the requests one at a time, streamed as real clients send them, each with `max_tokens`, waiting at most 20 s for the first byte and 60 s in all. A key's requests stop before the next could pass its cap, after a request gets no reply, or 75 seconds after the run's first, and from then on no new key is made; a model the panel refuses has its other requests skipped (in a speed test, an address that answers with an error is skipped instead, and the other addresses are still timed). A stream that ends without its closing event counts as finished when the reply said it stopped. A host that could not be found or refused the connection counts as not sent. Then the panel's logs are read (every 3 seconds, at most 18), also after an early stop, for every key that sent a request, with each key's own counter; then the key is deleted, always. A key that cannot be deleted is listed as **left over**, with a Clean up that only deletes it. The rows found are kept as test rows; no row is ever made up.
- **Not served there:** a test request refused because the provider group does not serve the model (a 400, 404 or 503 with Sub2API's "not supported by any configured account in this group", or New API's and One API's "No available channel", `model_not_found` (in the words or the reply's `error.code`) or "无可用渠道"; the patterns are in `not-served.ts`. Sub2API's 503 "No available accounts" is not one: it also comes when every account is only rate limited or busy for a while) is remembered per provider, group and model, with the date and the panel's words, on the provider's record (`notServed`, in its jsonb data, so no new column). Test prices then shows it greyed out with why and when, never ticked or counted; it is not offered for the speed test, as a source in Compare prices, the chooser or a set-up, or as a cheaper alternative, and it is not a missing price. It clears when a later sync reads a request served there, when the panel's price list for it changes, when a later test request for it is answered, or after 7 days.
- **Marketplaces:** each result says it is one seller channel's price, not the provider's.
- **Fresh text and rounding** (7 Dec 2026, after maticai): each test prompt starts with its own line, `Test <change id>-<key step>-<n>.`, so a provider’s prompt cache cannot bill it at a cache price. When an earlier test row was billed from the cache and the prices still cannot be told apart, the result says so and that the next test sends fresh text. With the panel’s smallest charge step known (New API and One API), a misfit that rounding explains is put down to rounding instead of "may have changed", with only the misfit the rows show (no worst-case figure; `derive.ts`).
- **Tokens billed far beyond the request** (asked for on 6 Dec 2026, after a6api billed 16,044 input and 6,916 output tokens for a request of about 1,200 with `max_tokens` 60): each tested model's result, and its line in the change log, says so with the panel's own numbers, for example "Seller 2110 (Channel ID 7367) billed 16,044 input tokens for a request of about 1,200, and 6,916 output tokens where the request allowed 60. It did not stop at the length limit." Input in all (plain, cache read and cache write) is flagged at twice the request's size and 1,000 tokens more; output above `max_tokens` + 3. On New API and One API a row is paired with its request by model, time and tokens, which can be a guess; then the row is held to the largest of the model's requests ("where no request had more than about 1,200"), so an honest panel is never flagged by a wrong pairing. A thinking model's thinking is not held to `max_tokens` when the reply said how much it was; when it showed thinking but not how much, the line says the limit may not cover its thinking instead of saying it did not stop (`billedTokens` in `probe-live.ts`).
- **Model speed test** (`POST :id/routes/test/plan`, then `POST :id/routes/test` with `mode: 'model'`, the hash and a click token): the same key, cap and budgets, then 3 streamed requests with `max_tokens: 1` to each listed API address, timed to the first byte. The free quick speed test sends no key and is not a change.

### Deleting a provider

`DELETE :id` answers 409 `PROVIDER_IN_USE`, with the list, while a key or account a change made there still exists, a temporary key is left over, or a change naming the provider can still be undone. Clean those up first (the change log filtered to the provider), or, if you removed them by hand, press **Check again** (`POST :id/made/check`): each is read again and the gone ones are forgotten. A key counts as gone only when the panel says so (New API and One API: "not found"; a busy or refused read keeps it), and a set-up's key stays after its account was deleted by hand until the key itself is gone. A change everything of which was deleted by hand is marked finished ("Nothing was left to undo"). There is no "remove anyway". After the delete, the provider's change-log entries stay, marked as not undoable.

## Trials

Each kind is tried with the owner, one at a time, on throwaway things only, before it is used for real.

**Before any trial (once):**
1. Stage 2 works in live mode (read only) with your own logins.
2. On **My groups**, the **Your Sub2API** fact shows your version (these facts are for 0.2.26), the run mode (must be "standard"; if it says "simple", stop) and session binding (either is fine). The compliance notice is accepted.
3. On your Sub2API and the trial panel:
   1. Make a throwaway **Claude** group, for example `kr-trial`, with no customers. Give it a price for one Claude model, so the dashboard knows it sells that model.
   2. On the **Sub2API trial panel**, make two keys in **two different provider groups** (or use a second provider for the second key, and add it to the allow-list too).
   3. Make two throwaway accounts on your Sub2API, **only in `kr-trial`**, one per key. Set each base URL to exactly one of the addresses on that provider's API addresses tab. Give account 2 a model list of two models (for the Off trial).
   4. In **My groups → Upstream accounts**, each account must show its provider and provider group; if it says unknown, set it there.
   5. Make your own test API key bound to `kr-trial`.
   6. Note the group id, both account ids, and each provider's id (the end of its page address).
4. Two trial providers with **$1-2 of balance each**: the Sub2API panel above and a **New API panel**. For New API, make a personal access token with `profile:read usage:read api_key:read api_key:write api_key:reveal` and paste it into the dashboard yourself.
5. In `.env`, then restart the BFF and sign in yourself:
   ```
   UPSTREAMS_MODE=live
   ENABLE_UPSTREAM_WRITES=true
   UPSTREAMS_WRITE_ALLOW=group:<id>,account:<id1>,account:<id2>,provider:<sub2api panel id>,provider:<new api id>
   UPSTREAMS_WRITE_KINDS=accounts_route
   UPSTREAMS_WRITE_PLATFORMS=sub2api
   ```

**Trial 1, address switch** (needs a trial provider with two API addresses; with only one, skip it and leave `accounts_route` out):
1. Run Test speed on its API addresses tab.
2. Switch account 1 to the other address. In Sub2API: the base URL changed; the key and model list are still there.
3. Press Undo: it goes back.
4. Switch account 1 again, change its base URL **by hand in Sub2API**, then press Undo on that switch: it must **refuse and show both values**. Put the URL back by hand.

**Trial 2, on/backup/off** (add `model_routing` to `UPSTREAMS_WRITE_KINDS`):
1. For the model `kr-trial` sells, set account 1's provider group **On** and account 2's **Backup**.
2. In Sub2API's group page, **look only** (pressing Save in its group editor puts the old routing back): Model Routing shows that model → account 1, and no other rule changed.
3. Send one request with your `kr-trial` key from the console Playground: Sub2API's usage page shows account 1.
4. Undo: the rule is gone.
5. **Off:** set account 2's provider group Off for one of its two models. In Sub2API only that model left account 2's list; its error and pause rules are unchanged. Undo: the list is exactly as before.
6. Clear account 2's model list in Sub2API (empty means every model), then set Off again: the preview asks to write the list out in full. Tick it; the written list equals the preview. Undo: the list is empty again.
7. Optional: in a throwaway **OpenAI** group, add a routing rule by hand and send one request, to check that Sub2API ignores it there.

**Trial 3, set-up on the Sub2API panel** (add `setup`):
1. Use in my groups → `kr-trial`, start "first choice". Check the preview, then Set up.
2. On the panel: a key `kr-kr-trial-…` in the chosen group.
3. In the change log entry: every request; steps 3-4 say "read back: expired, paused"; the last says "read back: in kr-trial, schedulable, no expiry". In Sub2API the account matches. **This confirms the born-expired account.**
4. Sub2API's usage page shows no request on the new account before the last step's time.
5. Undo: the account is gone from Sub2API, the key from the panel.

**Trial 4, price test and speed test on the Sub2API panel** (add `price_test`):
1. Test one missing price with a $0.20 limit.
2. Check the result; the panel's logs show the requests under `kr-pt-…`; the key is gone afterwards; today's budget went down.
3. Run one model speed test the same way.

**Trials 3b and 4b, on the New API panel** (add `newapi` to `UPSTREAMS_WRITE_PLATFORMS`): repeat Trials 3 and 4 with the New API provider.

**After all pass:** widen or remove `UPSTREAMS_WRITE_ALLOW`; keep `UPSTREAMS_WRITE_KINDS` and `UPSTREAMS_WRITE_PLATFORMS` set to what was tried. One API stays off until it is tried the same way.

**Tried live (December 2026):** Stage 2 read only, then the trials on the Sub2API panel and on New API panels (a6api included): the address switch, on/backup/off, set-up with its undo (Trials 3 and 3b), and price and speed tests (Trials 4 and 4b, with New API keys made, read back and deleted with an access token). Background syncs and quick address tests then ran for a day.

**Not tried live yet:**
- One API panels: sync, keys, set-up and price tests. Keep `oneapi` out of `UPSTREAMS_WRITE_PLATFORMS` until they are.
- The read-only admin key (`SUB2API_ADMIN_API_KEY`): check it can only read, and that the every-minute read fills Health and Errors.
- Undo refusing after a hand change (Trial 1 step 4).
- Routing in an OpenAI group (Trial 2 step 7, optional).
- Two BFFs on one database: only one takes the background work (the runner lock).

**Not recorded from the trials, so still to confirm:** the `base_url` path convention of each panel type; `used_quota` on a New API key; whether providers' proxies keep `X-Client-Request-ID` and how fast log rows appear; whether newer OpenAI models accept `max_tokens` on `/v1/chat/completions`; whether a `<platform>-default` group exists on your Sub2API; the field names of `upstream-billing-rates`; how fast a deleted panel key stops working on every node; whether the console is behind Cloudflare (a request is cut at about 100 seconds; the click-token recovery covers it either way).

## Captcha-protected panels

Many panels guard password sign-in with a captcha (Cloudflare Turnstile, Tencent or Aliyun) or a two-step code, so the server cannot sign in by itself. Sign in by hand once instead.

**New API and One API: paste an access token.** Sign in to the panel in your browser, make a token there, and paste it into the provider's sign-in as **Access token**. The captcha guards only the sign-in page, never the token.
- **New API, newer versions (`nap_` tokens):** Security page → Access tokens → Create. Give it `profile:read` and `usage:read` for reading, plus `api_key:read`, `api_key:write` and `api_key:reveal` for set-ups, price tests and speed tests (they make, read back and delete keys), and a long expiry, or none. No user ID is needed.
- **New API, older versions:** Personal settings → Security settings → System access token → Generate, and copy the user ID shown on the same page. Pressing Generate again later stops the old token at once.
- **One API:** Personal settings → Generate system token. Stock One API has no captcha on sign-in, so email and password work there too.

**Sub2API: Connect with the browser extension.** Sub2API has no personal token, so the console takes over a sign-in you make in Chrome or Brave. Live mode only (demo mode answers 409 `CONNECT_LIVE_ONLY`).
1. Install **kineticRouter Connect** once: `extensions/provider-connect/README.md` has the steps (Load unpacked; no build).
2. On the provider, choose **Sign in through your browser** as its sign-in and save (**Add, then connect** for a new provider), then press **Connect**. The panel's sign-in page opens in a new tab.
3. Sign in there, click the extension's toolbar button, then **Send this sign-in to kineticRouter**. The tab closes and the provider shows **Connected as …**.

The console swaps that sign-in at once for a new pair the browser never saw, keeps it encrypted, and renews it before it runs out. It never signs out of the panel. The extension reads only the tab you click on, only on the panel you pressed Connect for, and keeps no token. After a successful Connect the provider syncs by itself.

**Where it works.** The extension answers only on `http://localhost:5174` (development) and `https://console.kineticrouter.com` (production). In development open the console at exactly `http://localhost:5174`, not `127.0.0.1:5174`. `PORTAL_ORIGIN` must be the console's own address: the capture link in each ticket is built from it, and the extension refuses a ticket whose link points anywhere other than the page that sent it. In production, `https://console.kineticrouter.com` must pass `/portal/v1/upstreams-connect/` to the BFF like the other `/portal` paths. Connect works while changes are switched off: it only signs in, and changes no setting on the panel or on your Sub2API.

**If sending fails.** A wrong tab, a missing sign-in or too many tries can be fixed and sent again. Once the console has started taking a sign-in over, the ticket is used up, so any later failure means pressing **Connect** again in the dashboard. The console answers a capture within 20 seconds (the extension waits 25, below Chrome's 30-second limit for an extension's request); if the extension still says it got no answer, check the provider's page before trying again, since the sign-in may have arrived.

**A firewall in front of a panel.** Only the panel's own refusal ends a sign-in. A 401 or 403 web page from a firewall or proxy in front of it (nginx, Tengine, a cloud WAF), or Cloudflare's block or rate-limit page, means the panel never saw the request: the sign-in is kept and the next sync tries again. The same goes for New API tokens: only `/api/user/self` (or New API's own token codes) can mark a token refused; a panel that hides its price list from customers answers `/api/pricing` with 403, which the provider's page names as such.

**What ends a browser sign-in.** The provider then asks you to connect again, and the console stops calling that panel until you do:
- changing or resetting the panel password, binding an email, or unlinking a sign-in method on the panel;
- **Sign out everywhere** (revoke all sessions) on the panel;
- the panel's **Log out**, pressed in that tab before sending (after sending it is harmless; closing the tab is enough);
- the provider disabling the account or clearing its sign-in store;
- **session binding** turned on at the provider (off by default, and customers cannot see it): the panel ends the sign-in the first time the server uses it, so such a panel cannot be connected this way. Ask the provider to turn it off for your account, or sign in with the email and password if the panel has no captcha;
- changing the provider's panel address in the dashboard: the sign-in is kept only for the address it was made on;
- about 30 days without a sync (syncs keep renewing it, and with `UPSTREAMS_BACKGROUND=true` they run every 30 minutes; with it off, press Sync on such a provider at least once a month).

## Safety rules

- **Secrets never leave the server.** Provider passwords, tokens and keys are never sent to the browser or written to logs, and in live mode they are stored encrypted. A saved login is only ever sent to the panel address it was saved for. No agent types, reads or stores a password, token or key.
- **Outside requests are guarded.** Every request to a provider goes through `safe-fetch.ts`: HTTPS only, public addresses only (checked again after every DNS lookup and redirect), a time limit and a size limit on every reply, and no redirects for requests that carry a login. A provider's 401 never signs the admin out.
- **No change without preview and undo.** Anything that changes the owner's Sub2API or a provider's panel shows its requests first, is applied only as previewed (the preview's hash), is recorded in **My groups → Change log** step by step, and can be undone or cleaned up.
- **Writes are off by default.** A real change needs both `UPSTREAMS_MODE=live` and `ENABLE_UPSTREAM_WRITES=true`, then the kind (`UPSTREAMS_WRITE_KINDS`), the panel type (`UPSTREAMS_WRITE_PLATFORMS`) and, in trial mode, the allow-list (`UPSTREAMS_WRITE_ALLOW`). Demo mode and every test run on sample stand-ins.
- **One attempt per step.** Every write is sent once and never retried automatically; an outcome that is not known is read back, and only the owner's Retry sends it again (with the same Idempotency-Key).
- **Inside the admin's request.** Changes, the group check, and the version and run-mode reads run inside the signed-in admin's own HTTP request with their session, never from a timer (Sub2API's session binding would end the session otherwise). The group check, the one POST among the reads, is awaited inside the read that starts it. The only background requests to your Sub2API are GETs of `admin/usage`, `admin/ops/request-errors` and `admin/ops/upstream-errors` with `SUB2API_ADMIN_API_KEY`, never a write; the key is never logged, put on an error or sent anywhere else, and a refusal of it never signs an admin out.
- **Ids as integers.** Ids go to Sub2API and to panels as JSON integers; a plan refuses an id that is not one. A `bulk-update` always names exactly one account and one credential key, never a filter.
- **Keys made here are sealed** at once (`k1.` + encrypted, with the provider and the addresses they may be sent to; an address added later never gets them) and kept only while needed: until the new account has it, or until a test's last request. They never appear in a log line, a stored step, a reply or an error.
- **Admins only.** Every route sits behind the console's admin checks: a signed-in session, the admin role and the live admin re-check, plus Origin and CSRF checks on changes.
- **English only.** The 11-language translation check skips `apps/console/src/providers/` and `apps/bff/src/upstreams/`. Keep the dashboard's text inside those two folders; text anywhere else needs an entry in all 11 `console.json` catalogs.

## Try it locally in demo mode

1. In the root `.env` (a copy of `.env.example`), set `UPSTREAMS_ENABLED=true` and leave `UPSTREAMS_MODE=demo`.
2. Run `npm run dev:console`. The console opens on http://localhost:5174 and the BFF on port 3101.
3. Sign in as an admin, then choose **Providers** in the sidebar (or open http://localhost:5174/admin/providers).

The dev BFF signs in against the production Sub2API by default, so sign in with a real admin account. In demo mode the dashboard adds nothing to that: it shows sample data, contacts no provider, changes nothing on Sub2API, and anything changed on the page is gone when the BFF restarts. Changes run through the same executor and requests as live mode, on a sample Sub2API (`FakeSub2Api`) and sample panels (`FakePanels`) kept in memory.

## Tests

The dashboard's tests are `test/upstreams-*.test.ts` and the console tests under `apps/console/src/providers/`. `test/upstreams-changes-e2e.test.ts` drives the demo composition through HTTP as the console does (each kind applied, logged and undone; a timed-out create found by Check again and cleaned up; a left-over test key cleaned up; simple mode); `test/fixtures/upstreams-changes.ts` builds the same parts without HTTP for other tests. `test/fixtures/a6api-marketplace.json` is cut down from real a6api replies, cleaned of every token, IP address, user name and real key name. They never touch the network. The PostgreSQL store tests run only with a test database: start the disposable one with `node scripts/analytics-test-db.mjs`, set `TEST_UPSTREAMS_DATABASE_URL=postgresql://analytics_test@127.0.0.1:55432/postgres`, run `npx vitest run test/upstreams-`, then stop it with `node scripts/analytics-test-db.mjs stop`.
