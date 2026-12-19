import { z } from 'zod';

/**
 * The upstream-provider contract, served under /portal/v1/admin/upstreams and
 * exported as the subpath @kineticrouter/portal-contract/upstreams. Responses
 * use the ApiSuccess / ApiFailure envelope from ./index.js.
 */

export const platforms = ['sub2api', 'newapi', 'oneapi'] as const;
export type Platform = (typeof platforms)[number];
export const platformLabels: Record<Platform, string> = { sub2api: 'Sub2API', newapi: 'New API', oneapi: 'One API' };

export const vendors = ['openai', 'anthropic', 'grok', 'deepseek', 'zhipu', 'moonshot', 'gemini', 'minimax', 'meta'] as const;
export type Vendor = (typeof vendors)[number];
export type VendorOrUnknown = Vendor | 'unknown';

export const currencies = ['USD', 'CNY'] as const;
export type Currency = (typeof currencies)[number];
export type Money = { amount: number; currency: Currency };

/** One top-up: what you paid, and how much panel balance it bought (in the panel's unit). */
export type TopUpPurchase = { paid: Money; received: number; at?: string; note?: string };

/**
 * How you fund a provider. Any mix works: pay ¥ for $ balance, $ for ¥ balance,
 * $5 for $33, and so on. Every price the panel lists is converted to real USD
 * through these purchases.
 */
export type Funding = {
  /** What the panel's balance and prices are shown in. */
  unit: Currency;
  /**
   * Shown units per raw unit. 1 for most panels. A New API panel set to show
   * ¥ still bills in its own "dollar" internally and multiplies by its
   * `usd_exchange_rate` for display, e.g. 7.3.
   */
  unitsPerRawUnit: number;
  purchases: TopUpPurchase[];
  /** `average`: all purchases together. `latest`: only the newest one, for when the deal has changed. */
  basis: 'average' | 'latest';
};

/** Credentials never leave the server; this is all a page ever sees of them. */
export type UpstreamAuthView =
  | { method: 'password'; login: string }
  | { method: 'access_token'; userId?: string; tokenHint: string }
  /**
   * Sub2API only: a sign-in the owner made by hand in Chrome or Brave (past the
   * panel's captcha) and handed to the server with the Connect extension. The
   * server keeps it alive with refresh tokens. `account` is the panel's email
   * or user ID. `needs_connect`: there is no sign-in yet, or the panel ended
   * it; `reason` says why in plain words, and nothing calls the panel until
   * the owner connects again. `connectedAt` is when the last sign-in was
   * handed over: it stays set after the panel ends that sign-in ("Sign in
   * again") and is null when the provider was never connected.
   *
   * `keptIn: 'chrome'` (9 Dec 2026): for panels that tie a sign-in to one
   * browser (session binding), the sign-in stays in the owner's Chrome, and
   * the extension makes the panel calls from there (BrowserRelay). `chrome`
   * says whether that Chrome is checking in now, and when it last did.
   */
  | {
    method: 'browser_session'; account: string | null; connectedAt: string | null; state: 'connected' | 'needs_connect'; reason: string | null;
    keptIn?: 'chrome';
    chrome?: { online: boolean; lastSeenAt: string | null };
  };

export type SyncState = {
  status: 'ok' | 'error' | 'never';
  at: string | null;
  message: string | null;
  /** The data shown is from this time, which differs from `at` after a failed sync. */
  dataFrom: string | null;
  durationMs?: number;
};

export type UpstreamCounts = { groups: number; models: number; fromApi: number; fromLogs: number; missing: number; unmatched: number };

/** How a route test reaches each address: `quick` is free; `model` sends a 1-token request and times the first token. */
export type RouteTestMode = 'quick' | 'model';

export type RouteTestResult = {
  url: string;
  testedAt: string;
  mode: RouteTestMode;
  /** Attempts made, and how many reached the provider's server. */
  samples: number;
  ok: number;
  /** Milliseconds over the attempts that worked: server reply (quick) or first token (model). Null when none worked. */
  medianMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  /** ok: every attempt worked; slow: well behind the fastest; unstable: some attempts failed; down: none worked. */
  status: 'ok' | 'slow' | 'unstable' | 'down';
  /** The most common failure, if any attempt failed. */
  error: string | null;
};

/** One API address of a provider. The panel address always serves the API too, so it is the first route. */
export type ProviderRoute = { url: string; label: string; panel: boolean; test: RouteTestResult | null };

export type Upstream = {
  id: string;
  name: string;
  platform: Platform;
  baseUrl: string;
  /** The provider's main website: as entered, or worked out from the panel address (websiteAuto). */
  website: string | null;
  websiteAuto: boolean;
  /** The website's favicon as a data: URL (shown only through <img>), or null for a letter badge. */
  icon: { url: string; from: string; site: 'website' | 'panel'; fetchedAt: string } | null;
  /** Every API address: the panel address first, then extra ones (cf., cdn., …). */
  routes: ProviderRoute[];
  route: {
    /** From the last test: the fastest address that answered every attempt. */
    fastest: string | null;
    /** The address to use: the one you pinned, else the fastest, else the panel address. */
    preferred: string;
    pinned: boolean;
    testedAt: string | null;
    mode: RouteTestMode | null;
    /** Stage 4: when the next free quick test is due (ISO), set only when background work is on; null when none is scheduled. */
    nextTestAt?: string | null;
  };

  auth: UpstreamAuthView;
  funding: Funding;
  /** Real USD you paid for one unit of panel balance ($1 or ¥1 as shown). */
  usdPerUnit: number;
  /** Real USD per raw panel unit: the factor every listed and derived price is multiplied by. */
  usdPerRawUnit: number;
  notes: string;
  /** In raw panel units; shown as `balanceRaw × funding.unitsPerRawUnit` in `funding.unit`. */
  balanceRaw: number | null;
  syncing: boolean;
  lastSync: SyncState;
  /** Stage 4: when the next background sync is due (ISO), set only when background work is on; null when it is skipped. */
  nextSyncAt?: string | null;
  counts: UpstreamCounts;
};

export type UpstreamGroup = {
  upstreamId: string;
  name: string;
  description: string;
  /** Null when the panel shows neither a multiplier nor logs that carry one. */
  multiplier: number | null;
  /** One API never lists groups to users, so its group and multiplier are read from usage logs. */
  source: 'api' | 'usage_logs';
  /**
   * Sub2API panels: the group's own name, when the panel shows `name`
   * translated (it gives groups English names to readers who ask in English,
   * as the sync does). Sub2API's group check answers with this one.
   */
  ownName?: string;
  /**
   * Sub2API panels: the group's own type as the panel reports it (its
   * `platform`: anthropic, openai, gemini, antigravity, grok, kimi, zhipu,
   * deepseek, minimax, …, or composite for a mixed group). It decides which
   * API a test request goes to. Not the panel's own type (`Upstream.platform`).
   * Left out when not known: other panel types, a panel that does not send it,
   * or a last sync from before it was read.
   */
  apiType?: string;
  /** Sub2API panels: the group takes only Claude Code clients (`claude_code_only`), so it is never tested. Left out otherwise. */
  claudeCodeOnly?: true;
  modelCount: number;
};

/** USD per 1M tokens, or USD per call for `perRequest`. */
export type PriceComponents = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; perRequest?: number };
export type PriceSource = 'pricing_api' | 'usage_logs' | 'manual' | 'missing';
/**
 * How a price was read from logs:
 * - `log_ratios`: the panel wrote its pricing factors into each log (New API `other`, One API `content`).
 * - `log_costs`: each log carries a per-component cost breakdown (Sub2API `input_cost`, `output_cost`, …).
 * - `least_squares`: fitted to what each request was charged.
 * - `insufficient`: not enough, or not varied enough, logs yet. `cause`
 *   `cache`: some requests reused cached text, which adds a price these
 *   requests cannot separate (input and output alone they could).
 */
export type Derivation =
  | { method: 'log_ratios' | 'log_costs' | 'least_squares'; samples: number; maxErrorPct: number; logIds: string[]; note?: string; fromTest?: boolean }
  | { method: 'insufficient'; samples: number; needed: number; logIds: string[]; note: string; fromTest?: boolean; cause?: 'cache' };

/** A listed price's logs disagree with it from this median difference, either way (signed %, absolute value). */
export const CHARGED_MISMATCH_PCT = 2;

/**
 * What a panel's own logs really charge for a model, when they disagree with
 * its listed price by `CHARGED_MISMATCH_PCT` or more. Worked out from the same
 * logs as `GroupModelPrice.logCheck` (billed requests at the current price):
 * each component the logs give on their own (`method`, as in `Derivation`),
 * and every other component (`scaled`) moved from the list as much as the
 * logs' input (else output) price moved. `method: 'scaled'` means every
 * component is the listed price × (1 + the median difference): the logs gave
 * none on their own, or what they gave did not explain what each request was
 * charged (`note` says which). A quota unit of rounding is not a difference.
 */
export type ChargedPrice = {
  /** Raw panel units per 1M tokens (or per call), group multiplier applied, like `listed`. Leaves out `unknown`. */
  prices: PriceComponents;
  /**
   * The median signed % the logs charge against the listed price (as
   * `logCheck.diffPct`). Null when most requests were charged for what the list
   * shows as free, where no percentage applies.
   */
  diffPct: number | null;
  method: 'log_ratios' | 'log_costs' | 'least_squares' | 'scaled';
  /** Components the logs did not give, moved from the listed price (see above). */
  scaled: Array<keyof PriceComponents>;
  /**
   * Components the logs cannot price yet although the requests use them, and
   * the list cannot be moved by a percentage for (shown as free, or most
   * requests charged for what it shows as free). Left out of `prices`; without
   * input or output the cost is unknown (`GroupModelPrice.real` null).
   */
  unknown?: Array<keyof PriceComponents>;
  /** Billed requests the price was worked out from. */
  samples: number;
  /** Largest difference between these prices and any of those requests, %. */
  maxErrorPct: number;
  logIds: string[];
  note?: string;
  /** One of those requests was a price test. */
  fromTest?: boolean;
  /**
   * Not on a marketplace: the price changed inside the window, and the requests
   * since this time (the first at the newest price) agree with the listed price
   * within `CHARGED_MISMATCH_PCT`. The list is right; costs still use the
   * window's average, which holds the earlier price until it leaves the 4
   * hours. Not a disagreement: Compare prices and Needs attention give it no mark.
   */
  listedSince?: string;
};

export type GroupModelPrice = {
  upstreamId: string;
  group: string;
  /** The model name exactly as the provider spells it. */
  model: string;
  vendor: VendorOrUnknown;
  catalogModelId: string | null;
  billing: 'token' | 'per_request';
  /**
   * Raw panel units per 1M tokens, group multiplier applied: the panel's price
   * list (`pricing_api`), or what its logs work out to for a price the list
   * does not show (`usage_logs`). Never the charged price: see `charged`.
   */
  listed: PriceComponents | null;
  /**
   * USD you actually pay per 1M tokens (or per call): `charged.prices` when the
   * logs disagree with the listed price, else `listed`, × real USD per raw unit.
   * Every cost and margin uses this. Null when no cost is known, including a
   * charged price whose input or output the logs cannot show yet.
   */
  real: PriceComponents | null;
  source: PriceSource;
  derivation?: Derivation;
  /**
   * For a listed price: how the logs' actual charges compare with it (median,
   * signed %), over the billed requests made while it was listed (see
   * `listedChangedAt`). `tests`: how many of them were the dashboard's own
   * price tests whose own charge agrees with the list within
   * `CHARGED_MISMATCH_PCT` (left out when none); `newestAt`: when the newest
   * of them was made (ISO). Servers from before these existed leave both out.
   */
  logCheck?: { samples: number; diffPct: number; tests?: number; newestAt?: string };
  /** For a listed price whose logs disagree with it by `CHARGED_MISMATCH_PCT` or more: what they really charge. */
  charged?: ChargedPrice;
  /**
   * Set on a listed price no billed request has checked yet (fewer than 3 in
   * the window and no price test, counting only requests made while it was
   * listed: see `listedChangedAt`): "Listed only, not confirmed". On a
   * marketplace panel (`seller` would be set: its logs carry channel
   * multipliers) the list is a placeholder, so such a price is not used as a
   * cost at all: `real` is null ("no requests yet").
   */
  listedOnly?: true;
  /**
   * For a listed price, not on a marketplace: when the panel's current listed
   * price began (when a sync first saw it; a change of the group's
   * multiplier counts too). Set when requests made before it were left out
   * of the check: they paid the earlier listing, so they neither confirm nor
   * contradict this one (history, Price changes and the logs still show
   * them). With no request since, the price is `listedOnly` again.
   */
  listedChangedAt?: string;
  /** The requests the price was worked out from or checked against: normally the last 4 hours of them (see PriceWindow). */
  window?: PriceWindow;
  /** Marketplace panels only (logs that carry a channel multiplier): what sellers charged against the official price in the window. */
  seller?: SellerMultiplier;
  /**
   * What each provider key paid for this model in this group, when the logs
   * show at least two keys. An account matched to one of them (OwnAccount.key)
   * costs at its key's price; any other at `real`.
   */
  byKey?: KeyPrice[];
  /**
   * The newest 4-hour average moved by PRICE_MOVE_PCT or more against the
   * previous one (see PriceMove). Set only then, and only when the logs show
   * one key (or none): with several, each key's own move is `byKey[].move`,
   * so a shift of traffic between keys is never a move.
   */
  move?: PriceMove;
  /** The provider said it does not serve this model in this group (see NotServed). */
  notServed?: NotServed;
  observedAt: string;
};

/** How long a "not served" answer is kept before the model may be tested there again. */
export const NOT_SERVED_DAYS = 7;

/**
 * A test request was refused because the provider does not serve the model in
 * this group (Sub2API: "not supported by any configured account in this
 * group"; New API and One API: "no available channel", `model_not_found`).
 * Until it clears, the model is not offered for tests there, not offered as a
 * source for it, and not counted as a missing price. It clears when a later
 * sync shows a request served there, when the panel's price list changes for
 * it, or after NOT_SERVED_DAYS. `message`: the panel's words, cut short.
 */
export type NotServed = { at: string; message: string };

// ---------------------------------------------------------------- Prices from the last 4 hours of logs

