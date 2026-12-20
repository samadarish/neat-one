# Publishing models and group prices

The BFF reads Sub2API. It never writes group configuration, changes billing or invalidates the billing cache.

1. Deploy the BFF to all instances, then deploy the console and website. Use the same Redis database as the existing Playground settings in production. The site needs its console origin configured and the BFF must allow the public site origin.
2. Sign in as an active administrator and open **Model settings** at `/admin/playground`. Opening this page checks the current groups, channel pricing and mapping, accounts, route rules, available pricing schedules and recent usage. It does not publish anything. There is no scheduled price check.
3. Review the pending changes. **Waiting for route** means a price or mapping exists but no eligible account currently serves that ID in that group. Fix the account mapping or group rules in Sub2API and reopen settings to review.
4. Choose **Refresh models and prices** once for the first publication and again after future changes. The button reads Sub2API again and publishes one revision across Models, Pricing, homepage cards, examples, API key group previews and Playground rates. Reload an already open page to see it. A failed read of required configuration leaves the last published revision intact. If another admin publishes first, reload settings.
5. In the **Playground** tab, **Save settings** separately controls Playground visibility and model identities. Playground discovers chat models directly from the selected key. The legacy list of enabled IDs is retained for compatibility and no longer limits discovery.

## Website display

Choose **Website display** in Model settings. In **Recommended**, drag a handle or use the arrows to move any model within the pinned or unpinned list. Pin or unpin to move between those lists. A provider filter or search limits moves to matching positions. Moving Flash 1214 to the top of a DeepSeek filter leaves the other providers in their existing places.

Enter or clear a **Release date** for any model. **Arrange by release date** sorts matching unpinned models once, newest first, with blank dates last. Ties keep their current order. You can adjust the result before saving. The preview shows the first four publicly priced models. Signed-in visitors see the first four priced models available to them. Multiple slots can belong to the same provider.

**Save display changes** updates the website on its next load. It leaves the price publication, Playground, API key previews and code examples alone. Switching tabs keeps draft changes. **Reload saved** discards the draft after a successful reload. If the catalog changes while you edit, reload and reapply your edits.

**Recommended** shows pinned models first, followed by your saved order. New arrivals enter just below the pins and can be moved afterward. Models published together start in alphabetical order. **Newly added** ignores pins and shows recorded publication dates first, newest first. Older models without a recorded publication date follow by release date, then undated models. The saved manual order resolves ties.

Existing models retain their previous order until you arrange them. Release dates start blank, appear beside the context on each card when supplied and never change the date added or the New badge. The first time an exact ID becomes publicly available, it receives a public date even if it previously had restricted access. Adding groups, changing prices or restoring a previously published ID keeps its date and position.

A model gets a **New** badge for seven days after publication. **Mark as new** starts a seven-day badge on save without changing the date or position. Use the × on the badge to remove it early. The BFF stores the order, dates, badge overrides, pins and independent display revision in the existing catalog record. Back up that record to preserve history. Deploy the updated BFF before the console and site. The admin endpoint `/portal/v1/admin/model-catalog/display?display=2` supports GET and PUT. An order update lists each active ID once, including pinned IDs. Release edits send only changed IDs with a calendar date (`YYYY-MM-DD`) or `null` to clear it. The public and signed-in feeds use `?display=2` for release dates and ranks relative to the viewer’s eligible models. Older clients retain their existing response format.

## What customers see

The public feed at `/portal/v1/public/model-catalog` includes routable models in active, nonexclusive standard groups. The authenticated feed at `/portal/v1/model-catalog` checks the user's eligible groups and personal rates. Restricted group details stay out of public HTML, metadata and the sitemap. Refresh promptly after changing group visibility. Previously published public data remains public until replaced.

Group prices are credits per million tokens, request, image or video. The BFF uses the resolved Sub2API schedule when available, then group and channel pricing with default components from the Sub2API pricing API. It preserves known zero prices and leaves missing components unavailable. Schedules may have context tiers, peak windows and other conditions. The displayed price is a published base charge. Sub2API decides the final charge at request time. A wildcard alone cannot enumerate an unlisted ID. A response-dependent price may be unavailable until a charge is observed.

## Browsing and checking Vision support

