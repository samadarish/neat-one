# kineticRouter: project memory

This repo is the owner's own reselling platform: `apps/bff` (Hono BFF in front of their Sub2API), `apps/console` (React console for customers and admins), `apps/site` (public website), and shared `packages/*`.

## Talking to the owner
- Short answers in plain words. They have ADHD: lead with the answer, no walls of text.
- When they say "just answer", answer and change nothing.
- Commit or push only when they ask. Never commit to `main`.
- **No agent types, reads or stores a password, token or API key.** The owner signs in to the console and to provider panels themselves. The dev BFF signs in against the production Sub2API by default (`.env.example`, `apps/bff/src/config.ts`), so browser checks wait for the owner to sign in.

## Provider dashboard (branch `feat/provider-dashboard`, work in progress)
An admin-only page at `/admin/providers`: the upstream providers the owner buys from (Sub2API, New API, One API panels), their prices and real cost after top-ups, the margin on every group and model of the owner's Sub2API, health and errors, and changes made with preview and undo.

- **The demo is the specification of what the owner sees:** `C:\Users\Arish\Documents\GitHub\Provider dashboard v2` (sample data only; its `README.md` describes every feature and how each number is worked out). Where the build plan changes how something works underneath (secrets, ids, model lists, the address switch), the plan wins.
- **The build plan:** `C:\Users\Arish\.claude\plans\in-this-same-bff-melodic-dijkstra-of-fbaaf228-66e6-4ecb-8b44-20c6b00a7196.md`. Four stages; stop after each and show the owner.
- **Where it lives here:**
  - `packages/portal-contract/src/upstreams.ts`, exported as the subpath `@kineticrouter/portal-contract/upstreams` (not through `index.ts`: `moneySchema` would collide);
  - `packages/upstream-client`: the pure engines (prices, margins, routing, health, errors, days of balance left, verdict);
  - `apps/bff/src/upstreams/`: routes under `/portal/v1/admin/upstreams`, services, stores, fixtures;
  - `apps/console/src/providers/`: pages, components, hooks, `providers.css`.