/** Costs are the average of what requests really paid over this long: the 4 hours ending at the newest billed request. */
export const PRICE_WINDOW_MS = 4 * 3_600_000;
/** A 4-hour average price (or seller multiplier) that moved this much against the 4 hours before, either way, is flagged, %. */
export const PRICE_MOVE_PCT = 10;

/**
 * The billed requests behind a price. Normally the 4 hours ending at the newest
 * one (PRICE_WINDOW_MS). When those hours hold fewer than 3 (and no price
 * test), it reaches back over the requests charged at the current price, so a
 * quiet provider is still checked: `from` then lies more than 4 hours before `to`.
 */
export type PriceWindow = {
  /** The oldest and the newest request used (ISO). */
  from: string;
  to: string;
  requests: number;
  /** The newest billed request is more than 4 hours older than the sync: show the price "as of `to`". */
  stale: boolean;
  /**
   * average: each request's own exact price (log factors, marketplace prices or
   * cost breakdowns), averaged per part by that part's tokens. fit: worked out
   * from what each request was charged, the way `derivation` or `charged` says.
   */
  method: 'average' | 'fit';
  /** Requests whose own price did not explain their charge, left out of the average. */
  leftOut?: number;
};

/** One seller channel that served a model in the window, on a marketplace panel. Prices in raw panel units per 1M tokens. */
export type ChannelShare = {
  /** The panel's channel id and name, when it gives them. */
  id: string | null;
  name: string | null;
  /** Its multiplier of the official price: paid input ÷ official input. Null when the official price is unknown. */
  multiplier: number | null;
  /** What its requests paid, each part averaged by that part's tokens. */
  prices: PriceComponents;
  requests: number;
  /** Shares of the window's requests and of what they were charged, 0–100. */
  requestShare: number;
  spendShare: number;
  /** Its newest request (ISO). */
  lastAt: string;
};

/**
 * What sellers charged against the official price, over the window. A group's
 * own multiplier (UpstreamGroup.multiplier, e.g. default ×1) is separate and
 * unchanged; this is the seller's, shown beside it as "paid ×0.016".
 */
export type SellerMultiplier = {
  /** Token-weighted average paid input price ÷ token-weighted average official input price. Null when the official price is unknown ("×—"; the cost still works). */
  average: number | null;
  /** The lowest and highest multiplier any request in the window paid. */
  min: number | null;
  max: number | null;
  /** The official price per 1M tokens the multipliers apply to: input, and output when the logs show how output is priced. */
  official: { input: number; output?: number } | null;
  /** logs: written into each request's log; catalog: the dashboard's model catalog. */
  officialFrom: 'logs' | 'catalog' | null;
  /** Requests in the window that carried a channel multiplier. */
  requests: number;
  /** The channels that served it, most requests first. */
  channels: ChannelShare[];
};

/** What one provider key paid for one model in one group, averaged over its own last 4 hours of requests. */
export type KeyPrice = {
  /** The key's identity in this dashboard: the panel's token id, else its name. */
  key: string;
  /** Its name on the panel, when the logs give it. */
  name: string | null;
  /**
   * Raw panel units per 1M tokens (or per call), group multiplier included,
   * under the same rules as the group's price: on a listed price (not a
   * marketplace) the listed price when this key's requests agree with it
   * within CHARGED_MISMATCH_PCT or are fewer than 3, else the average of what
   * they paid; a part they did not use or cannot give is the group's price
   * moved by this key's gap (its input against the group's).
   */
  prices: PriceComponents;
  /** USD an account matched to this key pays: `prices` × real USD per raw unit. Null when its input or output is unknown. */
  real: PriceComponents | null;
  requests: number;
  /** Its newest request (ISO), and whether that is more than 4 hours older than the sync. */
  lastAt: string;
  stale: boolean;
  /** Marketplace panels only: the multipliers this key's requests paid. */
  seller?: { average: number | null; min: number | null; max: number | null };
  move?: PriceMove;
};

/**
 * A move of one series' average price (one group and model, and one key): the
 * newest clock-aligned 4 hours (00:00, 04:00, … UTC) holding at least 3
 * requests whose logs say what they paid, against the previous such 4 hours,
 * when either the price or the seller multiplier moved by PRICE_MOVE_PCT or
 * more. The same measure the Price changes list records for a marketplace
 * (PriceChange.average). Prices in raw panel units per 1M (or per call).
 */
export type PriceMove = {
  /** When the newer 4 hours began (ISO). */
  at: string;
  from: PriceComponents;
  to: PriceComponents;
  /** Signed % of the input price (else the per-call price, else output). */
  changePct: number;
  /** The average seller multiplier, when the logs carry one. */
  multiplier?: { from: number; to: number; changePct: number };
  /** Billed requests in the earlier and the later 4 hours. */
  requests: { before: number; after: number };
};

/** The seller channel that served a request: the panel's channel id and name, or the label it wrote into the log's group. */
export type LogChannel = { id?: string; name?: string };
/** The key (token) a request used on the provider's panel, as the panel names it. Never the key itself. */
export type LogKey = { id?: string; name?: string };
/** What a marketplace panel wrote about a request's price. Prices are raw panel units per 1M tokens. */
export type MarketplaceCharge = {
  /** The seller's multiplier of the official price (a6api `channel_ratio_usd`). */
  multiplier?: number;
  /** The official input price per 1M the multiplier applies to (`official_input_price_micros`). */
  officialInput?: number;
  /** This request's own prices (`marketplace_price_*_micros`). */
  prices?: PriceComponents;
  listingId?: string;
  supplierId?: string;
};

/** One usage-log row, normalised from any platform. */
export type UsageLog = {
  id: string;
  upstreamId: string;
  at: string;
  group: string;
  model: string;
  /** Input tokens excluding cache reads and cache writes. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** What the panel charged, in quota dollars. */
  chargedQuotaUsd: number;
  /** Pricing factors the panel wrote into the log, when it does. */
  ratios?: { model?: number; group?: number; completion?: number; cache?: number; cacheCreation?: number; modelPrice?: number };
  /** One API prints its factors to two decimals, so they are only approximate. */
  ratiosRounded?: boolean;
  /** Sub2API: cost of each component before the multiplier, and the multiplier the request was charged at. */
  componentCosts?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  multiplier?: number;
  /**
   * Sub2API: how the panel billed this request when not per token
   * (`billing_mode`: `per_request`, `image`, `video`, …). Left out for
   * per-token rows, other panels, and rows read before it was kept.
   */
  billingMode?: string;
  /** A request the dashboard sent itself to learn a price (see price tests). */
  test?: boolean;
  /** `group/model` of the derived price this log fed, if any. */
  usedFor?: string;
  /**
   * The seller channel that served it, on panels that say. When the panel wrote
   * something that is not one of its groups into `group` (a6api: "Channel ID
   * 7405"), the log counts for the account's own group and that label is kept here.
   */
  channel?: LogChannel;
  /**
   * Set when the log counts for another group than the one the panel wrote
   * (marketplace.ts `labelLogs`): the group the panel wrote. On a panel that
   * is not a marketplace that count is a guess, so the group of a key's
   * requests (`ProviderKey.groups`) is read from this one.
   */
  labelledFrom?: string;
  /** The provider key it used (New API and One API `token_name`/`token_id`, Sub2API `api_key_id`). */
  key?: LogKey;
  /** Marketplace panels: the seller multiplier and the prices the request paid. */
  marketplace?: MarketplaceCharge;
  /**
   * The panel raised this request's charge to its minimum charge (a6api
   * `minimum_charge`): `before` is what its own price came to, in quota
   * dollars. `chargedQuotaUsd` stays what was charged; a price is checked
   * against `before`, so a floor is not taken for a different price.
   */
  minimumCharge?: { before: number };
  /**
   * Sub2API: the API path the request came in through, as the panel logged
   * it (`inbound_endpoint`: `/v1/messages`, `/v1/chat/completions`,
   * `/v1/responses`, …). It tells which format a group takes (TestFormat).
   * Left out by other panels, older panels, and rows read before it was kept.
   */
  endpoint?: string;
};

// ---------------------------------------------------------------- Price changes

/**
 * A provider changed a group's multiplier, or a model's base price in a group.
 * Found by comparing syncs (the panel's own price list) and by reading the
 * factors each request was charged at in the panel's logs, which also catches
 * changes the price list never showed.
 */
export type PriceChange = {
  id: string;
  upstreamId: string;
  upstreamName: string;
  /** When it took effect: the first request at the new price, or the sync that first saw it. */
  at: string;
  group: string;
  /** Null for a multiplier change, which moves every model in the group. */
  model: string | null;
  change:
    | { kind: 'multiplier'; from: number; to: number }
    | { kind: 'price'; from: PriceComponents; to: PriceComponents; unit: Currency };
  /** Signed % change: of the multiplier, or of the input (or per-call) price. */
  changePct: number;
  /** `sync`: seen in the panel's price list; `logs`: seen in what requests were charged. */
  evidence: Array<'sync' | 'logs'>;
  /** Seen only in logs while the panel's price list still shows the old price. */
  silent: boolean;
  /** Your groups served by this provider group (and selling the model, for a price change). */
  affects: Array<{ groupId: string; groupName: string; share: number }>;
  note?: string;
  /**
   * Marketplace panels: a move of one key's 4-hour average price (clock-aligned
   * 4 hours: 00:00, 04:00, … UTC) by PRICE_MOVE_PCT or more against the
   * previous 4 hours with requests, recorded instead of every per-request
   * change (the same measure as GroupModelPrice.move). `at` is the start of the
   * newer 4 hours. Not set for any other change.
   */
  average?: PriceAverageMove;
};

/**
 * How a 4-hour average moved: billed requests on each side, the average seller
 * multiplier when the logs carry one, and the key whose requests moved (each
 * key's are a series of their own; none when the logs name no key).
 */
export type PriceAverageMove = { requests: { before: number; after: number }; multiplier?: { from: number; to: number; changePct: number }; key?: { key: string; name: string | null } };

/** A model's price and its group's multiplier over time, on one provider. */
export type PriceHistory = {
  unit: Currency;
  /** Steps: each value holds from `at` until the next step. Prices are per 1M tokens, multiplier included. */
  steps: Array<{
    at: string;
    multiplier: number | null;
    /** What the panel charged, in its own unit. */
    listed: PriceComponents | null;
    /** In USD at today's cost of balance. */
    real: PriceComponents | null;
  }>;
  changes: PriceChange[];
  /** Why there is no history, when there is none. */
  note?: string;
};

// ---------------------------------------------------------------- Health

export type HealthWindow = '24h' | '7d';
/** idle: no requests in the window (the provider lists the model, but none of your traffic used it). */
export type HealthStatus = 'healthy' | 'degraded' | 'down' | 'idle';
/** `client` is the customer's own mistake (prompt too long, bad request): never counted against a provider. */
export type ErrorKind = 'rate_limit' | 'server' | 'timeout' | 'auth' | 'client' | 'other';

export type HealthReason =
  | { kind: 'failing'; since: string }
  | { kind: 'low_success'; successPct: number; topKind: ErrorKind | null }
  | { kind: 'errors'; failPct: number; topKind: ErrorKind | null }
  | { kind: 'rate_limited'; pct: number; peak: { fromHourUtc: number; toHourUtc: number; share: number } | null }
  | { kind: 'slow_ttft'; ratio: number; ttftMs: number; best: { upstreamName: string; group: string | null; ttftMs: number } }
  | { kind: 'cache'; hitPct: number; peerPct: number; lossUsd: number | null };

/** One period of an uptime strip, as the page draws it (healthBuckets). */
export type HealthBucket = { at: string; requests: number; failed: number; ttftMs: number | null };
/**
 * A short run of equal periods from `start` (ISO), each `bucketMs` long, and
 * the success rate over all of them. Sent compactly, one array per figure:
 * requests that succeeded, requests that failed, and the median first token
 * in ms (null without one), period by period.
 */
export type HealthStrip = { start: string; bucketMs: number; requests: number[]; failed: number[]; ttftMs: Array<number | null>; successPct: number | null };
/** A strip's periods one by one, each with its start time. */
export function healthBuckets(strip: HealthStrip): HealthBucket[] {
  const start = Date.parse(strip.start);
  return strip.requests.map((requests, index) => ({ at: new Date(start + index * strip.bucketMs).toISOString(), requests, failed: strip.failed[index] ?? 0, ttftMs: strip.ttftMs[index] ?? null }));
}

/** One model in one provider group, from your own Sub2API's traffic through the accounts that buy from it. */
export type HealthRow = {
  upstreamId: string;
  upstreamName: string;
  /** Null when the account's provider group is not chosen yet. */
  group: string | null;
  model: string;
  catalogModelId: string | null;
  status: HealthStatus;
  reasons: HealthReason[];
  /** Requests that succeeded, and that failed on the provider's side. */
  requests: number;
  failed: number;
  errors: Record<Exclude<ErrorKind, 'client'>, number>;
  clientErrors: number;
  /**
   * Failures at this provider that your Sub2API retried on another account,
   * so your customers never saw them. Counted against this provider, never in
   * its success rate. Always set by the server.
   */
  retried?: number;
  successPct: number | null;
  /** Streamed requests only, in ms. */
  ttft: { p50: number; p95: number; samples: number } | null;
  durationP50: number | null;
  /** Output tokens per second after the first token. */
  outputTps: number | null;
  /** Share of prompt tokens read from cache, and written to it. Null when no request used caching. */
  cache: { hitPct: number; writePct: number; promptTokens: number } | null;
  lastOkAt: string | null;
  lastError: { at: string; status: number; kind: ErrorKind; message: string } | null;
  accounts: string[];
  /** What caused the failures, most frequent first. */
  issues: Array<{ kind: ErrorIssueKind; count: number }>;
  /**
   * Whatever the window: the last 2 hours (12 × 10 min), 24 hours (12 × 2 h)
   * and 7 days (7 × 1 day). Null for a model with no requests and no failures
   * in the last 7 days: the page shows "Not used" there, so nothing is sent.
   */
  uptime: { live: HealthStrip; day: HealthStrip; week: HealthStrip } | null;
};

/** `retried`: failures your Sub2API retried on another account (see HealthRow); always set by the server. */
export type HealthTotals = { requests: number; failed: number; retried?: number; successPct: number | null; ttftP50: number | null; cacheHitPct: number | null; statuses: Record<HealthStatus, number> };