Each card represents one exact model ID. Use the provider, group and capability filters to narrow the offers. Sorting by a price selects one matching group and tier for each summary. Its multiplier is already included. Open **Compare all rates** to see every matching group and pricing tier on the Pricing page. A dash means unavailable. The **Copy ID** icon beside a model ID copies the exact request ID. The console still provides code samples in Quick Integration. Old individual model links redirect to `/models`.

The Vision badge means the displayed group, platform and exact model ID passed an image test. Only saved test results determine badges and the Vision filter. A missing badge means image support is unverified or the route explicitly rejected images. The same model can have different results across groups.

1. In **Model settings**, open **Vision tests**. The list includes every published, routable chat model by group. New routes appear after **Refresh models and prices**. Routes that only had a static reference are unverified until tested.
2. **Unverified only** selects models without a conclusive result. **All models** includes previously tested routes. Use the checkboxes to pick individual models. Select your own active key per group.
3. **Save keys and review requests** remembers key selections and shows the exact paid request count. Groups with no matching key and models unavailable to that key are skipped. Reviewing sends no billable requests. A preview expires after ten minutes or when another batch updates the results.
4. **Confirm paid tests** allows one small image request per queued route, with a maximum of 32 output tokens. The batch runs in the BFF. Keep your admin session active. Each send rechecks the session, key, catalog revision and route. A correct answer about the generated image confirms Vision. An explicit rejection removes the badge. Inconclusive or skipped rechecks preserve the last confirmed result. Check Usage before repeating a test. Interrupted batches are never replayed automatically.

Results and per-admin key IDs are stored separately in `kr:portal:catalog:vision:v1` or locally in `.cache/model-vision.json`. The service stores no key material, images or replies. The public event stream at `/portal/v1/public/vision-events` carries only a change identifier. Allow streaming through the proxy. Browsers read the appropriate public or signed-in catalog again on a change. Tests never refresh the published pricing snapshot.

## Checking prices

Open **Catalog & prices** and expand a group and model to see the full schedule and **Test price** action. Model settings compares a recent comparable record by group and requested model, including input, output and cache costs only where tokens were recorded. It skips unsupported or ambiguous records. This is a sample from recent usage and cannot verify every tier. **Test price** requires an active key you own in that group. **Confirm paid test** sends one non-streaming chat request capped at 16 output tokens. Only an exact request, key, model and group match counts as a result. A missing result can still be billed. Check Usage before retrying. Neither observed prices nor test messages are used to set catalog prices.

Production stores the normalized snapshot in the non-expiring Redis key `kr:portal:catalog:v1`. Include it in Redis backups. A single local BFF uses `.cache/model-catalog.json` without Redis. Before the first publication the site has no model cards. No database migration, extra Sub2API service or admin API key is required. The bundled registry supplies optional display names, provider labels and token limits. It plays no role in availability, pricing, Vision testing or badges.

---

# Historical catalog notes

The dated releases below describe earlier static catalogs. They are retained for reference.

# Catalog updates

## Current public catalog - October 30, 2026

The public catalog contains 38 unique models across OpenAI, Anthropic, Grok,
DeepSeek, Zhipu, Moonshot, Gemini, and MiniMax. Meta is planned and has no active
models. The roster, lifecycle status, official price profiles, and provider
discounts are maintained in `packages/platform-config/src/model-catalog.json`.
The website adapter applies the provider multiplier to every matching official
component: Anthropic 0.15 (85% off); OpenAI, Moonshot, DeepSeek, and Zhipu 0.2
(80% off); Gemini 0.5 (50% off); Grok and MiniMax 0.1 (90% off).
Actual gateway billing is unchanged.

Added `moonshot/kimi-k3.1-pro` and `zhipu/glm-5.3-flash` using official price
and model metadata verified October 30, 2026. The other reference profiles retain
their October 18 verification date. Kimi K3.1 Pro is the default Moonshot choice;
the global default remains GPT-6 Astra. Only source-verified pricing components
are included; Kimi K3.1 Pro's maximum output remains unspecified.

Kimi K2.7 Code remains listed and selectable, with its existing URL and price
table. It is marked **Deprecated** throughout public model views and the shared
integration picker, using a red pill instead of a percentage-off badge. Its
prices follow the Moonshot multiplier. The catalog contains 37 active models
and one deprecated model.