- **Switches, all off by default:** `UPSTREAMS_ENABLED`, `UPSTREAMS_MODE=demo|live` (default demo), `ENABLE_UPSTREAM_WRITES` (live mode only; demo mode always simulates), `UPSTREAMS_WRITE_ALLOW` (typed allow-list for trials: `group:<id>,account:<id>,provider:<id>`), `UPSTREAMS_WRITE_KINDS` (`accounts_route, model_routing, setup, price_test`; unset = all), `UPSTREAMS_WRITE_PLATFORMS` (`sub2api, newapi, oneapi`; unset = all). The three lists are checked only with the dashboard on in live mode (a bad value stops the start there); undo, clean-up and Check again never need a kind or panel type. Live mode also needs `UPSTREAMS_ENCRYPTION_KEY` (optional `UPSTREAMS_ENCRYPTION_KEY_PREVIOUS`) and a database (`UPSTREAMS_DATABASE_URL`, else support, Playground, analytics).
- **Stages 1 and 2 are built and were tried live** (read only: a Sub2API panel, two New API panels and the owner's Sub2API; no One API panel yet). Live mode reads the real providers and the owner's Sub2API. In `apps/bff/src/upstreams/`: storage in `store.ts` / `postgres-store.ts` (sealed logins in `secrets.ts`), every outside request through `safe-fetch.ts`, panel readers in `http-transport.ts`, your Sub2API through `own-gateway.ts` (the signed-in admin's session) into the rolling store `traffic.ts`. `docs/providers.md` lists what the owner must do before turning live mode on.
- **Stage 3 (changes) is built and was tried live with the owner on throwaway groups, on Sub2API and New API panels** (`docs/providers.md` → Changes, Trials). Not tried live yet: One API panels, Undo refusing after a hand change, routing in an OpenAI group. Four kinds: address switch, on/backup/off, set-up, price and speed tests. With `ENABLE_UPSTREAM_WRITES` off, live mode answers 403 `UPSTREAM_WRITES_OFF` to every change before reading its body.
  - **Files:** `ops.ts` (one op per step, `Ref`s, handler and wire interfaces, `planHash`, `AllowList`, `toWireId`, `scrub`), `plan.ts` (the plans and `inverseOps`), `executor.ts` (runs ops under the write lock), `changes.ts` (preview, apply, log, Check again, Retry, Undo, Clean up, tests, provider usage), `own-writer.ts` (your Sub2API), `panel-keys.ts` (panel keys), `probe-live.ts` (price and speed tests), `fixtures/fake-sub2api.ts` and `fixtures/fake-panels.ts` (the stand-ins demo mode and every test run on). End to end: `test/upstreams-changes-e2e.test.ts`.
  - **Apply only what was previewed:** apply sends the preview's hash and a click token; the server reads again under the lock and answers 409 `PLAN_CHANGED` if anything differs. One change at a time (409 `CHANGE_RUNNING`), provider locks with a 5 s wait (409 `PROVIDER_BUSY`).
  - **Ids only from replies, sent as JSON integers** (Sub2API binds `int64`; a string id is a 400). Never a guessed or placeholder id.
  - **`bulk-update` with exactly one account id and one credential key**, never `filters` (with no ids it updates every matching account). It is how `base_url` and `model_mapping` change; the only account PUT is `{"expires_at":0}`.
  - **One routing op per group per change**, carrying every key; the map as read just before with only this change's keys set; `{}` when empty, **never `null`** (null leaves it unchanged), never a key with `[]`.
  - **Add first, take away last:** new keys and accounts, models added, routing, switch-on, then removals; a change that would leave a model with nothing serving it is blocked, and the keepers are read again before the first removal.
  - **New accounts are born expired** (`expires_at: 1` with auto-pause; create has no `schedulable`), paused, and switched on last. **Creates carry an `Idempotency-Key`** (`kr-<change id>-s<n>`).
  - **Every request to your Sub2API runs inside the admin's HTTP request** with their session (session binding), never from a timer. Writes are sent once, never retried; an unknown outcome is read back.
  - **Replies are classified by Sub2API's word in `reason`** (`panelReason`), never by `code` or status alone: "gone" only on `ACCOUNT_NOT_FOUND` / `API_KEY_NOT_FOUND`; any other 404 is unknown.
  - **Keys made here are sealed** (`k1.`, with the origins they may go to) and kept only while needed, in `kr_upstreams_made_items.key_sealed`; never in a step, log line or reply.
- **Stage 4 (runs by itself) is built** (`docs/providers.md` → Background work). Syncs and quick address tests ran live for a day; the read-only key reader and two BFFs sharing the lock are not tried live yet.
  - **Switches:** `UPSTREAMS_BACKGROUND=true` (live mode with the dashboard on; ignored otherwise) and optional `SUB2API_ADMIN_API_KEY` (a scoped, read-only `adm_sc_` admin key; `SUB2API_ADMIN_API_KEY_FULL_ACCESS=true` accepts another). Both off by default.
  - **What runs:** provider syncs about every 30 minutes (2 at a time), free quick address tests every 6 hours, clean-up every 6 hours, and, with the key, your Sub2API's traffic and failures every minute (three GETs only: `admin/usage`, `admin/ops/request-errors`, `admin/ops/upstream-errors`).
  - **It never writes:** no change, no paid test, no key made, no Test connection, no sign-in to a refused login, nothing but those GETs to your Sub2API.
  - **Files:** `schedule.ts` (pure timing), `scheduler.ts` (timers, jobs, the runner lock), `background-reader.ts` (the key's reads). Started only by `startBackground()` from `index.ts`; one BFF at a time holds `pg_try_advisory_lock(741029125)`.
- **Reads for hundreds of providers:** the tabs' counts come from `GET …/summary` (`summary.ts`; its red-item rules copy the console's `attention.ts`, and `test/upstreams-summary.test.ts` checks both agree). Compare prices sends 5 cheapest per model plus what serves it now (`compareView`). Pages poll only while a sync they follow runs (stops after 3 minutes) and once after a background sync; a change reloads only what it can alter (`touchedBy` in `lib/upstreams.ts`).
- **Browser Connect** (Sub2API panels whose sign-in has a captcha): the owner signs in by hand in Chrome or Brave and the **kineticRouter Connect** extension in `extensions/provider-connect/` (plain JS, Load unpacked, fixed ID `kaenonhiabgpccaiobgbdeaaflppmgoi`) posts that sign-in to a one-time ticket; the BFF swaps it for its own refreshed pair and keeps it alive (`connect.ts`, `browser-session.ts`; sign-in method `browser_session`). The extension trusts only `http://localhost:5174` and `https://console.kineticrouter.com`, so `PORTAL_ORIGIN` must be the console's address. Never call the panel's logout or revoke-all for these. New API and One API use pasted access tokens instead. Details: `docs/providers.md` → Captcha-protected panels.
- **English only.** `scripts/collect-translations.mjs` skips `apps/console/src/providers/` and `apps/bff/src/upstreams/`. Keep every new prose string inside those two folders; anything outside them needs an entry in all 11 `packages/i18n/src/catalogs/<locale>/console.json`. The dashboard's root element has `translate="no"`.

## Rules that are easy to break here
- **Relative imports in `apps/bff/src` and `packages/*/src` end in `.js`.** Typecheck passes without them, but `node apps/bff/dist/index.js` then crashes. Console code has no extensions.
- **Packages resolve through `exports` → `dist`.** A new package goes into root `build:shared`, the dependent `package.json` files, and both `deploy/Dockerfile.*` (package.json COPY in every stage, source COPY, build step, runtime `--workspace`, dist COPY).
- **Admin routes are installed after the `/portal/v1/admin/*` middleware** (`apps/bff/src/app.ts`, after the `app.use('/portal/v1/admin/*', …)` block), so they inherit session, Origin, CSRF and the live admin re-check. Hono runs handlers in registration order.
- **Timers start from `apps/bff/src/index.ts`, never in `createApp`** (about 20 test files call it). `.unref()` them and clear them in `shutdown`. `/readyz` must not depend on optional features.
- **Writes to Sub2API are never retried automatically** (`authWrite`, not `authRequest`).
- **Errors from the provider dashboard use their own error class and `onError` branch.** `Sub2ApiError` messages are rewritten by `public-errors.ts` ("Sub2API" becomes "kineticRouter"), and a provider's 401 must never sign the admin out.
- **Logger redaction is one level deep** (`apps/bff/src/logger.ts`). Build log objects from an allowlist of fields; never pass a reply or an error that wraps credentials.
- **Tests:** Vitest runs only `test/**` and `apps/console/src/**`. Tests never touch the network. Postgres-backed tests need `node scripts/analytics-test-db.mjs` and a `TEST_*_DATABASE_URL`.
- **Writing files while a dev server runs:** write to a temporary file and rename it over the real one; Vite's watcher can read a half-written file.
- **Before calling work done:** `npm run check` (tests, typecheck, site lint, content and translation checks, build, brand checks).

## Provider dashboard: decisions the owner made
- **What gets managed:** upstream providers running Sub2API, New API or One API. Sign-in is by email and password, or by access token.
- **Selling side:**
  - 1 credit = $1 of balance, and customers pay $15 for 200 credits, so you earn $0.075 per credit. This is editable.
  - Each Sub2API group has its own multiplier, for example 1.5×.
- **Top-ups are fully custom:** a list of "paid X ($ or ¥) → got Y balance ($ or ¥)" purchases. Some panels price tokens in ¥.
- **Margin** = your group price × multiplier × $0.075, minus the provider's real cost through your actual top-ups.
- **Which providers serve each group** is detected automatically and can be edited per group. It can also be set **per model**: each provider group is **on**, **backup** or **off** (asked for on 2 Dec 2026). Yes/no choices are **switches, in the right-most column**, not tick boxes; the three-way choice is a small Off · Backup · On control in the same column. There is **no % split for now**; the owner will discuss it later.
- **Set-up from the dashboard** (asked for on 2 Dec 2026; built in Stage 3, tried live on Sub2API and New API panels): once a provider is connected, **Use in my groups** creates a key on the provider, the account on the owner's Sub2API, puts it in the group and sets the routing, **with a preview of every request and an undo**. The owner wants this for New API and Sub2API providers above all.
- **Every change is previewed, logged and can be undone.** The change log is My groups → Change log.
- **Balance running out** and a **verdict per provider** ("worth using: about $X more a week") were asked for on the same day and are in the demo. **Alerts to Telegram or email were not asked for yet.**
- **Price changes** (multipliers and model prices, including silent ones) are tracked from syncs and from the providers' logs.
- **When a provider's own logs disagree with its listed price by 2% or more** (either way), every cost and margin uses what the logs charge; below 2% the listed price is used (asked for on 3 Dec 2026). `GroupModelPrice.listed` stays the price list, `charged` holds what the logs charge (`checkListedPrice` in `derive.ts`, set in `assemble.ts`), and `real` is the one used. The check needs 3 billed requests at the current price or one price test, and the charged price must explain the logs, else the list is moved by the median; a part listed as free is never scaled.
- **Costs are the 4-hour average of what requests really paid** (asked for on 3 Dec 2026, every provider): per group and model, each part weighted by its tokens at each request's own price from its log, over the 4 hours ending at the newest billed request (`priceWindow`, `averagePaid`); the gates and the 2% rule are unchanged. **Marketplaces** (logs carry a seller multiplier per request, e.g. a6api; a log labelled with a channel counts for the account's group) show "paid ×average (×lowest – ×highest)" with their channels, never use their placeholder list as a cost ("No requests yet"), and record only 10% moves of the 4-hour average as price changes. Each log keeps its key; each Sub2API upstream account is matched to its provider key automatically (`matchAccountKeys`, or by hand on Upstream accounts) and costs at that key's price. Needs attention flags 10% moves. Details and what is later: `docs/providers.md` → Where a provider's price comes from.
- **Price tests:** tiny paid requests that learn prices straight away, also offered right after adding a provider.
- **Provider pages:**
  - A strip of facts under the name (balance, real cost of balance, health, sign-in, last sync), each with its own way to change it.
  - Six tabs: Groups & prices (By group / By model, with an **In your groups** margin column), Health, Errors, Price changes, API addresses, Sync & logs.
  - API addresses: a provider can have several (cf., cdn., …), with speed tests and one-click switching of account base URLs to the fastest.
- **Main website** is separate from the API addresses and is used only for the icon. Icons are fetched by the server, never by the browser.
- **Health:** per provider → group → model, from your own Sub2API's traffic: success, TTFT, speed, cache hit and the cause of errors. The uptime widget is a compact Live / 24h / 7d block in the **last** column.
- **Errors:** issue-style, from your Sub2API **and** from the providers' own error logs, so the owner rarely needs to open provider panels. Each issue has a cause (provider, vendor, network or customer). Needs action covers balance, no capacity, and key rejected.
- **Five tabs, in the order the work goes** (the owner asked for a pipelined, non-duplicated layout on 2 Dec 2026): Overview (default), Providers, Prices (Compare prices · Price changes), My groups (Groups · Upstream accounts · Change log), Health (Model health · Errors). The old addresses (`/margins`, `/compare`, `/changes`, `/health`, `/errors`) still work; `/accounts` and `/log` are new.
- **The owner's plan for the real dashboard:** add a provider, judge it by its multipliers and prices, then pick its models for the groups on their Sub2API, all from here, so they rarely open Sub2API or a provider's panel. There will be **hundreds of providers**, so lists need search and filters.

## Provider dashboard: how the screens are built (keep to this)
- **Each fact has one home.** Other pages show at most a short summary that links to it. Before adding a number or a table, check it is not already shown elsewhere.
- **Every page is the same rows, top to bottom:** section tabs → section bar (the views on the left, what scopes the whole view on the right: time window, read again) → numbers → a card whose first row is its toolbar → a line saying where the numbers come from.
- **The pieces** are in `apps/console/src/providers/components/Layout.tsx`: `SubNav`, `FactStrip` and `Fact` (with an edit button where the value can be changed), `Toolbar`, `Switch`, `ProviderGroupName` (icon, name, group pill: use it wherever a provider group is named), `SourceLine`. The tab map and `SectionBar` are in `apps/console/src/providers/pages/sections.tsx`.
- **Headline numbers** use the console's stat cards (Overview, Health, Errors). **Properties of one thing** (a provider, your Sub2API) use a fact strip.
- **Filters two views share** go in the address (`useQueryState`): Model health and Errors share `?window=` and `?provider=`; a provider page keeps its tab in `?tab=`.
- **Needs attention** is built in `apps/console/src/providers/lib/attention.ts`; every item has a kind and links to the page that fixes it.
- **Anything that changes the owner's Sub2API or a provider's panel goes through a plan** (`apps/bff/src/upstreams/plan.ts`, or `probe-live.ts` for tests): the requests in order, warnings, and each model's cost before and after, with the hash apply must send. The dialog shows the plan under the choices and it follows them (`usePlan`, `PlanPreview` in `components/ChangeSteps.tsx`; `useChangeFlow` in `lib/changes.ts`). Applying it runs through the executor and adds a change-log entry with an undo. Do not add a write that skips this.
- **After a change, the toast offers Undo** (`components/Toast.tsx`: `useNotice`, `Toast`), which opens the undo preview; it never undoes directly. Pages pass `notify(message, changeId)` down as `onNotice`.
- **The provider list is at its width limit** (nine columns at 1,280 px). Adding a column means folding another one.
- **Tables must not scroll sideways at a 1,280 px wide content area.** Pair input and output in one cell rather than adding columns.
- **Writing files while the dev server runs:** write to a temporary file and rename it over the real one. Vite's watcher can read a half-written file and serve an empty module.

## Verified in Sub2API 0.2.26 source (github.com/Wei-Shaw/sub2api, read 2 Dec 2026)
Earlier answers in the chat were not checked against the code. These are, with `backend/internal/...` paths. Re-check them after Sub2API upgrades.

**Choosing providers per model in a group:**
- **Use the group's own Model Routing, not the account whitelists.**
  - The group has `model_routing` (a model or `prefix*` → a list of account IDs) and `model_routing_enabled` (`service/group.go:84-92, 245-282`).
  - Set them with `PUT /api/v1/admin/groups/:id` (`handler/admin/group_handler.go:311-312`).
  - It only limits that group, so other groups and the accounts' own model lists are untouched.
- **It works for Anthropic groups only** (corrected 4 Dec 2026). OpenAI-platform groups go to `OpenAIGatewayService`, which never reads `model_routing` (`server/routes/gateway.go:212-259`; `service/openai_account_scheduler.go:2101-2470`). For OpenAI, Gemini and other groups, fall back to the account model lists (Backup cannot be kept there), and warn if that account is shared with another group. A rule in an OpenAI group is shown as "ignored by Sub2API 0.2.26".
- **Conversations stay on one account** inside the routed list (`gateway_scheduling.go:343-353`).
- **It is "use these first", not "only these".** If every routed account is unavailable (down, paused, rate limited, session limit full), Sub2API logs "falling back to normal selection" and uses any other account in the group that supports the model (`gateway_scheduling.go:514-516`). **Busy routed accounts (load at 100% or more) spill over to the whole group too** (corrected: `gateway_scheduling.go:437-455, 517-519`): "first while they have room; the others take the overflow and outages". A strict "only these" would also need the model removed from the other accounts' lists.
- **An exact key with a non-empty list wins; an exact key with `[]` falls through; among `prefix*` keys the first match in Go map order wins**, which is random (`service/group.go:253-262`). `model_routing: null` leaves it unchanged; only `{}` clears it.
- **Simple mode ignores groups when scheduling** (`run_mode` from `GET auth/me`; `gateway_scheduling.go:1046-1049, 1088-1089`; `scheduler_snapshot_service.go:761, 1547`), and its group reads have no `model_routing`. The dashboard refuses set-up, Off, pausing and routing there.
- **Composite routes** (`/admin/groups/:id/composite-routes`) pick a platform per model in a mixed group. They are not a % split.
- **Upstream billing probe** (`service/upstream_billing_probe.go`): for accounts whose provider runs Sub2API, Sub2API itself calls `/v1/sub2api/billing` with the account key every 30 min and stores the provider group and rate in `accounts.extra`; it can also write the rate into `rate_multiplier`. **The global switch is on, but each account opts in** with `upstream_billing_probe_enabled` (corrected; `upstream_billing_probe.go:1111-1117`): accounts the dashboard makes for Sub2API providers opt in, with group sync off. Any credentials change clears the stored result until the next check. Read it with `GET /api/v1/admin/accounts/upstream-billing-rates` to know each account's provider group without guessing.

**Asking which group an account's key is in (the group check, read 4 Dec 2026):**
- `POST /api/v1/admin/accounts/upstream-billing-probe/group-preview` (`server/routes/admin.go:370`; `handler/admin/account_upstream_billing_probe.go:96-150`). With `{"account_id": <int>}` and **no other field** it loads the saved account and calls the provider's `/v1/sub2api/billing?include=group` with the account's own stored key, URL, header overrides and proxy; any other field with an id is 400 "Use either a saved account or draft credentials" (draft credentials would carry a key: the dashboard never sends them). It works whether or not the account's probe switch is on.
- **It stores nothing on the account** (`service/upstream_billing_probe.go:725-749`: only `fetchBilling` and `upstreamBillingGroupInfo`, no snapshot write). Like every admin POST it is one row in Sub2API's audit log (`server/middleware/audit_log.go:175`), with the body key-redacted.
- **Eligible:** `type: apikey` on a concrete platform (`IsUpstreamBillingProbeIdentity`, `upstream_billing_probe.go:1111-1117`; `domain/platforms.go:38-50`), or an Antigravity `upstream` relay (lines 727-729). Others answer 400 `UPSTREAM_BILLING_PROBE_ACCOUNT_INVALID`.
- **Answers:** 200 `{group_name, group_description}`. A provider without the endpoint (404/405), an empty or official-vendor base URL, a provider in simple mode, or an unusable name (over 100 bytes, control characters) all give `group_name: ""` (lines 629-735, 757-783). 502 `UPSTREAM_GROUP_PREVIEW_FAILED` for any other failure (bad key, network, timeout, non-2xx); 502 `UPSTREAM_GROUP_PREVIEW_INVALID` for a 2xx that is not a `sub2api.key_billing` v1 token reply; 404 `ACCOUNT_NOT_FOUND`; 503 `UPSTREAM_BILLING_PROBE_UNAVAILABLE`. Sub2API waits 10 s for the provider and reads at most 64 KiB.
- **The name can differ from the panel's:** the provider localizes it by the probe's `Accept-Language` (`handler/gateway_key_billing.go:65`, `service/api_key_service.go:1053-1059`, `domain/group_i18n.go:22-113`), and the probe sends none (lines 691-693), so it is the group's own name. Our panel sync sends `Accept-Language: en` (Sub2ApiClient), and `groups/available` is localized for users with the translations removed (`handler/api_key_handler.go:337`, `handler/dto/group_localize.go:8-13`), so a group with an English translation reads differently there. An empty `Accept-Language` gives the own name (`preferredLanguage("")` is `""`, so `lookup` finds nothing). So the sync reads `groups/available` once more with an empty `Accept-Language` and keeps each group's own name (`UpstreamGroup.ownName`); the check's name is matched exactly, to a listed name or an own name. Never match loosely.
- **`updated_at` is not a key fingerprint on its own:** Sub2API moves it with every batch of last-used times (`repository/account_repo.go:1453-1470`) and with rate-limit and pause writes, so it moves every few minutes on a busy account. A moved `updated_at` makes a found group due after 6 hours and never shortens a failure's back-off.
- **The dashboard keeps a found group through later failures** (`GroupCheck.lastFound`): a failed check, or an empty name right after a found one (simple mode, a 404 blip, a group text the provider could not load), keeps using the group found before and is asked again on the failure back-off.

**How Sub2API picks an account** (Anthropic path, `gateway_scheduling.go:723-776`):
1. It keeps only accounts that are schedulable and support the model.
2. It keeps the lowest **priority** value.
3. Among those, it picks the lowest load rate: `(in flight + waiting) / load factor` (`repository/concurrency_cache.go:999-1002`).
4. On a tie, it picks the account least recently used.

**What each account setting means:**
- **Load Factor** is the divisor of that load rate, not a % weight. If it is empty, Concurrency is used instead (`service/account.go:181-192`). So 700 vs 300 shifts traffic only when requests overlap; with light traffic it is close to even.
- **Concurrency** is a hard cap per account. When every account is full, requests queue, then get 429.
- **No other weight or percentage setting exists.**
- There is a separate OpenAI "advanced scheduler" that uses weighted random. It is off unless `openai_advanced_scheduler_enabled`.

**Model whitelist and mapping:**
- Both are stored in `credentials.model_mapping`. A whitelisted model is a mapping to itself (`frontend/src/composables/useModelWhitelist.ts:629-661`).
- **An empty mapping means all models,** except for some platforms that inject defaults (`service/account.go:958, 973-1008`).
- **If no account in the group supports a model,** the request gets 404 `model_not_found`.

**Failover:** on 401, 403, 429, 529 or any 5xx, Sub2API retries on other accounts, up to 10 switches (Gemini 3), unless the stream has already started (`gateway_forward.go:47-54`, `handler/failover_loop.go`).

**Admin account API:**
- `PUT /api/v1/admin/accounts/:id` **keeps `api_key` when it is left out, but deletes every non-secret credential key left out**, including `model_mapping` and the error and pause rules (`service/account_credentials_redact.go:31-52`). For an OpenAI API-key account it also sends one paid test request (`account_handler.go:1223`).
  - **The dashboard uses `POST /api/v1/admin/accounts/bulk-update`**, which merges top-level credential keys in SQL and sends no test request, with exactly one id and one key. Its `success_ids` also lists ids that do not exist, so the account is read back. With no ids and a `filters` object it updates every matching account (`filters:{}` matches all).
- **Account create** stores `schedulable: true` (there is no field for it) and binds groups after inserting the row, so a missing group answers 404 after the account exists. An account whose `expires_at` has passed, with `auto_pause_on_expired` (default on), is unschedulable from its first moment (`service/admin_account.go:436-478`, `service/account.go:195-201`). Left out, `priority` and `concurrency` are stored as 0. Create honours `Idempotency-Key` (30 s in progress, 5 s back-off after a failure, 24 h kept).
- **`DELETE /api/v1/admin/accounts/:id` answers 200 even when the account is gone**, and leaves its id in every group's `model_routing`. Confirm with a GET that answers 404 `ACCOUNT_NOT_FOUND`.
- **Handler errors carry `code: <HTTP status>` and the word in `reason`** (`pkg/response/response.go:63-95`); only middleware puts a word in `code`.
- **`group_ids` on update replaces the whole list.** `extra` is replaced too, so leave it out to keep it.
- **`schedulable`** has its own endpoint: `POST /api/v1/admin/accounts/:id/schedulable`.
- **List and get responses** leave out `api_key` (giving `credentials_status.has_api_key`) but show `base_url` and `model_mapping`.

**Admin access:**
- Use `x-api-key: <admin API key>` (scoped keys start `adm_sc_`) or an admin's JWT.
- Every admin route returns 423 until that admin accepts the compliance phrase at `POST /api/v1/admin/compliance/accept` (`middleware/admin_compliance.go`).
- `X-Admin-UI-Request` is not needed for auth.

**Logs on your Sub2API:**
- **Successful requests:** `GET /api/v1/admin/usage` gives `account_id`, `group_id`, tokens including cache, `first_token_ms`, `duration_ms` and `stream`. There is no status code.
- **Failures** are only kept when **ops monitoring is on**:
  - `GET /api/v1/admin/ops/request-errors`: what clients saw, with `account_id` and `group_id`.
  - `GET /api/v1/admin/ops/upstream-errors`: provider-side failures, including ones retried and recovered.
  - `GET /api/v1/admin/ops/requests`: successes and failures together.
- The demo's `/admin/ops/errors` is the legacy route.

**On provider panels running Sub2API (you as a customer):**
- **Login:** `POST /api/v1/auth/login`. Captcha (Turnstile, Tencent or Aliyun) or 2FA can block it; `GET /api/v1/settings/public` says which are on.
- **Keys:** `GET|POST|PUT|DELETE /api/v1/keys`. Create takes `group_id`, `quota` and `expires_in_days`. The list returns the full key.
- **Usage:** `GET /api/v1/usage` includes `account_id`.
- **Errors:** `GET /api/v1/usage/errors` returns 403 unless that provider turned on `allow_user_view_error_requests`. It gives `group_name` only, and `error_body` only in `/usage/errors/:id`.
- **Prices:** `GET /api/v1/model-plaza` (404 when off), plus `groups/available` and `groups/rates`.
- **With an API key:** `GET /v1/sub2api/billing` returns the key's group and effective rate.

## Parked: % split (the owner will discuss it later)
- **Not built.** In the demo, several chosen providers count equally.
- **Sub2API's own account settings**, seen in its Edit Account screen:
  - **Load Factor** ("higher load factor increases scheduling frequency"): **not a % weight** (see the verified section). 700/300 only shifts traffic when requests overlap, so it cannot give an exact 70/30;
  - **Priority** ("lower value used first"): the lever for main and backup;
  - **Concurrency:** a capacity limit, not to be used for splitting;
  - **Temp Unschedulable:** pauses an account, or cools down only a model.
- **No Sub2API setting gives an exact %.** A real split would need the dashboard to steer it (for example by changing Model Routing over time) and measure the result.
- **Ideas discussed:**
  - measure the actual split by tokens (default) or spend, and show Target vs Actual;
  - Auto-adjust Off / Suggest / On, small steps, never pause the last working account;
  - naming: "Let Sub2API decide" rather than "Automatic".