export type HealthReport = {
  window: HealthWindow;
  generatedAt: string;
  /** When the traffic behind it was read from your Sub2API (ISO time). Always set by the server. */
  readAt?: string;
  /** What could not be read in full: a bounded read of your traffic, failures not kept. Always set by the server; empty when nothing was left out. */
  notes?: OwnReadNote[];
  rows: HealthRow[];
  totals: HealthTotals;
  providers: Array<HealthTotals & { upstreamId: string; upstreamName: string; status: HealthStatus }>;
  /** Traffic through accounts that match no provider in this dashboard. */
  unattributed: { requests: number; failed: number };
};

// ---------------------------------------------------------------- Errors

/** A failure the provider's own panel recorded (New API error logs, Sub2API's per-key error list). */
/** `channel` and `key` as on UsageLog; `group` follows the same rule (a label that is not one of the panel's groups counts for the account's group). */
/** `labelledFrom`: as on UsageLog, the group the panel wrote when the log counts for another. */
export type ProviderErrorLog = { id: string; upstreamId: string; at: string; group: string | null; model: string; status: number; type: string; message: string; body?: string; channel?: LogChannel; labelledFrom?: string; key?: LogKey };

/** Who caused a failure: the provider, the model vendor behind it, the network between, or your customer. */
export type ErrorCause = 'provider' | 'vendor' | 'network' | 'customer';
export type ErrorIssueKind = 'balance' | 'no_channel' | 'key' | 'rate_limit' | 'provider_error' | 'vendor_overloaded' | 'vendor_error' | 'timeout' | 'network' | 'customer';

/**
 * One failure. own: your customer got it from your Sub2API. panel: in the
 * provider's own log. retried: your Sub2API got it from the provider, then
 * retried the request on another account, so your customer did not see it.
 */
export type ErrorOccurrence = { at: string; source: 'own' | 'panel' | 'retried'; group: string | null; model: string; status: number; message: string; body?: string; account?: string };

/** Failures of one kind with the same message on one provider, grouped like a bug tracker groups crashes. */
export type ErrorIssue = {
  id: string;
  upstreamId: string;
  upstreamName: string;
  kind: ErrorIssueKind;
  cause: ErrorCause;
  title: string;
  action: string;
  /** You have to do something: top up, replace a key, move traffic. */
  urgent: boolean;
  message: string;
  statuses: number[];
  groups: string[];
  models: string[];
  /** Seen by your Sub2API (your customers got the error), and in the provider's own log (it may have retried and hidden it). */
  own: number;
  panel: number;
  /** Seen by your Sub2API at this provider and retried on another account: your customers did not get these. Never part of `own`. Always set by the server. */
  retried?: number;
  firstAt: string;
  lastAt: string;
  /** Seen in the last 15 minutes. */
  ongoing: boolean;
  /** The last 24 hours, one count per hour, oldest first. */
  hourly: number[];
  recent: ErrorOccurrence[];
};

export type ErrorLogState = { upstreamId: string; upstreamName: string; state: 'read' | 'empty' | 'unsupported' | 'unreadable'; note: string; count: number };

export type ErrorReport = {
  window: HealthWindow;
  generatedAt: string;
  /** When your Sub2API's failures were read (ISO time). Always set by the server. */
  readAt?: string;
  /** What could not be read in full: failures not kept while ops monitoring is off, or a bounded read. Always set by the server. */
  notes?: OwnReadNote[];
  issues: ErrorIssue[];
  totals: { own: number; panel: number; retried?: number; byCause: Record<ErrorCause, number>; urgent: number; ongoing: number };
  logs: ErrorLogState[];
  /** Failures through accounts that match no provider here. */
  unattributed: number;
};

// ---------------------------------------------------------------- Price tests

/** Where a price or speed test request goes: Claude's format (`/v1/messages`) or OpenAI's chat completions (`/v1/chat/completions`). */
export type TestRequestApi = 'messages' | 'chat_completions';

/**
 * How the test requests of a Sub2API group are sent when the dashboard does
 * not know its type (the panel's own type, such as "raccoon"), or the panel
 * gives it none (the owner's ask, 10 Dec 2026).
 * - `type`: a choice applies to every group of this type on the provider;
 *   `group`: to this one group (the panel gives it no type).
 * - `api`: the format used; null while nothing picked one, and the model is not tested.
 * - `picked`: your choice (`yours`); the panel's own logs (`logs`: billed
 *   requests in `seenIn` came in through that format, test requests
 *   included); the model's name (`name`: Claude models Claude's format,
 *   OpenAI models OpenAI's); null: not picked.
 */
export type TestFormat = { type?: string; group?: string; api: TestRequestApi | null; picked: 'yours' | 'logs' | 'name' | null; seenIn?: string };

export type ProbeCandidate = {
  group: string;
  model: string;
  /**
   * Why it is offered: no price yet (`missing`), the cheapest listed price of
   * its group not checked yet (`spot_check`), or any other model the
   * provider offers, its price known already, to test again (`known`).
   * Every model of every group is offered (the owner's rule, 9 Dec 2026).
   */
  reason: 'missing' | 'spot_check' | 'known';
  /**
   * How many requests a test sends it when "Requests per model" is left on
   * Automatic: what its price still needs (service.ts autoTestRequests).
   */
  requests: number;
  /** Rough real cost of the test requests, in USD. */
  estimateUsd: number;
  /** Set when the model cannot be tested this way (per-call image models, a Sub2API group type that is not tested, …): why, in plain words. */
  skip?: string;
  /** The provider said it does not serve it there: shown, not offered (`skip` says so). */
  notServed?: NotServed;
  /** Sub2API groups of a type the dashboard does not know, or with none: the format its test requests use, and how it was picked (TestFormat). */
  format?: TestFormat;
  /**
   * Its cache price is not known and a price test can find it: “Find cache
   * prices” adds two requests that share one long prompt, the first to
   * write the cache and the second to read it (CACHE_PROMPT_TOKENS). Only
   * where the panel's logs show what each part of a request cost (Sub2API,
   * New API with its factors): a total alone cannot separate a cache price.
   */
  cacheable?: true;
  /** Estimated USD for the two extra cache-pricing requests, separate from speed measurements. */
  cacheEstimateUsd?: number;
  /**
   * "Measure speed and cache" (Test prices; the owner's ask, 13 Dec 2026):
   * what measuring it adds, the same requests as its quick test (the Test
   * button): how many, and their rough real cost in USD. Left out for a model
   * charged per call or one that cannot be tested this way.
   */
  measure?: { requests: number; estimateUsd: number };
};

/**
 * A Sub2API provider group whose models the panel does not list (no model
 * plaza or channel entry names one): a price test can ask the panel which
 * models it serves, with a temporary key (`GET /v1/models`, which calls no
 * model and costs nothing). `empty`: no model is known in it at all (not
 * even from its logs). `found`: what an earlier ask found, and when (ISO).
 * `skip`: why it cannot be asked.
 */
export type FindableGroup = { group: string; empty: boolean; found?: { count: number; at: string }; skip?: string };

/**
 * Finding models (Model discovery on a provider's page, and the daily discovery; the owner's rule, 9 Dec 2026).
 * A run that only asks groups which models they serve takes up to this many groups; a run with paid
 * requests keeps to PROBE_RUN_LIMITS.groups.
 */
export const FIND_GROUPS_PER_RUN = 8;
/** The spend limit a run that only finds models is sent with: each key gets the smallest cap ($0.001) and no paid request is sent. */
export const FIND_SPEND_USD = 0.01;
/** The last daily model discovery of one provider (UPSTREAMS_FIND_MODELS_DAILY). */
export type DailyFind = {
  at: string;
  /** False: it stopped early or could not start; `message` says why, and it is tried again after FIND_MODELS_RETRY_MS. */
  ok: boolean;
  /** Groups asked, and groups whose answer named at least one model. */
  groups: number;
  found: number;
  message?: string;
};

export type ProbePlan = {
  upstreamId: string;
  platform: Platform;
  candidates: ProbeCandidate[];
  /** Sub2API panels: groups whose models can be found by asking the panel (left out elsewhere). */
  findable?: FindableGroup[];
  /** Sub2API panels: the last daily model discovery, and when the next is due (whether it runs at all: UpstreamsMeta.findModelsDaily). */
  daily?: { last?: DailyFind; nextAt: string | null };
  /** Real USD value of the panel balance, to check the test is affordable. */
  balanceUsd: number | null;
};

/**
 * A client token: made by the console for each click (random, 22 characters),
 * so a click sent twice starts one change, and a reply that never arrived can
 * be found again with `GET own/log?client=<token>`.
 */
export const clientTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/, 'This request has no valid client token. Reload the page and try again.');
/** The hash of a preview (SHA-256, hex): apply, retry, undo and tests send the one they showed. */
export const planHashSchema = z.string().regex(/^[0-9a-f]{64}$/, 'This preview is not valid any more. Load it again.');

/** The most one price test or model speed test may spend, in USD (the owner's decision, 4 Dec 2026). */
export const MAX_TEST_SPEND_USD = 5;
/**
 * A name a provider's panel gave (a provider group, a model, a key), kept exactly as given: never trimmed,
 * since panels keep spaces at the ends of names (panshiapi has three groups whose names end with one, 9 Dec 2026)
 * and every lookup matches the name as the panel gives it. Only a blank name is refused.
 */
export const panelName = (max: number, blank = 'Required') => z.string().max(max).refine(value => value.trim().length > 0, blank);

/**
 * What one run of price tests covers at most: provider groups, test requests,
 * and about how many seconds its requests take, sent the Settings' number at
 * a time over all its groups. Raised for testing many models at once (13 Dec
 * 2026, the owner's ask: from 3 groups, 40 requests and 60 s; 12 requests
 * one at a time before that).
 */
export const PROBE_RUN_LIMITS = { groups: 6, requests: 160, seconds: 150 } as const;
/**
 * How many of a run's test requests are in flight at once by default, over
 * all its provider groups (price tests and quick tests; 13 Dec 2026), and the
 * most Settings allow (`testRequestsAtOnce`). Each group's first request goes
 * alone, then each model's first, then the rest; the first of a shared prompt
 * (a cache pair, a model's speed and cache requests) before those that read
 * it. A panel that refuses requests for too many at once gets fewer at once,
 * and that number is kept for its next runs for a day.
 */
export const PARALLEL_TEST_REQUESTS = 8;
export const MAX_PARALLEL_TEST_REQUESTS = 16;
/**
 * The most requests a price test sends one model ("Requests per model" in
 * Test prices; the owner's ask, 9 Dec 2026). Left out, each model gets what
 * it needs (ProbeCandidate `requests`).
 */
export const MAX_REQUESTS_PER_MODEL = 6;

/** Models to test (at most 50 a plan; the console sends the rest in later runs). Empty when a run only finds models. */
const probeItemsSchema = z.array(z.object({ group: panelName(120), model: panelName(200) })).max(50);
/** The most groups one plan may ask for their models (the runs after it take the rest). */
export const MAX_PROBE_FIND = 50;
/** Sub2API provider groups whose models to find (FindableGroup), by name. */
const probeFindSchema = z.array(panelName(120)).max(MAX_PROBE_FIND);
const testSpendSchema = z.number().positive('Enter a limit above $0').max(MAX_TEST_SPEND_USD, `At most $${MAX_TEST_SPEND_USD} a test`);

/**
 * POST …/:id/probe/plan: the price tests to preview, and the groups whose models to find. Temporary keys are always deleted afterwards.
 * `requestsPerModel`: the owner's own count for every model tested; left out, each gets what it needs (Automatic).
 */
export const probePlanInputSchema = z.object({
  items: probeItemsSchema, find: probeFindSchema.optional(), maxSpendUsd: testSpendSchema,
  /** Also find cache prices: two more requests for each model whose cache price a test can find (ProbeCandidate `cacheable`). */
  cache: z.boolean().optional(),
  /**
   * Measure speed and cache: each model also gets its quick test's requests
   * (ProbeCandidate `measure`), whose figures fill the price table's Latency,
   * TTFT, Cache and Speed as the Test button's do.
   */
  measure: z.boolean().optional(),
  requestsPerModel: z.number().int().min(1).max(MAX_REQUESTS_PER_MODEL, `At most ${MAX_REQUESTS_PER_MODEL} requests per model`).optional(),
});
export type ProbePlanInput = z.infer<typeof probePlanInputSchema>;
/** POST …/:id/probe (Stage 3): the same, with the preview's hash and the click's client token. */
export const probeApplyInputSchema = probePlanInputSchema.extend({ planHash: planHashSchema, clientToken: clientTokenSchema });
export type ProbeApplyInput = z.infer<typeof probeApplyInputSchema>;

/** What is left of today's test budgets (UTC day), and the limits they come from. */
export type SpendBudget = { providerLeftUsd: number; globalLeftUsd: number; limits: SpendLimits };

/**
 * A run of price tests worked out before anything is sent: its requests in
 * order (temporary keys, test requests, log reads, key deletes), what it may
 * spend, and the hash Send must carry.
 */
export type ProbeRunPlan = {
  upstreamId: string;
  steps: ChangeStep[];
  warnings: string[];
  /** The items this run tests (at most PROBE_RUN_LIMITS), those left for another run, and those that cannot be tested this way. */
  items: Array<{ group: string; model: string }>;
  later: Array<{ group: string; model: string }>;
  skipped: Array<{ group: string; model: string; reason: string }>;
  /** Groups whose models this run finds (FindableGroup), and those left for another run. Left out when none were asked for. */
  find?: string[];
  findLater?: string[];
  /** Rough real cost of the run, in USD. */
  estimateUsd: number;
  /** How many paid requests the run sends in all (price, cache and speed requests). Always set by the server (14 Dec 2026). */
  requests?: number;
  /** About how long the run takes, for the dialog ("about N s"). */
  aboutSeconds: number;
  /** How many of its requests are in flight at once at most: Settings, or fewer when the panel refused more lately. */
  atOnce?: number;
  /**
   * What the run may spend: the limit, capped by what is left of today's
   * budgets. It is held while the run is sent (so nothing else can use it
   * meanwhile) and split into the temporary keys' spending caps on the panel;
   * afterwards only what the panel shows it charged counts.
   */
  capUsd: number;
  budget: SpendBudget;
  blocked: string | null;
  hash: string;
};