Every active provider uses the OpenAI-compatible direct or CDN `/v1` base URL.
The dashboard selects exact provider/model IDs from the same shared inventory.
Gemini effort, thinking, agent, and tiered variants without separate official
rates use the named base model's pricing, as requested. DeepSeek headline prices
use peak rates; off-peak and long-context rates retain their own table rows.
Image output is priced per million image tokens, separately from text output.
Introductory Gemini 3.6-3.8 rates are dated through December 31, 2026.

Primary price references checked October 18, 2026:

- [OpenAI model documentation](https://developers.openai.com/api/docs/models)
- [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)
- [DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing/)
- [Zhipu pricing](https://docs.z.ai/guides/overview/pricing)
- [Kimi pricing](https://platform.kimi.ai/docs/pricing/chat)
- [Grok 4.7](https://docs.x.ai/developers/grok-4-7)
- [MiniMax pricing](https://platform.minimax.io/subscribe/token-plan?tab=api-enterprise)
- [Gemini pricing](https://ai.google.dev/gemini-api/docs/pricing)
- [Google Cloud pricing](https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing)

The original August snapshot and September supplements below remain historical
records. They are excluded from active listings and model detail routes.
Run `npm run sync:model-inventory -w @kineticrouter/site` after roster changes.


## GPT-6 Astra

Added `openai/gpt-6-astra` from the owner's
[Hao.ai model page](https://hao.ai/models/openai/gpt-6-astra), captured September 11,
2026. Its public page's serialized model data supplies the exact reference price
values, including cache creation at **$1.875/M**, which the visible source table
rounds to $1.88/M. The record is stored separately in
`apps/site/data/catalog-additions.json`; the August 30 archive is unchanged.

| Component | Imported reference / 1M tokens | Official standard reference / 1M tokens |
| --- | ---: | ---: |
| Input | $1.50 | $10.00 |
| Output | $7.50 | $50.00 |
| Cache read | $0.15 | $1.00 |
| Cache creation | $1.875 | $12.50 |

[OpenAI's model documentation](https://developers.openai.com/api/docs/models/gpt-6-astra)
confirms the standard upstream rates, 1,050,000-token context, 128,000-token
maximum output, text/image input, and text output. The imported gateway record
has a 1,000,000-token input limit, displayed separately. Release date in the
source catalog: September 3, 2026.

The upstream documentation describes additional long-context and service-tier
pricing rules. This is a standard reference table, not a billing-engine change.
Actual account charges remain authoritative in the customer console.

The existing kineticRouter OpenAI-compatible examples use its own API base URL
and environment-held API key. Native Anthropic and dedicated Grok routes are
available through the shared provider registry. Model/tool access is controlled
by the deployed gateway and account configuration.

The initial Astra update brought the catalog to 21 models and 196 active reference price rows.
Astra appears first in the recommended listing, in OpenAI and chat catalogs, the
pricing comparison, its detail route, the sitemap, and the LLM inventories.
The homepage count updates from the server-side catalog. No other model's prices
or record were refreshed in this update.

## Claude Fable 5.1

Added `anthropic/claude-fable-5-1` from the owner's
[Hao.ai model page](https://hao.ai/models/anthropic/claude-fable-5-1), captured
September 11, 2026. The serialized record preserves cache-read pricing at
**$0.0625/M** and cache creation at **$3.125/M** instead of the rounded source display.

| Component | Imported reference / 1M tokens | Official standard reference / 1M tokens |
| --- | ---: | ---: |
| Input | $2.50 | $10.00 |
| Output | $12.50 | $50.00 |
| Cache read | $0.0625 | $0.25 |
| Cache creation / 5 minutes | $3.125 | $12.50 |
| Cache creation / 1 hour | $5.00 | $20.00 |

[Anthropic's model documentation](https://platform.claude.com/docs/en/models/fable-5-1/overview)
confirms the September 1 release, 1M-token context, 128K maximum output,
text/image input, text output, and standard rates. The page shows native
Anthropic access as Available while retaining the dated reference prices.

The combined catalog now contains 22 models and 208 active price rows. The
homepage selects the newest captured chat model per provider by release date:
Claude Fable 5.1, GPT-6 Astra, and Grok 4.6. Each card uses its catalog record for
prices and its detail-page link. The existing three-card layout and styling remain
unchanged. Grok 4.6 is still the newest xAI entry in the owner's catalog.
