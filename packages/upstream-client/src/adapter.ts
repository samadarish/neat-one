import type { Currency, Platform, PriceComponents, ProviderErrorLog, UsageLog } from '@kineticrouter/portal-contract/upstreams';

/**
 * What a Sub2API panel's price list (`model-plaza`) says about one model in
 * one group besides its price. `apiType`: in a mixed group (type
 * `composite`), the model's own type (its `platform`), which decides the API
 * a request for it goes to; left out in other groups (their own type
 * decides) and when the panel does not say. `billingMode`: how the panel
 * bills it when not per token (`image`, `video`, `per_request`, …); left out
 * for per-token models and when the panel does not say.
 */
export type ModelListing = { apiType?: string; billingMode?: string };

/** A price the panel publishes for one model in one group, multiplier applied. */
export type ListedPrice = { group: string; model: string; billing: 'token' | 'per_request'; listed: PriceComponents } & ModelListing;

/** A model the panel says a group can use but gives no price for. */
export type UnpricedModel = { group: string; model: string } & ModelListing;

/**
 * `ownName`: Sub2API panels, the group's own name when `name` is its English
 * translation (UpstreamGroup.ownName). `apiType`: Sub2API panels, the
 * group's own type as the panel reports it (`platform` in
 * `groups/available`: anthropic, openai, gemini, antigravity, grok, …,
 * composite), which decides the API its requests go to
 * (UpstreamGroup.apiType); not the panel's own type (`Platform`).
 * `claudeCodeOnly`: Sub2API panels, the group takes only Claude Code
 * clients. Each is left out when the panel does not say, as in snapshots
 * synced before they were read.
 */
export type NormalizedGroup = { name: string; description: string; multiplier: number | null; source: 'api' | 'usage_logs'; ownName?: string; apiType?: string; claudeCodeOnly?: true };

/** Everything one sync learns from a panel, before prices are assembled. */
export type NormalizedSync = {
  groups: NormalizedGroup[];
  listed: ListedPrice[];
  logs: UsageLog[];
  /** Models the panel says a group can use but gives no price for. */
  unpricedModels: UnpricedModel[];
  /** In raw panel units. */
  balanceRaw: number | null;
  platformVersion?: string;
  /**
   * How the panel shows money, when it says so. New API bills in an internal
   * "dollar" and can display it as ¥ at `cnyPerRawUnit` (its usd_exchange_rate).
   */
  display?: { unit: Currency; cnyPerRawUnit: number };
  /** The panel's own error log, when it has one and it could be read. */
  errors?: ProviderErrorLog[];
  /**
   * The smallest step a request's charge moves in, in quota dollars (as
   * `UsageLog.chargedQuotaUsd`): New API 1 ÷ its quota_per_unit, One API
   * 1 ÷ 500,000. Left out when not known (Sub2API charges have no step).
   */
  chargeStep?: number;
  /**
   * The group your account is in on the panel (New API and One API
   * `/api/user/self` `group`). A log whose group is not one of the panel's
   * groups counts for it (marketplace.ts `labelLogs`): a6api writes the seller
   * channel there ("Channel ID 7405").
   */
  accountGroup?: string;
};

/**
 * One platform: which reads a sync makes, and how their replies become a
 * NormalizedSync. No HTTP here: the demo answers these reads from fixtures, and
 * Phase 2's transport makes them for real with the provider's credentials.
 */
export type PlatformAdapter = {
  platform: Platform;
  /**
   * `optional`: a panel may not have it (or have it turned off); the sync goes
   * on without it. `language` (Sub2API panels): the Accept-Language to send
   * instead of `en`; '' asks for no translation.
   */
  endpoints: ReadonlyArray<{ key: string; path: string; note: string; optional?: boolean; language?: string }>;
  normalize(payloads: Record<string, unknown>, upstreamId: string): NormalizedSync;
};