/**
 * What a price or speed test was charged, as the panel shows it: its own log
 * rows for the test's requests, or a temporary key's own used counter. Never
 * an estimate, a key's spending cap or the run's limit.
 * - `known`: every request's charge was read from the panel.
 * - `pending`: some request's charge is not shown yet (a reply timed out and
 *   no log row lists it, and the key's counter could not be read). `usd` and
 *   `raw` are then what is known so far; a later read of the panel's logs
 *   fills the rest in (`settledAt`).
 * - `unknown`: still pending after the days its charge is looked for
 *   (SETTLE_DAYS), so it is closed as not known: the panel's logs no longer
 *   show it. Final; `usd` and `raw` stay what was shown, nothing is added.
 */
export type TestSpend = {
  state: 'known' | 'pending' | 'unknown';
  /** What the panel charged, in real USD and in its own unit. */
  usd: number;
  raw: number;
  /** Where the amounts were read: the panel's log rows, or a key's own used counter. */
  from: Array<'logs' | 'counter'>;
  /** Pending or unknown: why, in plain words. */
  why?: string;
  /** Pending: the spending caps (USD) on the panel of the keys whose charge is not known. A limit on the panel, never counted as spent. */
  capUsd?: number;
  /** When a later read of the panel's logs filled the charge in, or closed it as not known (ISO). */
  settledAt?: string;
};

/**
 * One test request whose panel billed far more tokens than it had: input in
 * all (plain, cache read and cache write) at least twice the size the
 * request was built to and 1,000 tokens more, or output above its
 * `max_tokens`. Only the parts that went over are set. Real numbers from the
 * panel's own log row, never a guess. `largest`: which request the row belongs
 * to is not certain (New API and One API rows are paired by model, time and
 * tokens), so it was held to the largest of its model's requests, which is
 * true whichever it belongs to. `output.thinking`: the reply showed thinking
 * but not how much, and some vendors do not hold thinking to `max_tokens`.
 */
export type BilledRequest = {
  input?: { billed: number; sized: number };
  output?: { billed: number; maxTokens: number; thinking?: true };
  largest?: true;
  /** Marketplace panels: the seller (its supplier id) and the channel, as the row names them. */
  seller?: string;
  channel?: string;
};

/** A tested model's requests that were billed far more tokens than they had, and one plain sentence saying so. */
export type BilledTokens = { group: string; model: string; note: string; requests: BilledRequest[] };

export type ProbeResult = {
  /**
   * Per 1M tokens (or per call): `listed` is the panel's price list (or the price
   * worked out from logs for a model it does not list), `charged` what the logs
   * charge when they disagree with the list, and `real` the price now used, in USD.
   */
  items: Array<{ group: string; model: string; ok: boolean; message: string; requests: number; listed?: PriceComponents; charged?: PriceComponents; real?: PriceComponents; billed?: BilledTokens; cache?: string }>;
  requests: number;
  /** Charged by the panel, in its own unit, and in real USD: what it shows so far (`spend`). */
  spentRaw: number;
  spentUsd: number;
  /** Stage 3: how the charge was read, and whether it is known yet. */
  spend?: TestSpend;
  keys: { created: string[]; deleted: boolean };
  /** Stage 3: the change-log entry of this run. */
  changeId?: string;
  /** Stage 3: temporary keys that could not be deleted. The change log offers Clean up for them. */
  leftover?: Array<{ name: string; keyId: string | null }>;
  /** Stage 3: one note per marketplace item ("served by one seller's channel …"). */
  marketplace?: string[];
  /** Groups whose models the run asked the panel for: the models it named, or why none were found. */
  found?: Array<{ group: string; ok: boolean; models: string[]; message: string }>;
};

/**
 * What a model's cache did in a quick test: the share of the prompt the
 * panel served from the cache on the requests after the first (which writes
 * it). `hit`: most of it (50% or more), `partial`: some, `miss`: none,
 * `unknown`: neither the replies nor the panel's logs said, `not_tested`:
 * fewer than two requests were answered.
 */
export type ModelTestCache = {
  state: 'hit' | 'partial' | 'miss' | 'unknown' | 'not_tested';
  /** Cached tokens read ÷ prompt tokens, over the requests after the first, in %. */
  hitPct: number | null;
  readTokens: number; writeTokens: number;
};

/**
 * The newest quick test of one model in one provider group (the button at
 * the right of its row): QUICK_TEST requests of one long prompt, the first
 * writing the cache. Times are medians over the requests answered, in ms:
 * to the first token (`ttftMs`), to the end (`latencyMs`); `tokensPerSec`
 * is output tokens ÷ the time after the first token.
 */
export type ModelTest = {
  group: string; model: string; at: string; changeId: string;
  api: 'messages' | 'chat_completions';
  requests: number; answered: number;
  ttftMs: number | null; latencyMs: number | null; tokensPerSec: number | null;
  /** Median output tokens a reply had. */
  outputTokens: number | null;
  cache: ModelTestCache;
  /** Why it gave no figure (refused, no reply, …), in plain words. */
  message?: string;
  /** Answered, but a figure could not be worked out: why, in plain words (replies with no text to time). */
  note?: string;
  /** What the panel showed it charged, in USD, when known. */
  spentUsd?: number;
};

/** POST …/:id/model-test: the quick test as it came out, its change-log entry and what the panel showed it charged. */
export type ModelTestResult = {
  test: ModelTest; changeId: string; spentUsd: number; spend: TestSpend;
  /** Temporary keys that could not be deleted. The change log offers Clean up for them. */
  leftover: Array<{ name: string; keyId: string | null }>;
  billed?: BilledTokens;
  /**
   * The Test button is Test prices for one model (14 Dec 2026): what that
   * price test found, as Test prices shows it (its price, the charge, the
   * keys). Left out on tests run before.
   */
  price?: ProbeResult;
};

/**
 * Sync all (POST /sync-all): how many providers started syncing now, how many
 * were syncing already, and the ones left out, each with why.
 */
export type SyncAllResult = {
  started: number;
  already: number;
  skipped: Array<{ id: string; name: string; why: string }>;
};

export type UpstreamDetail = {
  upstream: Upstream;
  groups: UpstreamGroup[];
  prices: GroupModelPrice[];
  /** The panel reads one sync makes, so it is clear what the dashboard asks for. */
  endpoints: Array<{ path: string; note: string }>;
  platformVersion: string | null;
  /** The newest quick test of each model in each group (ModelTest). */
  modelTests?: ModelTest[];
};

export type LogPage = { items: UsageLog[]; total: number };

export type ConnectionTest = {
  ok: boolean;
  message: string;
  platformVersion?: string;
  account?: string;
  balanceRaw?: number;
  groupsVisible?: number;
  /** How the panel shows money, when it says (New API `/api/status`). */
  display?: { unit: Currency; unitsPerRawUnit: number };
  /** The panel's own published top-up price, offered as a first purchase. */
  topUpHint?: TopUpPurchase;
};

/*
 * Connect: handing a sign-in made by hand in the browser to the server, for
 * Sub2API panels whose sign-in has a captcha. The console mints a ticket, the
 * extension (extensions/provider-connect) opens the panel's sign-in page, and
 * after the owner signs in it posts that tab's session to the ticket's
 * capture URL. The server refreshes it at once, so it owns a pair the
 * browser never saw.
 */

/** The Connect extension's ID, fixed by the `key` in its manifest. */
export const PROVIDER_CONNECT_EXTENSION_ID = 'kaenonhiabgpccaiobgbdeaaflppmgoi';
/** The only pages the extension takes a connect from: the console in development and in production. */
export const PROVIDER_CONNECT_DASHBOARD_ORIGINS: readonly string[] = Object.freeze(['http://localhost:5174', 'https://console.kineticrouter.com']);
/** The public path prefix of the capture route. It sits outside the session middleware (apps/bff/src/app.ts, isPublicPortalPath). */
export const PROVIDER_CONNECT_CAPTURE_PREFIX = '/portal/v1/upstreams-connect/';
/** How long a ticket lasts. It is used once. */
export const PROVIDER_CONNECT_TICKET_TTL_MS = 10 * 60_000;
/** The largest capture body the server reads. */
export const PROVIDER_CONNECT_MAX_BODY_BYTES = 16 * 1024;

/**
 * POST /portal/v1/admin/upstreams/:id/connect (live mode only; demo mode
 * answers 409 CONNECT_LIVE_ONLY). The secret is returned this once; the
 * server keeps only its SHA-256.
 */
export type ConnectTicket = {
  ticketId: string;
  /** 32 random bytes, base64url (43 characters). */
  secret: string;
  /** Where the extension posts the sign-in: `<dashboard origin>/portal/v1/upstreams-connect/<ticketId>`. */
  captureUrl: string;
  /** `<panel origin>/login`, opened in a new tab. */
  panelLoginUrl: string;
  panelOrigin: string;
  providerName: string;
  /** ISO time, 10 minutes after the ticket was made. */
  expiresAt: string;
  /**
   * 'chrome': the sign-in stays in this Chrome (BrowserRelay): the extension
   * asks Chrome to let it reach the panel, checks the sign-in itself, and
   * sends the server only the account, never a token. Left out: the sign-in
   * is handed to the server, as before.
   */
  keptIn?: 'chrome';
};

/** GET /portal/v1/admin/upstreams/:id/connect/:ticketId. The console polls it every 2 s. */
export type ConnectStatus = {
  state: 'waiting' | 'connected' | 'failed' | 'expired';
  /** The panel's email or user ID, once connected. */
  account: string | null;
  /** A plain-words failure, or a warning such as a different account from the provider's saved email. */
  message: string | null;
};

/**
 * The capture route's reply on success. Tokens are never echoed. A sign-in
 * kept in Chrome also gets `relay`: the secret the extension then checks in
 * with (returned this once; the server keeps only its SHA-256), and where.
 */
export type ConnectCaptureResult = { state: 'connected'; account: string; relay?: RelayPairing };

/*
 * BrowserRelay (9 Dec 2026): for Sub2API panels that tie each sign-in to one
 * browser (session binding) and have a captcha, so neither a password
 * sign-in by the server nor Connect works. The sign-in stays in the owner's
 * Chrome; the extension checks in with the server (poll), makes the panel
 * calls the server queues from that Chrome, and posts the replies back
 * (result). Only the calls in PROVIDER_RELAY_ROUTES are ever made, on the
 * provider's own panel; never a sign-in, sign-out, password or payment path.
 */

/** The public path prefix of the relay routes: `${prefix}poll` and `${prefix}result`. Outside the session middleware, like the capture route. */
export const PROVIDER_RELAY_PREFIX = '/portal/v1/upstreams-relay/';
/** How long a poll waits for work before answering with none. */
export const PROVIDER_RELAY_POLL_WAIT_MS = 20_000;
/** The largest panel reply the extension sends back (and the server reads). */
export const PROVIDER_RELAY_MAX_REPLY_BYTES = 8 * 1024 * 1024;
/** The largest request body the server queues for the panel. */
export const PROVIDER_RELAY_MAX_REQUEST_BYTES = 64 * 1024;
/** At most this many providers checked in for by one poll. */
export const PROVIDER_RELAY_MAX_PAIRINGS = 50;
/** The request headers passed on to the panel; the extension adds the sign-in itself. */
export const PROVIDER_RELAY_HEADERS: readonly string[] = Object.freeze(['accept', 'accept-language', 'content-type', 'idempotency-key']);
/**
 * Every panel call the relay makes: a method and an exact path from the
 * panel root, where `:id` is a number. Any query string is allowed.
 */
export type RelayRoute = { method: 'GET' | 'POST' | 'DELETE'; path: string };
export const PROVIDER_RELAY_ROUTES: ReadonlyArray<Readonly<RelayRoute>> = Object.freeze(([
  { method: 'GET', path: '/api/v1/auth/me' },
  { method: 'GET', path: '/api/v1/user/profile' },
  { method: 'GET', path: '/api/v1/groups/available' },
  { method: 'GET', path: '/api/v1/groups/rates' },
  { method: 'GET', path: '/api/v1/model-plaza' },
  { method: 'GET', path: '/api/v1/channels/available' },
  { method: 'GET', path: '/api/v1/usage' },
  { method: 'GET', path: '/api/v1/usage/errors' },
  { method: 'GET', path: '/api/v1/keys' },
  { method: 'GET', path: '/api/v1/keys/:id' },
  { method: 'POST', path: '/api/v1/keys' },
  { method: 'DELETE', path: '/api/v1/keys/:id' },
] satisfies RelayRoute[]).map(route => Object.freeze(route)));

/** Whether a panel call is one the relay makes (`path` from the panel root, with or without its query). */
export function relayRouteAllowed(method: string, path: string): boolean {
  if (typeof method !== 'string' || typeof path !== 'string' || path.length > 2048) return false;
  const mark = path.indexOf('?');
  const bare = mark < 0 ? path : path.slice(0, mark);
  if (!bare.startsWith('/api/v1/') || /[\\#%]|\/\.|\/\//.test(bare)) return false;
  return PROVIDER_RELAY_ROUTES.some(route => route.method === method.toUpperCase()
    && new RegExp(`^${route.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(':id', '[0-9]{1,20}')}$`).test(bare));
}

/** What the capture route returns with a sign-in kept in Chrome. */
export type RelayPairing = { providerId: string; secret: string; pollUrl: string; resultUrl: string };

/** One panel call for the extension to make. `path` is from the panel root, query included. */
export type RelayJob = {
  jobId: string;
  providerId: string;
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  /** Only PROVIDER_RELAY_HEADERS, lower case. */
  headers: Record<string, string>;
  body: string | null;
  /** How long the panel has to answer. */
  timeoutMs: number;
};

/** POST …/poll: the providers this Chrome checks in for. */
export const relayPollInputSchema = z.object({
  pairings: z.array(z.object({
    providerId: z.string().min(1).max(100),
    secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'This is not a relay secret.'),
  })).min(1).max(PROVIDER_RELAY_MAX_PAIRINGS),
});
export type RelayPollInput = z.infer<typeof relayPollInputSchema>;
/** Its reply: the calls to make now, and the providers whose pairing the server no longer has (the extension forgets them). */
export type RelayPollResult = { jobs: RelayJob[]; forget: string[] };

/**
 * The headers a result names its pairing with (provider ID and secret), so
 * the server checks the pairing before it reads a reply of up to 8 MiB.
 */
export const PROVIDER_RELAY_PAIRING_HEADERS = Object.freeze({ provider: 'x-kr-relay-provider', secret: 'x-kr-relay-secret' });

/**
 * POST …/result, with the pairing in PROVIDER_RELAY_PAIRING_HEADERS: how one
 * call went. `reply`: the panel answered (any status). `failed`: it did
 * not, or the extension refused to make it (`refused`: never sent).
 */
export const relayResultInputSchema = z.object({
  jobId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  outcome: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('reply'), status: z.number().int().min(100).max(599), contentType: z.string().max(200), body: z.string() }),
    z.object({ kind: z.literal('failed'), failure: z.enum(['unreachable', 'timeout', 'too_large', 'refused', 'redirected']), message: z.string().max(300) }),
  ]),
});
export type RelayResultInput = z.infer<typeof relayResultInputSchema>;

/**
 * What a dashboard page sends the extension, with
 * chrome.runtime.sendMessage(PROVIDER_CONNECT_EXTENSION_ID, message, callback).
 * Cancel names the ticket it is for, so a dialog forgets only its own
 * connect, never a newer one started from another console tab; a bare cancel
 * forgets whatever is waiting. The extension counts a ticket's 10 minutes from
 * when it arrives, since `expiresAt` comes from the server's clock.
 */
export type ProviderConnectMessage =
  | { type: 'kr-connect/ping' }
  | { type: 'kr-connect/start'; ticket: ConnectTicket }
  | { type: 'kr-connect/cancel'; ticketId?: string };

/**
 * The extension's reply. Ping answers with its version; start and cancel
 * answer ok, or an error in plain words. No reply (chrome.runtime.lastError)
 * means the extension is not installed.
 */
export type ProviderConnectReply = { ok: true; version?: string } | { ok: false; error: string };

export type CompareSource = {
  upstreamId: string;
  upstreamName: string;
  platform: Platform;
  group: string;
  multiplier: number;
  model: string;
  source: PriceSource;
  billing: 'token' | 'per_request';
  real: PriceComponents;
  realBlended: number | null;
  /** Margin on the blended price, as a percentage of the selling price. */
  marginPct: number | null;
  /**
   * When the logs disagree with a listed price (`GroupModelPrice.charged`): their
   * median difference, signed %, or null when the list shows it as free.
   * `real` is then what the logs charge. Never set on a marketplace (`marketplace`).
   */
  logCheckPct?: number | null;
  /**
   * The provider is a marketplace: its logs carry seller multipliers
   * (GroupModelPrice.seller), so its price list is a placeholder and `real` is
   * the 4-hour average of what requests paid, or nothing.
   */
  marketplace?: true;
  /** A listed price no request has confirmed yet (GroupModelPrice.listedOnly). */
  listedOnly?: true;
  /**
   * A listed price that requests made at it agreed with (GroupModelPrice.logCheck
   * within `CHARGED_MISMATCH_PCT`, no `charged`): `real` is the listed price.
   * Never set on a marketplace.
   */
  confirmed?: true;
  /**
   * The price changed to what the list shows inside the window
   * (GroupModelPrice.charged.listedSince, ISO): `real` is still the 4-hour
   * average of what requests paid. Never set on a marketplace.
   */
  listedSince?: string;
  /** The provider said it does not serve the model in this group: not a source (`realBlended` and `marginPct` null). */
  notServed?: NotServed;
};

export type CompareRow = {
  /**
   * The row's ID: a catalog model ID, or for a model the selling group sells
   * that is not in your catalog (`notInCatalog`), its name key (`raw:…`, as
   * My groups joins it).
   */
  catalogModelId: string;
  name: string;
  /** Who makes the model; `unknown` only for a model not in your catalog whose name says nothing. */
  vendor: VendorOrUnknown;
  lifecycle: 'active' | 'deprecated';
  /**
   * A model the selling group sells that is not in your catalog (9 Dec 2026):
   * the provider groups that list a model of the same name (modelKey), and no
   * official price. Those are no longer listed among the names not in the catalog.
   */
  notInCatalog?: true;
  /** What the chosen group of your Sub2API earns per 1M tokens, in USD. Null when that group does not sell the model. */
  sell: PriceComponents | null;
  sellBlended: number | null;
  sources: CompareSource[];
  /** Index into `sources` of the lowest blended real cost. */
  cheapest: number | null;
};

export type UnmatchedModel = {
  upstreamId: string; upstreamName: string; group: string; model: string; vendor: VendorOrUnknown;
  /** As `CompareSource.logCheckPct`: its costs still use what the logs charge, though it is not in the catalog. */
  logCheckPct?: number | null;
  /** As `CompareSource.marketplace`. */
  marketplace?: true;
};

export type CompareReport = {
  generatedAt: string;
  /** When your Sub2API's selling prices were read (ISO time). Always set by the server. */
  readAt?: string;
  blend: Blend;
  usdPerCny: number;
  /** The group of your Sub2API whose prices are the selling side. */
  sellingGroup: { id: string; name: string; multiplier: number } | null;
  rows: CompareRow[];
  unmatched: UnmatchedModel[];
};

/** How many provider groups Compare prices shows for each model at first, cheapest real cost first; “Show all” lists the rest. */
export const COMPARE_SHOWN = 5;
/** How many model names not in your catalog Compare prices lists at once, those the most provider groups list first. */
export const UNMATCHED_SHOWN = 50;
/** How many provider groups each of those names lists by name; the rest are counted. */
export const UNMATCHED_OFFERS_SHOWN = 5;

/** A provider group's price in Compare prices' reply: `serving` when it serves the model in the selling group now. */
export type CompareViewSource = CompareSource & { serving?: true };

export type CompareViewRow = Omit<CompareRow, 'sources' | 'cheapest'> & {
  /** Some of the provider groups that list this model (`CompareView.filter` says which), cheapest real cost first. */
  sources: CompareViewSource[];
  /** Index into `sources` of the lowest blended real cost of all, or null when that one is not in `sources`. */
  cheapest: number | null;
  /** Every provider group that lists this model, at every provider. */
  total: number;
  /** Of those, the ones with a known price (a blended cost, or a price per call), leaving out those that said they do not serve it. */
  priced: number;
};

/** A model name not in your catalog, with the provider groups that list it. */
export type UnmatchedName = {
  model: string; vendor: VendorOrUnknown;
  /** The first few that list it (UNMATCHED_OFFERS_SHOWN); `offeredByTotal` counts them all. */
  offeredBy: Array<{ upstreamId: string; upstreamName: string; group: string }>;
  offeredByTotal: number;
};

/** A price the panel's own logs disagree with (`CompareSource.logCheckPct`), in your catalog or not. */
export type ChargedListing = { upstreamId: string; upstreamName: string; group: string; model: string; logCheckPct: number | null };

/**
 * GET …/compare: Compare prices as the page shows it, its size bounded
 * however many providers there are.
 * - Neither `model` nor `upstreamId`: each catalog model's COMPARE_SHOWN
 *   cheapest provider groups, and any serving it in the selling group now.
 * - `upstreamId` (`?provider=`): that provider's groups for each model, and
 *   any serving it now.
 * - `model` (`?model=`, a row's `catalogModelId`): that model alone, with every
 *   provider group that lists it (“Show all”).
 */
export type CompareView = Omit<CompareReport, 'rows' | 'unmatched'> & {
  filter: { model: string | null; upstreamId: string | null; shown: number };
  rows: CompareViewRow[];
  /** Model names not in your catalog: at most UNMATCHED_SHOWN, those the most provider groups list first. */
  unmatched: UnmatchedName[];
  /** How many such names there are in all. */
  unmatchedTotal: number;
  /** Every price whose panel's logs disagree with its list, whatever `rows` shows: Needs attention lists each one. */
  charged: ChargedListing[];
  /** The providers that are marketplaces (`CompareSource.marketplace`), by ID. */
  marketplaces: string[];
};

export type Blend = { input: number; output: number };

/** What customers pay for balance on your Sub2API: e.g. $15 buys 200 credits, 1 credit = $1 of balance. */
export type SellPrice = { paid: Money; credits: number };

export type DashboardSettings = {
  /** Goes up by one with every save. A save must send the revision it was read at, or it answers 409. */
  revision: number;
  usdPerCny: number;
  blend: Blend;
  sell: SellPrice;
  /** Provider model name (lower case) → catalog model ID. */
  mappings: Record<string, string>;
  /**
   * What price tests and model speed tests may spend (Settings). Left out
   * (settings saved before Stage 3): DEFAULT_SPEND_LIMITS; read it with
   * `spendLimitsOf`.
   */
  spend?: SpendLimits;
  /** How many requests a quick test sends (Settings). Left out: DEFAULT_QUICK_TEST_REQUESTS; read it with `quickTestRequestsOf`. */
  quickTestRequests?: number;
  /** How many test requests are in flight at once (Settings). Left out: PARALLEL_TEST_REQUESTS; read it with `testRequestsAtOnceOf`. */
  testRequestsAtOnce?: number;
};

/**
 * Quick tests (the button at the right of a model's row): how many requests
 * one sends by default, and at most. Two or more test the cache: the first
 * writes it, the rest read it.
 */
export const DEFAULT_QUICK_TEST_REQUESTS = 3;
export const MAX_QUICK_TEST_REQUESTS = 10;
/** The number of requests a quick test sends: the saved one, else the default. */
export const quickTestRequestsOf = (settings: Pick<DashboardSettings, 'quickTestRequests'>): number => settings.quickTestRequests ?? DEFAULT_QUICK_TEST_REQUESTS;
/** How many test requests are in flight at once: the saved number, else the default. */
export const testRequestsAtOnceOf = (settings: Pick<DashboardSettings, 'testRequestsAtOnce'>): number => settings.testRequestsAtOnce ?? PARALLEL_TEST_REQUESTS;
/**
 * The prompt a cache test sends, in tokens: above the largest minimum a
 * cache needs (4,096 tokens for some Claude models; 1,024 for OpenAI's; 512
 * for the newest Claude models), so any model that caches can.
 */
export const CACHE_PROMPT_TOKENS = 4_600;

/**
 * Spend limits for price tests and model speed tests, in USD: one test at
 * most `perTestUsd` (never above MAX_TEST_SPEND_USD), each provider at most
 * `perProviderDayUsd` a day, all providers together at most `globalDayUsd` a
 * day (UTC days).
 */
export type SpendLimits = { perTestUsd: number; perProviderDayUsd: number; globalDayUsd: number };
/** The owner's defaults (4 Dec 2026): $0.50 a test, $2 a provider a day, $10 a day in all. */
export const DEFAULT_SPEND_LIMITS: SpendLimits = Object.freeze({ perTestUsd: 0.5, perProviderDayUsd: 2, globalDayUsd: 10 });
/** The spend limits in force: the saved ones, else the defaults. */
export const spendLimitsOf = (settings: Pick<DashboardSettings, 'spend'>): SpendLimits => ({ ...DEFAULT_SPEND_LIMITS, ...settings.spend });

// ---------------------------------------------------------------- Your own Sub2API (the selling side)

/**
 * How a read of your Sub2API fell short, in plain words, for the page to show:
 * usage_capped: only the newest requests were read (live mode: requests are
 * counted only from the time its text gives, because a read stopped at its
 * limit; it goes once that time leaves the 7 days); failures_capped and
 * retried_capped: the same for failures; ops_monitoring_off: Sub2API gave
 * no failed requests (it keeps them only while ops monitoring is on);
 * retried_off: it gave no provider failures; no_failures: none are known in
 * the last 7 days, which may mean ops monitoring is off.
 */
export type OwnReadNote = { kind: 'usage_capped' | 'failures_capped' | 'retried_capped' | 'ops_monitoring_off' | 'retried_off' | 'no_failures'; text: string };

/**
 * An upstream account on your Sub2API, and which provider group it buys from.
 * Sub2API shows admins each account's base URL but never its key, so:
 * - the provider is matched by base URL;
 * - the provider group comes from the panel having one group, from Sub2API's
 *   stored billing snapshot of the account, or from you, once.
 */
export type OwnAccount = {
  id: string;
  name: string;
  platform: string;
  type: string;
  baseUrl: string | null;
  groupIds: string[];
  status: string;
  /** The account's own cost multiplier in Sub2API (`rate_multiplier`), if set. */
  costMultiplier: number | null;
  /** False when Sub2API may not send it requests (paused). Always set by the server, as are `priority` and `models`. */
  schedulable?: boolean;
  /** Sub2API uses the lowest value first; higher values only when those are unavailable. Null when not given. */
  priority?: number | null;
  /** The models its model list accepts (`credentials.model_mapping`). Empty: every model. */
  models?: string[];
  /** Sub2API's hard cap on requests at once (`concurrency`). Null when not given. */
  concurrency?: number | null;
  /** The divisor of its load rate (`load_factor`); null or left out: Sub2API uses `concurrency`. */
  loadFactor?: number | null;
  /** When it expires (`expires_at`, ISO); null: never. Past this time, with `autoPauseOnExpired`, Sub2API sends it nothing. */
  expiresAt?: string | null;
  /** `auto_pause_on_expired`: on by default in Sub2API. */
  autoPauseOnExpired?: boolean;
  /** An OpenAI passthrough account (`extra.openai_passthrough`) without the model filter: Sub2API ignores its model list. */
  ignoresModelList?: boolean;
  /** Sub2API's own 30-minute billing check of its key is on (`extra.upstream_billing_probe_enabled`). */
  billingProbe?: boolean;
  /** Sub2API renames the account after the provider group its key bills to (`extra.upstream_billing_group_sync_enabled`). */
  groupSync?: boolean;
  requests: number;
  match: {
    upstreamId: string | null;
    upstreamName: string | null;
    group: string | null;
    /**
     * Where the group comes from, strongest first:
     * - `billing_snapshot`: Sub2API's own 30-minute billing check of the key
     *   (accounts with it switched on);
     * - `group_check`: the dashboard asked your Sub2API to ask the provider,
     *   with the account's own key, which group it is in (Sub2API providers;
     *   `check` says when);
     * - `created`: this dashboard made the account's key in that group, so it is known for sure;
     * - `manual`: chosen by you (also when the key's own answer agrees: a
     *   choice of yours keeps a domain-only match trusted with changes);
     * - `key_logs`: the group of the newest requests of the account's key in
     *   the provider's own logs (`key` says which key);
     * - `single_group`: the panel has one group.
     */
    groupSource: 'single_group' | 'billing_snapshot' | 'group_check' | 'key_logs' | 'manual' | 'created' | null;
    reason: string;
    /** How the provider was recognised: one of its listed addresses, or only the same domain. */
    via: 'address' | 'domain' | null;
    /** The provider address this account uses, when it is one of the listed ones. */
    route: string | null;
    /**
     * Set when you chose another group for this account than the key's own
     * answer names (Sub2API's billing snapshot or its group check): that
     * answer is used, and your choice is shown here so it can be cleared or
     * checked.
     */
    conflict?: { chosen: string };
    /**
     * What your Sub2API's group check last answered for this account's key
     * (Sub2API providers only), when it was asked about the provider the
     * account buys from now: `found` with the group's name as the provider
     * gave it (a name its last sync may not list), `unsupported` (the
     * provider gave no group name) or `failed` (no answer). `at`: when it was
     * asked (ISO).
     */
    check?: {
      outcome: 'found' | 'unsupported' | 'failed'; group: string | null; at: string;
      /**
       * The group an earlier check found, kept while later ones fail or give
       * no group name (a blip never takes a known group away), with when it
       * was found (ISO).
       */
      lastFound?: { group: string; at: string };
    };
    /**
     * A plain note to show beside the group (or the group picker), in
     * warning colour: the provider's logs show the account's key in another
     * group than the one you chose (your choice is kept), or the key's newest
     * requests, or its group check, name a group the provider's last sync
     * doesn't list.
     */
    note?: string;
  };
  /** Set when this dashboard created the account: the key it made on the provider, and the models the account serves. */
  madeHere?: { at: string; keyName: string; keyHint: string; models: string[] };
  /**
   * The provider key this account uses: matched automatically from the same
   * requests in your Sub2API's usage and in the provider's logs, or chosen by
   * you. Its costs use that key's prices (GroupModelPrice.byKey) where they
   * differ; null or left out: not known, so the group's prices.
   */
  key?: AccountKey | null;
};

/** Which provider key an upstream account uses. */
export type AccountKey = {
  /** KeyPrice.key: the panel's token id, else its name. */
  key: string;
  name: string | null;
  /** auto: matched from requests seen in both logs; manual: chosen by you (it wins). */
  source: 'auto' | 'manual';
  /** auto: the account's requests matched to this key, out of all its matched requests. 0 for a manual choice. */
  matched: number;
  total: number;
  /** When the newest matched request was made, or when you chose it (ISO). */
  at: string;
};

/**
 * A key seen in a provider's logs, for choosing an account's key by hand.
 * `groups`: the provider groups its requests billed to, the newest first.
 * Always set by the server; left out only by a server from before it was added.
 */
export type ProviderKey = { key: string; name: string | null; requests: number; lastAt: string; models: string[]; groups?: string[] };

export type RoutingSource = {
  upstreamId: string;
  upstreamName: string;
  group: string;
  /** Percent of the group's traffic, 0–100. */
  share: number;
  accounts: string[];
  requests: number;
};

export type OwnGroup = {
  id: string;
  name: string;
  description: string;
  platform: string;
  multiplier: number;
  status: string;
  exclusive: boolean;
  subscription: boolean;
  /**
   * Sub2API's own Model Routing: a model (or `prefix*`) → the account ids it
   * uses first while they have room, and its on/off switch. Sub2API 0.2.26
   * applies it in Claude (anthropic) groups only; an OpenAI group keeps it
   * but ignores it.
   */
  modelRouting?: Record<string, string[]>;
  modelRoutingEnabled?: boolean;
  /** Composite routes of a mixed group: which platform serves a model (or `prefix*`). */
  composite?: Array<{ model: string; platform: string }>;
  /** When the group was last changed (`updated_at`, ISO), when Sub2API gave it. Every group write moves it. */
  updatedAt?: string | null;
  /** The group was read without a `model_routing` key: Sub2API runs in simple mode, where groups do not limit which accounts serve. */
  routingMissing?: boolean;
  modelCount: number;
  routing: {
    mode: 'auto' | 'manual';
    sources: RoutingSource[];
    /** Percent of traffic through accounts that match no known provider (e.g. subscription OAuth accounts). */
    unknownShare: number;
    /** How the auto routing was found, for display. */
    detail: string;
  };
};

/** Stage 4: how background reading of your Sub2API is going. Present only when background work is on. */
export type OwnBackground = {
  /** No background work for over 5 minutes (counted from 5 minutes after this server started). */
  stalled: boolean;
  /** When a server last ran background work, or null when none has. */
  runnerAt: string | null;
  /** off: no admin key, so your Sub2API is read only while an admin has the dashboard open. */
  own: 'off' | 'ok' | 'failing';
  lastReadAt: string | null;
  failingSince: string | null;
  /** Why reading fails, in plain words; null when it is fine. */
  message: string | null;
  /** An ops list the key could not read, in plain words; null when none. */
  opsMessage: string | null;
};

/** How your Sub2API runs (`run_mode` in `GET auth/me`): in `simple` mode groups do not limit which accounts serve customers. */
export type Sub2ApiRunMode = 'standard' | 'simple';

export type OwnPlatform = {
  name: string;
  baseUrl: string;
  /** Your Sub2API's version (`GET settings/public` `version`), when known. */
  version: string | null;
  /** Its run mode, when known. Simple mode refuses set-up, Off and routing changes. */
  runMode?: Sub2ApiRunMode | null;
  /** Whether Sub2API ties each admin session to its IP and browser (`session_binding_enabled`), when known. */
  sessionBinding?: boolean | null;
  syncedAt: string;
  /** What could not be read in full. Always set by the server; empty when nothing was left out. */
  notes?: OwnReadNote[];
  /** Stage 4: background reading of your Sub2API, only when background work is on. */
  background?: OwnBackground;
  revenuePerCredit: number;
  groups: OwnGroup[];
  accounts: OwnAccount[];
  /** Providers and their groups, for choosing routing by hand. */
  providers: Array<{
    upstreamId: string; upstreamName: string; groups: Array<{ name: string; multiplier: number | null }>;
    /** The keys its logs show, newest first, for choosing an account's key. Always set by the server. */
    keys?: ProviderKey[];
  }>;
};

/** One provider group that sells a model, priced for one of your groups. */
export type ServeOption = {
  upstreamId: string; upstreamName: string; group: string; source: PriceSource; real: PriceComponents | null;
  /** Blended real cost per 1M (or per call), and your margin if it served all of this model. */
  realBlended: number | null; marginPct: number | null;
  /**
   * yes: one of your accounts in this group buys from that provider group and
   * can serve this model (not paused, the model in its list). add: one of your
   * accounts in this group buys from that provider group and is not paused,
   * but its model list leaves this model out; choosing this provider group
   * adds the model to that list (the preview asks for a tick). provider: an
   * account at that provider that serves the model, group not known. no: none.
   */
  account: 'yes' | 'add' | 'provider' | 'no';
  /**
   * With `add`: those accounts. `sharedWith` names your other groups the
   * account is also in; when it names any, the model list is left alone, so
   * that account cannot be used to serve this model here. Always set by the
   * server when `account` is `add`.
   */
  addTo?: Array<{ id: string; name: string; sharedWith: string[] }>;
  /**
   * Set when one of your accounts in this group that buys from that provider
   * group is matched to it only by its domain: a change touches none of
   * them, so switching this provider group on, or keeping it on, is blocked
   * until that address is added to the provider. The plan's own reason, word
   * for word (upstream-client routing.ts hostFirstText).
   */
  hostFirst?: string;
  /** The provider said it does not serve the model in this group: listed last, never offered as a cheaper alternative. */
  notServed?: NotServed;
};

/** `backup`: chosen as a backup for this model, so it takes traffic only when every `on` source is unavailable (share 0). */
export type ProviderRole = 'on' | 'backup';
export type MarginSourceCost = { upstreamId: string; upstreamName: string; group: string; share: number; role: ProviderRole; model: string | null; source: PriceSource | null; real: PriceComponents | null };
export type MarginPcts = { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; blended: number | null };

export type MarginRow = {
  groupId: string;
  model: string;
  vendor: VendorOrUnknown;
  catalogModelId: string | null;
  billing: 'token' | 'per_request';
  /** Where your Sub2API gets this model's base price, in its own order: group pricing, then channel, then the catalogue. */
  priceSource: 'group' | 'channel' | 'catalogue';
  /** Balance dollars your customer is charged per 1M tokens (or per call). */
  credits: PriceComponents;
  /** Real USD that earns you: credits × revenue per credit. */
  revenue: PriceComponents;
  /** Real USD it costs you, weighted across the sources serving the group. */
  cost: PriceComponents | null;
  coverage: 'full' | 'partial' | 'none';
  sources: MarginSourceCost[];
  revenueBlended: number | null;
  costBlended: number | null;
  margin: MarginPcts;
  /** The cheapest source anywhere for this model, when it beats the current cost. */
  alternative: { upstreamId: string; upstreamName: string; group: string; realBlended: number; marginPct: number | null } | null;
  /**
   * model: Sub2API's Model Routing has a rule for this model in this group, so
   * its accounts are used first and the rest are backups; group: the group's
   * cost split set by hand here; auto: Sub2API decides, shares from this
   * model's traffic.
   */
  routingMode: 'auto' | 'group' | 'model';
  /** The Model Routing key that covers this model: the model itself, or a `prefix*` pattern. Null: no rule applies. Always set by the server. */
  routingRule?: string | null;
  /** Set when a composite route picks the platform for this model ("claude-* → anthropic"): choices per model are made there. Always set by the server. */
  composite?: string | null;
  /** Share of this model's traffic through accounts with no known provider group. */
  unknownShare: number;
  /** Every provider group that sells this model, cheapest first. */
  options: ServeOption[];
  /** This model's requests in this group over the reporting window, and their tokens. */
  traffic: { requests: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
};

/** Your own usage over the reporting window, priced at what each request cost upstream. */
export type Realised = {
  requests: number;
  /** USD earned: balance charged × revenue per credit. */
  revenue: number;
  /** USD paid upstream, for requests whose source and price are known. */
  cost: number;
  profit: number;
  /** On the requests whose cost is known. */
  marginPct: number | null;
  unknownCostRequests: number;
  unknownCostRevenue: number;
};

export type MarginGroup = { group: OwnGroup; rows: MarginRow[]; realised: Realised };

export type MarginReport = {
  generatedAt: string;
  /** When your Sub2API's groups, accounts and traffic were read (ISO time). Always set by the server. */
  readAt?: string;
  /** What could not be read in full: a bounded read of your traffic. Always set by the server; empty when nothing was left out. */
  notes?: OwnReadNote[];
  days: number;
  sell: SellPrice;
  revenuePerCredit: number;
  blend: Blend;
  total: Realised;
  groups: MarginGroup[];
  /** Accounts on your Sub2API that match no provider in this dashboard. */
  unmatchedAccounts: OwnAccount[];
};

// ---------------------------------------------------------------- Changes the dashboard makes (preview, apply, undo)

/**
 * How far one step of a change got:
 * - planned: not sent (yet, or ever, after the change stopped);
 * - sent: recorded just before its request went out;
 * - done: written, and the read after it agrees;
 * - failed: refused, or not sent (`notSent`);
 * - unknown: its outcome is not known (a timeout, a lost reply): Check again reads it back;
 * - interrupted: it was `sent` when the server stopped.
 */
export const stepStates = ['planned', 'sent', 'done', 'failed', 'unknown', 'interrupted'] as const;
export type StepState = (typeof stepStates)[number];

/**
 * How a change stands:
 * - applying / undoing: a run holds the write lock;
 * - applied: every step done (Undo is offered);
 * - failed: nothing was changed (no step done or unknown; every failure definite or not sent): Try again;
 * - stopped: a step failed after something was made: Retry from that step, or Clean up;
 * - unknown: a step's result is not known: Check again, then Retry or Clean up;
 * - undone: every reverse step done ("Undone", or "Cleaned up" for a clean-up);
 * - undo_stopped: an undo or clean-up stopped part-way: Retry undo, Check again;
 * - final: a price or speed test finished (already paid for); Clean up only for a key left over.
 */
export const changeStates = ['applying', 'applied', 'failed', 'stopped', 'unknown', 'undoing', 'undone', 'undo_stopped', 'final'] as const;
export type ChangeState = (typeof changeStates)[number];

/**
 * A value that is not what a step expected: read just before a step is sent
 * (`expected` = what the plan relied on), or before an undo (`expected` = what
 * this change set). Values are short text, never a secret.
 */
export type Difference = {
  /** What it is about, in words: "harbor-codex", "claude-max". */
  object: string;
  /** The field: base_url, model_mapping, schedulable, model_routing["claude-opus-5-5"], … */
  field: string;
  expected: string;
  now: string;
};

/**
 * A tick a preview asks for before it can be applied:
 * - explicit_list: write an account's model list out in full (it is empty today, which means every model);
 * - add_models: add a model to a model list that leaves it out today;
 * - tuned_account (undo): delete an account although it was changed in Sub2API since it was made;
 * - unserved (undo): take a model away although nothing else would serve it in that group afterwards.
 * Ticking sends the request again with `allowExplicitList`, `allowAddModels` or `confirm` set.
 */
export const confirmKinds = ['explicit_list', 'add_models', 'tuned_account', 'unserved'] as const;
export type ConfirmKind = (typeof confirmKinds)[number];
export type NeedsConfirm = {
  kind: ConfirmKind;
  /** The checkbox's sentence. */
  text: string;
  /** What it covers, one line each ("Add claude-opus-5-5 to harbor-claude-pro's model list"). */
  items: string[];
  /** add_models: the ids of the accounts the items are about, so a dialog can tell which of its choices waits for the tick. */
  accountIds?: string[];
  /** tuned_account: what was changed in Sub2API since. */
  differences?: Difference[];
};

/** One request a change sends: to a provider's panel, or to your own Sub2API. */
export type ChangeStep = {
  on: 'provider' | 'own';
  /** The provider's name, or "Your Sub2API". */
  where: string;
  upstreamId?: string;
  /** What it does, in plain words. */
  text: string;
  /** The request itself, e.g. `POST /api/v1/admin/accounts`. */
  call: string;
  note?: string;
  /** Stage 3: its place in the change, from 0. */
  position?: number;
  /** Stage 3, on a change being or already applied: how far it got. */
  state?: StepState;
  /** Why it failed or is not known (scrubbed of secrets, at most 200 characters), or what the read after it said. */
  message?: string | null;
  /** It was never sent: refused before the panel or Sub2API ran it, or the change stopped before it. */
  notSent?: boolean;
  /** When it was sent (ISO). */
  sentAt?: string | null;
  /** What its check found different. */
  difference?: Difference[];
  /** Runs even after the change stopped (deleting a temporary key). */
  always?: boolean;
  /**
   * While a test step sends its requests: how many it has started (the one
   * in flight included) of how many. Live from the server's memory, never
   * stored, so a finished change has none.
   */
  progress?: { sent: number; total: number };
  /** Not needed: the key or account it acts on was never made (the change stopped before it). Never a failure. */
  notNeeded?: boolean;
  /** In an undo or retry preview: the value now, and the value it will have after. */
  change?: { now: string; after: string };
};

/**
 * What a change does to one model in one of your groups. `cost` is blended per
 * 1M tokens (or per call). `unknownCost`: the providers serving it whose cost
 * for the model is not known yet (a marketplace before any request, a price
 * nobody listed), named as in `servedBy` (the provider, with its group when it
 * serves the model through more than one). `unknownShare`: the % of its
 * traffic through accounts with no known provider. While either is there,
 * `cost` and `marginPct` are null: a blend that leaves them out is never shown
 * as complete.
 */
export type ChangeEffect = {
  groupId: string; groupName: string; model: string;
  before: { cost: number | null; marginPct: number | null; servedBy: string[]; unknownCost?: string[]; unknownShare?: number };
  after: { cost: number | null; marginPct: number | null; servedBy: string[]; backup: string[]; unknownCost?: string[]; unknownShare?: number };
};

/** A change worked out but not made: every request it would send, in order. */
export type ChangePlan = {
  title: string;
  detail: string;
  steps: ChangeStep[];
  warnings: string[];
  effects: ChangeEffect[];
  /** Why it cannot be applied as asked, when it cannot. */
  blocked: string | null;
  /** Stage 3: the hash apply must send (planHash); it changes whenever the requests or what they rely on change. */
  hash?: string;
  /** Stage 3: ticks needed before it can be applied. */
  needsConfirm?: NeedsConfirm[];
};

/**
 * The kinds of change. `speed_test` is the model speed test of a provider's
 * API addresses. `remove_accounts` deletes paused accounts (and the keys this
 * dashboard made for them); it counts as `model_routing` for
 * UPSTREAMS_WRITE_KINDS.
 */
export type ChangeKind = 'setup' | 'model_routing' | 'accounts_route' | 'remove_accounts' | 'price_test' | 'speed_test';

/**
 * The kinds of change UPSTREAMS_WRITE_KINDS can switch on one at a time
 * (`price_test` also covers the model speed test). Undo, clean-up and check
 * never need one.
 */
export const writeKinds = ['accounts_route', 'model_routing', 'setup', 'price_test'] as const;
export type WriteKind = (typeof writeKinds)[number];

/** Which buttons the change log offers for one change now. */
export type ChangeActions = { undo: boolean; tryAgain: boolean; retry: boolean; cleanUp: boolean; check: boolean; retryUndo: boolean };

/** A change the dashboard made, kept so it can be read back and undone. */
export type AppliedChange = {
  id: string;
  at: string;
  kind: ChangeKind;
  title: string;
  detail: string;
  /** Its requests in order; in Stage 3 each with its state. */
  steps: ChangeStep[];
  state: ChangeState;
  undoneAt: string | null;
  /** Whether Undo is offered now (and why not), and the requests it would send. */
  undo: { possible: boolean; reason: string | null; steps: ChangeStep[] };
  upstreamIds: string[];
  groupIds: string[];
  /** Stage 3: why it stopped, failed or is not known, in plain words. */
  message?: string | null;
  /** Stage 3: the buttons offered now. */
  actions?: ChangeActions;
  /** Stage 3: the last undo or clean-up run, step by step. */
  undoRun?: ChangeStep[];
  /** Stage 3: temporary keys a test could not delete. */
  leftover?: Array<{ upstreamId: string; name: string }>;
  /** Stage 3: who made it. */
  adminName?: string | null;
  /** Stage 3: what it was planned from (set-up, on/backup/off, address switch), so Try again can preview it afresh. */
  request?: ChangeRequest;
  /** Stage 3, price and speed tests: what the panel charged, or that it is not known yet. */
  spend?: TestSpend;
  /** Price and speed tests: each model whose panel billed far more tokens than its requests had (BilledTokens). */
  billed?: Array<{ group: string; model: string; note: string }>;
};

/**
 * An undo or clean-up worked out before it is sent: POST own/log/:id/undo/plan.
 * `refused`: values changed since this change set them (Undo would overwrite
 * them). `blocked`: a later change must be undone first, or why it cannot be
 * undone here. Undo sends `hash` back as planHash.
 */
export type UndoPlan = {
  changeId: string;
  title: string;
  label: 'Undo' | 'Clean up';
  steps: ChangeStep[];
  warnings: string[];
  /** Each model's cost before and after the undo. */
  effects: ChangeEffect[];
  refused: Difference[];
  blocked: { reason: string; changeId?: string; title?: string } | null;
  needsConfirm?: NeedsConfirm[];
  hash: string;
};

/** How a newly set-up provider starts: first choice, alongside the current ones, or only as a backup. */
export const setupStarts = ['main', 'shared', 'backup'] as const;
export type SetupStart = (typeof setupStarts)[number];

/** An address switch moves at most this many accounts at once. */
export const MAX_ROUTE_ACCOUNTS = 20;
/** Deleting paused accounts takes at most this many at once. */
export const MAX_REMOVE_ACCOUNTS = 20;

const sourceRef = { upstreamId: z.string().trim().min(1).max(80), group: panelName(120, 'Choose the provider group') };
export const changeRequestSchema = z.discriminatedUnion('kind', [
  /**
   * Which provider groups serve one model in one of your groups. `sources: null` hands the choice back to Sub2API.
   * `allowExplicitList`: an account whose model list is empty (every model) may be switched off by writing its list out in full.
   * `allowAddModels`: a model may be added to an account's model list that leaves it out today.
   */
  z.object({
    kind: z.literal('model_routing'),
    groupId: z.string().trim().min(1).max(40),
    model: z.string().trim().min(1).max(200),
    sources: z.array(z.object({ ...sourceRef, role: z.enum(['on', 'backup']).default('on') })).max(20).nullable(),
    allowExplicitList: z.boolean().optional(),
    allowAddModels: z.boolean().optional(),
  }),
  /** Start buying some models of one of your groups from a provider group: key, account, group and routing in one go. */
  z.object({
    kind: z.literal('setup'),
    ...sourceRef,
    groupId: z.string().trim().min(1).max(40),
    models: z.array(z.string().trim().min(1).max(200)).min(1, 'Switch on at least one model').max(200),
    start: z.enum(setupStarts).default('shared'),
    allowAddModels: z.boolean().optional(),
  }),
  /** Points some of your Sub2API accounts at another of their provider's API addresses, keeping each account's path. */
  z.object({
    kind: z.literal('accounts_route'),
    accountIds: z.array(z.string().trim().min(1).max(40)).min(1, 'Choose at least one account').max(MAX_ROUTE_ACCOUNTS, `At most ${MAX_ROUTE_ACCOUNTS} accounts at a time`),
    url: z.string().trim().min(1).max(300),
  }),
  /**
   * Deletes paused accounts from your Sub2API: each is taken out of every Model
   * Routing rule naming it first, and the key this dashboard made for it (if it
   * made it) is deleted from the provider's panel after it. Cannot be undone.
   */
  z.object({
    kind: z.literal('remove_accounts'),
    accountIds: z.array(z.string().trim().min(1).max(40)).min(1, 'Choose at least one account').max(MAX_REMOVE_ACCOUNTS, `At most ${MAX_REMOVE_ACCOUNTS} accounts at a time`),
  }),
]);
export type ChangeRequest = z.infer<typeof changeRequestSchema>;

/** POST own/apply (Stage 3): the request as previewed, the preview's hash, and the click's client token. */
export const applyChangeInputSchema = z.object({ request: changeRequestSchema, planHash: planHashSchema, clientToken: clientTokenSchema });
export type ApplyChangeInput = z.infer<typeof applyChangeInputSchema>;
/** POST own/log/:id/retry: the retry preview's hash. */
export const retryChangeInputSchema = z.object({ planHash: planHashSchema, clientToken: clientTokenSchema });
export type RetryChangeInput = z.infer<typeof retryChangeInputSchema>;
/** POST own/log/:id/undo: the undo preview's hash; `confirm` is its ticks (tuned_account "Delete it anyway", unserved "Undo anyway"), all of them. */
export const undoChangeInputSchema = z.object({ planHash: planHashSchema, clientToken: clientTokenSchema, confirm: z.boolean().optional() });
export type UndoChangeInput = z.infer<typeof undoChangeInputSchema>;
/** POST own/log/:id/check: reads back steps whose result is not known. It writes nothing. */
export const checkChangeInputSchema = z.object({ clientToken: clientTokenSchema });
export type CheckChangeInput = z.infer<typeof checkChangeInputSchema>;

// ---------------------------------------------------------------- How long each balance lasts

/**
 * empty: requests already fail for lack of balance (or the estimate is at zero).
 * critical: under 3 days at the current pace. low: under 14 days.
 * idle: none of your accounts spend it. unknown: no balance has been read.
 */
export type RunwayStatus = 'empty' | 'critical' | 'low' | 'ok' | 'idle' | 'unknown';

export type Runway = {
  upstreamId: string;
  upstreamName: string;
  /** Real USD value of the balance when it was last read, and when that was. */
  balanceUsd: number | null;
  balanceAt: string | null;
  /** The last sync failed, so the balance read is an old one. */
  stale: boolean;
  /** Real USD your accounts spent there since the balance was read, and the balance estimated now. */
  spentSinceUsd: number;
  estimateUsd: number | null;
  /** Real USD a day: the last 24 hours, the 7-day average, and the one the estimate uses (the faster). */
  perDay24hUsd: number;
  perDay7dUsd: number;
  perDayUsd: number;
  basis: '24h' | '7d';
  /** Requests there whose cost is not known, so the real spend is higher. */
  unknownCostRequests: number;
  daysLeft: number | null;
  emptyAt: string | null;
  status: RunwayStatus;
  /** Set when your requests there already fail for lack of balance. */
  failingSince: string | null;
};

// ---------------------------------------------------------------- Is a provider worth using

/**
 * One model of one of your groups, against this provider's cheapest group for it.
 * serving: it serves that model there now. cheaper: it would cost less than what serves it now.
 * fills_gap: nothing serving it now has a known cost. dearer: it would cost more. no_price: its price is not known yet.
 */
export type VerdictLine = {
  groupId: string; groupName: string; model: string; billing: 'token' | 'per_request';
  providerGroup: string;
  kind: 'serving' | 'cheaper' | 'fills_gap' | 'dearer' | 'no_price';
  /** Blended real cost per 1M tokens (or per call), and your margin on it. */
  cost: number | null; marginPct: number | null;
  /** What serves it now. `unknownCost` and `unknownShare` as in ChangeEffect: while either is there, `cost` and `marginPct` are null. */
  now: { cost: number | null; marginPct: number | null; servedBy: string[]; unknownCost?: string[]; unknownShare?: number };
  /** This model's requests in this group over the window. */
  requests: number;
  /** Extra profit had that traffic been bought here at today's prices. Null when it cannot be worked out. */
  gainUsd: number | null;
  account: ServeOption['account'];
};

export type ProviderVerdict = {
  upstreamId: string;
  upstreamName: string;
  /** worth_it: cheaper somewhere, or prices a model nothing else does. in_use: serving and nothing to gain. no_gain: never cheaper. no_match: your groups sell none of its models. unknown: no prices read yet. */
  verdict: 'worth_it' | 'in_use' | 'no_gain' | 'no_match' | 'unknown';
  days: number;
  cheaperFor: number;
  fillsGaps: number;
  servingFor: number;
  /** Extra profit over the window, summed over the lines where it is cheaper. */
  gainUsd: number;
  lines: VerdictLine[];
  /** What to weigh against the price: a failing sign-in, poor health, a low balance, unknown prices. */
  cautions: string[];
};

/** Compact dashboard reads. The detailed reports remain available on their own tabs. */
export type OverviewOwn = Pick<OwnPlatform, 'background'> & {
  accounts: Array<Pick<OwnAccount, 'name' | 'requests'> & {
    match: Pick<OwnAccount['match'], 'upstreamId' | 'group' | 'reason'>;
  }>;
};
export type OverviewMargins = Pick<MarginReport, 'days' | 'total'> & {
  groups: Array<{
    group: Pick<OwnGroup, 'id' | 'name' | 'multiplier'>;
    realised: Pick<Realised, 'marginPct' | 'profit'>;
    rows: Array<Pick<MarginRow, 'model' | 'coverage'> & {
      margin: Pick<MarginPcts, 'blended'>;
      alternative: Pick<NonNullable<MarginRow['alternative']>, 'upstreamName' | 'group' | 'marginPct'> | null;
    }>;
  }>;
};
export type OverviewChange = Pick<AppliedChange, 'id' | 'state' | 'title' | 'message' | 'leftover'>;
export type OverviewPriceDetail = {
  upstream: Pick<Upstream, 'id' | 'name'> & { funding: Pick<Funding, 'unit' | 'unitsPerRawUnit'> };
  prices: Array<Pick<GroupModelPrice, 'group' | 'model' | 'move' | 'seller'> & { byKey?: Array<Pick<KeyPrice, 'key' | 'name' | 'move'>> }>;
};
export type OverviewCompare = Pick<CompareView, 'charged' | 'marketplaces' | 'unmatched' | 'unmatchedTotal'> & {
  /** Older servers return the regular comparison without inline price moves. */
  moves?: OverviewPriceDetail[];
};
export type OverviewHealth = {
  totals: Pick<HealthTotals, 'requests' | 'failed' | 'successPct' | 'statuses'>;
  providers: Array<Pick<HealthReport['providers'][number], 'upstreamId' | 'status' | 'successPct'>>;
  rows: Array<Pick<HealthRow, 'upstreamId' | 'upstreamName' | 'group' | 'model' | 'reasons'>>;
};
export type OverviewErrors = {
  issues: Array<Pick<ErrorIssue, 'id' | 'urgent' | 'ongoing' | 'upstreamId' | 'upstreamName' | 'title' | 'message' | 'own' | 'panel' | 'lastAt' | 'action'>>;
};
export type OverviewVerdict = Pick<ProviderVerdict, 'upstreamId' | 'upstreamName' | 'verdict' | 'gainUsd' | 'cheaperFor' | 'fillsGaps' | 'servingFor'> & {
  lines: Array<Pick<VerdictLine, 'kind' | 'model' | 'groupName'>>;
};

const httpsOrPrivate = (value: string) => {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return false;
    return url.protocol === 'https:' || (url.protocol === 'http:' && /^(localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|[a-z0-9-]+$)/i.test(url.hostname));
  } catch { return false; }
};

export const moneySchema = z.object({ amount: z.number().positive('Enter an amount above 0').max(1e9), currency: z.enum(currencies) });

export const fundingSchema = z.object({
  unit: z.enum(currencies),
  unitsPerRawUnit: z.number().positive().max(1000).default(1),
  purchases: z.array(z.object({
    paid: moneySchema,
    received: z.number().positive('Enter the balance it bought').max(1e12),
    at: z.string().max(40).optional(),
    note: z.string().trim().max(120).optional(),
  })).min(1, 'Add at least one top-up').max(100),
  basis: z.enum(['average', 'latest']).default('average'),
});

export const upstreamInputSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(80),
  platform: z.enum(platforms),
  baseUrl: z.string().trim().max(300).refine(httpsOrPrivate, 'Use an HTTPS address without a path query or credentials').transform(value => value.replace(/\/+$/, '')),
  /** Optional: the provider's main website, for its icon. "harbor-relay.com" is read as https://harbor-relay.com. */
  website: z.string().trim().max(300).default('')
    .transform(value => value && !/^[a-z][a-z0-9+.-]*:/i.test(value) ? `https://${value}` : value)
    .refine(value => { if (!value) return true; try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && url.hostname.includes('.'); } catch { return false; } }, 'Use the HTTPS address of the provider’s main website')
    .transform(value => value ? new URL(value).origin : ''),
  /** Extra API addresses for the same panel (cf.xxx.com, cdn.xxx.com, …). The panel address is always a route. */
  routes: z.array(z.object({
    url: z.string().trim().max(300).refine(httpsOrPrivate, 'Use an HTTPS address for each route, without a query or credentials').transform(value => new URL(value).origin),
    label: z.string().trim().max(40).default(''),
  })).max(20, 'Up to 20 addresses').default([]),
  /** The address you want used, whatever the tests say. Null: the fastest. */
  preferredRoute: z.string().trim().max(300).nullable().default(null),
  auth: z.discriminatedUnion('method', [
    // A secret may be left out when editing, to keep the stored one.
    // Sub2API signs in with an email; New API and One API with a username.
    z.object({ method: z.literal('password'), login: z.string().trim().min(1, 'Enter the email or username you sign in with').max(254), password: z.string().min(1).max(512).optional() }),
    // New API needs the user ID alongside a legacy token, but not alongside a
    // personal access token (nap_…, see isNewApiPersonalToken); One API never
    // does. The server checks it, since only it knows a token left out.
    z.object({ method: z.literal('access_token'), userId: z.string().trim().regex(/^\d{1,12}$/, 'User ID is a number').optional(), accessToken: z.string().trim().min(8, 'Paste the whole access token').max(512).optional() }),
    // Sub2API only: the sign-in is handed over from the browser with Connect, so the form carries no secret.
    // keptIn 'chrome': it stays in the owner's Chrome, and the panel is read through it (BrowserRelay).
    z.object({ method: z.literal('browser_session'), keptIn: z.literal('chrome').optional() }),
  ]),
  funding: fundingSchema,
  notes: z.string().trim().max(500).default(''),
});
export type UpstreamInput = z.infer<typeof upstreamInputSchema>;

/** New API personal access tokens (v1.0 rc.41 and later) start with this, and need no user ID. */
export const NEW_API_PERSONAL_TOKEN_PREFIX = 'nap_';
/** Whether a New API access token is a personal access token, which needs no user ID. Older New API tokens need one. */
export const isNewApiPersonalToken = (token: string | null | undefined): boolean =>
  typeof token === 'string' && token.trim().startsWith(NEW_API_PERSONAL_TOKEN_PREFIX);
/** Tests the addresses in the provider form before it is saved (quick test only: no key exists yet). */
export const routeDraftInputSchema = upstreamInputSchema.pick({ baseUrl: true, routes: true });
const testModelFields = {
  group: panelName(120, 'Choose the provider group'),
  model: panelName(200, 'Choose the model'),
  maxSpendUsd: testSpendSchema,
};
/**
 * POST …/:id/routes/test. `quick` is free (a body without `mode` is a quick
 * test). `model` sends 1-token requests through a temporary key, so it needs
 * the provider group, the model, a spend limit, the preview's hash and the
 * click's client token: without any of them it answers 400.
 */
export const routeTestInputSchema = z.preprocess(
  value => value && typeof value === 'object' && !Array.isArray(value) && !('mode' in value) ? { ...value, mode: 'quick' } : value,
  z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('quick') }),
    z.object({ mode: z.literal('model'), ...testModelFields, planHash: planHashSchema, clientToken: clientTokenSchema }),
  ]),
);
export type RouteTestInput = z.infer<typeof routeTestInputSchema>;
/** POST …/:id/routes/test/plan: the model speed test to preview. */
export const speedTestPlanInputSchema = z.object(testModelFields);
export type SpeedTestPlanInput = z.infer<typeof speedTestPlanInputSchema>;
/** POST …/:id/model-test/plan: a quick test of one model in one group to preview. Its request count comes from Settings. */
export const modelTestPlanInputSchema = z.object(testModelFields);
export type ModelTestPlanInput = z.infer<typeof modelTestPlanInputSchema>;
/** POST …/:id/model-test: the same, with the preview's hash and the click's client token. */
export const modelTestApplyInputSchema = modelTestPlanInputSchema.extend({ planHash: planHashSchema, clientToken: clientTokenSchema });
export type ModelTestApplyInput = z.infer<typeof modelTestApplyInputSchema>;


export const settingsInputSchema = z.object({
  /** The revision the settings were read at. */
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1),
  usdPerCny: z.number().min(1).max(20),
  blend: z.object({ input: z.number().int().min(0).max(20), output: z.number().int().min(0).max(20) }).refine(value => value.input + value.output > 0, 'Blend needs at least one part'),
  sell: z.object({ paid: moneySchema, credits: z.number().positive('Enter how many credits that buys').max(1e9) }),
  mappings: z.record(z.string().trim().min(1).max(200), z.string().trim().min(3).max(120)),
  /** Spend limits for price and speed tests. Left out: the settings route keeps the saved ones. */
  spend: z.object({
    perTestUsd: testSpendSchema,
    perProviderDayUsd: z.number().positive('Enter a daily budget above $0').max(1000),
    globalDayUsd: z.number().positive('Enter a daily budget above $0').max(10_000),
  }).refine(value => value.perTestUsd <= value.perProviderDayUsd && value.perProviderDayUsd <= value.globalDayUsd, 'A test cannot be above the daily budget per provider, nor that above the daily budget in all').optional(),
  /** Requests per quick test. Left out: the settings route keeps the saved number. */
  quickTestRequests: z.number().int().min(1, 'A quick test sends at least 1 request').max(MAX_QUICK_TEST_REQUESTS, `A quick test sends at most ${MAX_QUICK_TEST_REQUESTS} requests`).optional(),
  /** Test requests in flight at once. Left out: the settings route keeps the saved number. */
  testRequestsAtOnce: z.number().int().min(1, 'Tests send at least 1 request at a time').max(MAX_PARALLEL_TEST_REQUESTS, `Tests send at most ${MAX_PARALLEL_TEST_REQUESTS} requests at a time`).optional(),
});

export const routingInputSchema = z.object({
  sources: z.array(z.object({
    upstreamId: z.string().trim().min(1).max(80),
    group: panelName(120, 'Choose the provider group'),
    share: z.number().min(0).max(100),
  })).min(1, 'Add at least one source').max(20),
}).refine(value => value.sources.some(source => source.share > 0), 'At least one source needs a share above 0%');
export type RoutingInput = z.infer<typeof routingInputSchema>;

/** Which provider group one of your upstream accounts buys from, set by hand. */
export const accountGroupInputSchema = z.object({ upstreamId: z.string().trim().min(1).max(80), group: panelName(120, 'Choose the provider group') });

/** Which provider key one of your upstream accounts uses, chosen by hand. `key: null` clears the choice, so the automatic match counts again. */
export const accountKeyInputSchema = z.object({ upstreamId: z.string().trim().min(1).max(80), key: panelName(200, 'Choose the key').nullable() });
export type AccountKeyInput = z.infer<typeof accountKeyInputSchema>;

/**
 * PUT …/:id/test-format: how test requests are sent to a Sub2API group type
 * the dashboard does not know (`type`), or to one group the panel gives no
 * type (`group`), chosen by hand (TestFormat). `api: null` clears the choice,
 * so the panel's logs or the model's name pick again.
 */
export const testFormatInputSchema = z.object({
  type: panelName(120, 'Choose the group type').optional(),
  group: panelName(120, 'Choose the group').optional(),
  api: z.enum(['messages', 'chat_completions']).nullable(),
}).refine(value => (value.type === undefined) !== (value.group === undefined), 'Choose a group type or a group, not both.');
export type TestFormatInput = z.infer<typeof testFormatInputSchema>;

const isWebOrigin = (value: string) => {
  try {
    const url = new URL(value);
    return url.origin === value && (url.protocol === 'https:' || url.protocol === 'http:');
  } catch { return false; }
};

/**
 * POST /portal/v1/upstreams-connect/:ticketId: the body the extension posts,
 * read only up to PROVIDER_CONNECT_MAX_BODY_BYTES. The session is the four
 * values the Sub2API panel keeps in localStorage (auth_token, refresh_token,
 * token_expires_at, auth_user). `user` is a hint only and is never trusted:
 * the server asks the panel who the account is. Messages never repeat a value.
 */
export const connectCaptureInputSchema = z.object({
  secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'This is not a connect ticket.'),
  panelOrigin: z.string().max(300).refine(isWebOrigin, 'The panel address is not an origin.'),
  session: z.object({
    accessToken: z.string().min(1).max(4096, 'The access token is too long.').regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, 'The access token is not in the expected form.'),
    refreshToken: z.string().regex(/^rt_[0-9a-f]{64}$/, 'The refresh token is not in the expected form.'),
    /** token_expires_at: when the access token expires, in epoch milliseconds. */
    expiresAt: z.number().positive().max(1e14).optional(),
    user: z.unknown().optional(),
  }).optional(),
  /** A sign-in kept in Chrome: only the account the extension's own check found. No token ever leaves Chrome. */
  relay: z.object({ account: z.string().trim().min(1).max(254) }).optional(),
}).refine(input => Boolean(input.session) !== Boolean(input.relay), 'Send either a sign-in or, for a sign-in kept in Chrome, its account.');
export type ConnectCaptureInput = z.infer<typeof connectCaptureInputSchema>;

/** GET /portal/v1/admin/upstreams/meta. The console shows the sample-data banner when mode is 'demo'. */
export type UpstreamsMeta = {
  enabled: boolean; mode: 'demo' | 'live'; writes: boolean; background: boolean;
  /** Stage 4: your Sub2API is also read in the background (background on and SUB2API_ADMIN_API_KEY set). */
  backgroundOwn?: boolean;
  /**
   * The daily model discovery runs (9 Dec 2026): background work on, changes on (ENABLE_UPSTREAM_WRITES),
   * UPSTREAMS_FIND_MODELS_DAILY not off, and price tests and Sub2API panels not left out of the write lists.
   */
  findModelsDaily?: boolean;
  /** Stage 3: the kinds of change this server sends (UPSTREAMS_WRITE_KINDS; all when unset). */
  writeKinds?: WriteKind[];
  /** Stage 3: the panel types set-ups and tests may change (UPSTREAMS_WRITE_PLATFORMS; all when unset). */
  writePlatforms?: Platform[];
  /** Stage 3, admins only: what UPSTREAMS_WRITE_ALLOW limits changes to; null when it is not set. */
  trial?: WriteTrial | null;
};
/** What a Needs attention item is about (the console's Overview groups them by it). */
export type AttentionKind = 'change' | 'errors' | 'balance' | 'health' | 'prices' | 'margins' | 'setup';

/**
 * GET /portal/v1/admin/upstreams/summary: the counts the section tabs and
 * bars show on every page, worked out on the server from the same reports
 * the pages read, so a page loads only the reports it shows. A part that
 * needs your Sub2API is null while it cannot be read.
 */
export type UpstreamsSummary = {
  /** Providers added. */
  providers: number;
  /** The Needs attention items to fix now (the Overview's red ones), by the key and kind the Overview gives them. */
  urgent: Array<{ key: string; kind: AttentionKind }> | null;
  /** Models down and degraded in the last 24 hours. */
  health: { down: number; degraded: number } | null;
  /** Error issues you must act on in the last 24 hours. */
  urgentErrors: number | null;
  /** Price changes found. */
  priceChanges: number;
  /** Your Sub2API's groups and upstream accounts, and the accounts whose provider group is not chosen. */
  own: { groups: number; accounts: number; needGroup: number } | null;
  /** Entries in the change log, and those that stopped part-way, whose result is not known, or whose undo stopped. */
  changeLog: { total: number; unfinished: number };
};

/** Trial mode (UPSTREAMS_WRITE_ALLOW): the only groups, accounts and providers changes may touch. */
export type WriteTrial = { groups: string[]; accounts: string[]; providers: string[] };
