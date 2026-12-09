import type { Funding, Platform } from '@kineticrouter/portal-contract/upstreams';
import { newApiPayloads, oneApiPayloads, sub2apiPayloads, type NewApiFixture, type OneApiFixture, type Payloads, type Sub2ApiFixture } from './builders.js';
import { seeded } from './random.js';

/**
 * Five fictional providers. Each one demonstrates something:
 * - Harbor Relay (Sub2API): plaza prices, a personal rate, peak hours, a model priced from log cost breakdowns, and a negative margin.
 * - Lumen API (New API, ¥ panel, ¥ top-up): exact prices from log factors, fitted prices, an `auto` group, and a tiered model.
 * - Orbit Gate (One API): groups and prices read only from logs, rounded factors, an unmatched model, and too few logs.
 * - Cobalt Hub (New API): a per-call image model, and logs that charge more than the listed price.
 * - Pine Proxy (Sub2API, model plaza off): prices and balance natively in ¥; its last sync failed, so it shows the data from the previous one.
 *
 * Each also has a dated history of price changes the provider made without
 * telling anyone, so the Changes view has something to find (see `changes`).
 */
const sonnet = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const opus = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const astra = { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 };
const sol = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const luna = { input: 0.1, output: 0.5, cacheRead: 0.01 };

const DAY = 86_400_000;

/** A change the provider made `daysAgo` days before the demo's present; `revert` puts the old value back. */
export type FixtureChange<F> = { daysAgo: number; label: string; revert(fixture: F): void };

/** Prices for models a panel can serve but neither lists nor has logs for: what a price test finds. */
type RatioTruth = Record<string, { ratio: number; completion: number }>;

export type FixtureKind =
  | { platform: 'newapi'; fixture: NewApiFixture; changes?: FixtureChange<NewApiFixture>[]; truth?: RatioTruth; origin?: number; errorLog?: ErrorSpec[] }
  | { platform: 'sub2api'; fixture: Sub2ApiFixture; changes?: FixtureChange<Sub2ApiFixture>[]; truth?: Record<string, { input: number; output: number; cacheRead?: number }>; origin?: number; errorLog?: ErrorSpec[] }
  | { platform: 'oneapi'; fixture: OneApiFixture; changes?: FixtureChange<OneApiFixture>[]; truth?: RatioTruth; origin?: number; errorLog?: ErrorSpec[] };

/** The panel as it was at `at`: today's state with every later change undone, newest first. */
function history<F>(fixture: F, changes: FixtureChange<F>[] = [], origin: number): (at: number) => F {
  const ordered = [...changes].sort((left, right) => left.daysAgo - right.daysAgo);
  const cache = new Map<number, F>();
  return at => {
    const undone = ordered.filter(change => at < origin - change.daysAgo * DAY).length;
    if (!undone) return fixture;
    let state = cache.get(undone);
    if (!state) {
      state = structuredClone(fixture);
      for (const change of ordered.slice(0, undone)) change.revert(state);
      cache.set(undone, state);
    }
    return state;
  };
}

/** The panel's replies as of `now`. Changes are dated from the demo's present, `kind.origin`. */
/**
 * Failures a provider's own panel records, `count` times between `fromHours`
 * and `toHours` ago (only within `peakUtc` hours, when set). Sub2API's per-key
 * error list has no group; New API's error log does.
 */
export type ErrorSpec = { group: string | null; models: string[]; status: number; type: string; message: string; body?: string; count: number; fromHours: number; toHours: number; peakUtc?: [number, number] };

/** Harbor: rate limits at its busy hours, and Anthropic overloads it retried on other accounts (your requests still worked). */
const HARBOR_ERRORS: ErrorSpec[] = [
  { group: null, models: ['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6-astra'], status: 429, type: 'rate_limit', message: 'Rate limit exceeded for this group, try again later', count: 150, fromHours: 144, toHours: 0, peakUtc: [12, 15] },
  { group: null, models: ['claude-sonnet-5-5', 'claude-opus-5-5'], status: 529, type: 'upstream_error', message: 'Upstream overloaded, retried on another account', body: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', count: 46, fromHours: 160, toHours: 1 },
  { group: null, models: ['gpt-6.1-sol'], status: 500, type: 'upstream_error', message: 'OpenAI returned 500: The server had an error while processing your request', count: 9, fromHours: 100, toHours: 20 },
];
/** Lumen: claude-opus had no channel in svip for an hour this morning, and Moonshot failed now and then. */
const LUMEN_ERRORS: ErrorSpec[] = [
  { group: 'svip', models: ['claude-opus-5-5'], status: 503, type: 'new_api_error', message: 'No available channel for model claude-opus-5-5 under group svip', count: 14, fromHours: 6, toHours: 5 },
  { group: 'vip', models: ['kimi-k3.1-pro'], status: 500, type: 'upstream_error', message: 'Moonshot returned 500: internal server error', count: 8, fromHours: 70, toHours: 2 },
];
/** Pine: Google overloads, read before its sign-in started failing two days ago. */
const PINE_ERRORS: ErrorSpec[] = [
  { group: null, models: ['gemini-3.1-pro-high', 'gemini-3.8-flash'], status: 503, type: 'upstream_error', message: 'Google returned 503: The model is overloaded. Please try again later.', count: 20, fromHours: 140, toHours: 0 },
];

function errorLogPayload(kind: FixtureKind, now: number): unknown {
  const specs = kind.errorLog ?? [];
  const random = seeded(`errors-${(kind.fixture as { seed?: string }).seed ?? kind.platform}`);
  const items: Array<Record<string, unknown> & { at: number }> = [];
  let id = 50_000;
  for (const spec of specs) for (let index = 0; index < spec.count; index++) {
    let at = now - (spec.toHours + random() * (spec.fromHours - spec.toHours)) * 3_600_000;
    if (spec.peakUtc) {
      const day = new Date(at);
      at = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), spec.peakUtc[0]) + random() * (spec.peakUtc[1] - spec.peakUtc[0]) * 3_600_000;
      if (at > now) continue;
    }
    const model = spec.models[Math.floor(random() * spec.models.length)]!;
    items.push(kind.platform === 'newapi'
      ? { at, id: id++, created_at: Math.floor(at / 1000), type: 5, content: spec.message, model_name: model, token_name: 'kineticrouter', group: spec.group ?? '', quota: 0, other: JSON.stringify({ status_code: spec.status, error_type: spec.type }) }
      : { at, id: id++, created_at: new Date(at).toISOString(), key_name: 'kineticrouter', model, status_code: spec.status, category: spec.type, message: spec.message, platform: 'anthropic', ...(spec.body ? { error_body: spec.body } : {}) });
  }
  const sorted = items.sort((left, right) => right.at - left.at).map(({ at: _at, ...item }) => item);
  return kind.platform === 'newapi'
    ? { success: true, message: '', data: { items: sorted, total: sorted.length, page: 1, page_size: 100 } }
    : { code: 0, message: 'success', data: { items: sorted, total: sorted.length, page: 1, page_size: 100, pages: 1 } };
}


export function payloadsFor(kind: FixtureKind, now: number): Payloads {
  const origin = kind.origin ?? now;
  switch (kind.platform) {
    case 'newapi': { const at = history(kind.fixture, kind.changes, origin); return { ...newApiPayloads(at(now), now, at), errors: errorLogPayload(kind, now) }; }
    case 'sub2api': { const at = history(kind.fixture, kind.changes, origin); return { ...sub2apiPayloads(at(now), now, at), errors: errorLogPayload(kind, now) }; }
    case 'oneapi': { const at = history(kind.fixture, kind.changes, origin); return oneApiPayloads(at(now), now, at); }
  }
}

/**
 * What a test request in `group` for `model` is really charged at on this
 * panel: the factors a live panel would write into the request's log.
 * Undefined when the panel does not serve the model in that group.
 */
export type ProbeTruth =
  | { platform: 'newapi'; group: number; ratio: number; completion: number; perCall?: number }
  | { platform: 'sub2api'; multiplier: number; base: { input: number; output: number; cacheRead?: number } }
  | { platform: 'oneapi'; group: number; ratio: number; completion: number };

export function probeTruth(kind: FixtureKind, group: string, model: string): ProbeTruth | undefined {
  switch (kind.platform) {
    case 'newapi': {
      const ratio = kind.fixture.groups[group]?.ratio;
      if (typeof ratio !== 'number') return undefined;
      const logged = kind.fixture.logs.find(spec => spec.group === group && spec.model === model);
      if (logged) return { platform: 'newapi', group: ratio, ratio: logged.ratio ?? 0, completion: logged.completion ?? 1, perCall: logged.perCall };
      const listed = kind.fixture.pricing.find(entry => entry.model === model && (entry.groups.includes('all') || entry.groups.includes(group)));
      if (listed) return { platform: 'newapi', group: ratio, ratio: listed.ratio ?? 0, completion: listed.completion ?? 1, perCall: listed.perCall };
      const truth = kind.truth?.[model];
      return truth ? { platform: 'newapi', group: ratio, ...truth } : undefined;
    }
    case 'sub2api': {
      const found = kind.fixture.groups.find(item => item.name === group);
      if (!found) return undefined;
      const base = kind.fixture.logs.find(spec => spec.groupId === found.id && spec.model === model)?.base
        ?? kind.fixture.plaza?.find(entry => entry.groupId === found.id)?.models.find(item => item.name === model)?.base
        ?? kind.truth?.[model];
      return base ? { platform: 'sub2api', multiplier: found.personal ?? found.rate, base } : undefined;
    }
    case 'oneapi': {
      if (group !== kind.fixture.group) return undefined;
      const groupRatio = kind.fixture.logs.find(spec => spec.format !== 'none')?.group ?? 1;
      const logged = kind.fixture.logs.find(spec => spec.model === model);
      if (logged) return { platform: 'oneapi', group: groupRatio, ratio: logged.ratio, completion: logged.completion };
      const truth = kind.truth?.[model];
      return truth ? { platform: 'oneapi', group: groupRatio, ...truth } : undefined;
    }
  }
}

export type DemoSeed = {
  id: string;
  name: string;
  baseUrl: string;
  auth: { method: 'password'; login: string; password: string } | { method: 'access_token'; userId: string; accessToken: string };
  funding: Funding;
  notes: string;
  kind: FixtureKind;
  /** The panel rejects the stored sign-in until it is replaced. */
  credentialsRejected?: boolean;
  /** Set when the main website is not just the panel's domain. */
  website?: string;
  /** Extra API addresses of the same panel. */
  routes?: Array<{ url: string; label: string }>;
  /** When the addresses were last timed; left out: never. */
  routeTestedHoursAgo?: number;
};

export const demoSeeds: DemoSeed[] = [
  {
    id: 'harbor-relay', name: 'Harbor Relay', baseUrl: 'https://api.harbor-relay.example',
    routes: [{ url: 'https://cf.harbor-relay.example', label: 'Cloudflare' }, { url: 'https://hk.harbor-relay.example', label: 'Hong Kong' }], routeTestedHoursAgo: 3,
    auth: { method: 'password', login: 'ops@kineticrouter.example', password: 'demo-password' },
    funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [
      { paid: { amount: 5, currency: 'USD' }, received: 33, at: '2026-10-02' },
      { paid: { amount: 5, currency: 'USD' }, received: 33, at: '2026-10-20' },
      { paid: { amount: 20, currency: 'USD' }, received: 140, at: '2026-11-12', note: 'Bulk deal' },
    ] },
    notes: 'Claude Max and ChatGPT Pro pools. Top-ups: $5 buys $33.',
    kind: {
      platform: 'sub2api', errorLog: HARBOR_ERRORS, fixture: {
        seed: 'harbor', balance: 412.8,
        groups: [
          { id: 1, name: 'default', description: 'Shared Claude pool.', platform: 'anthropic', rate: 1 },
          { id: 4, name: 'claude-pro', description: 'Claude Max accounts with priority routing.', platform: 'anthropic', rate: 0.6, personal: 0.55 },
          { id: 7, name: 'codex', description: 'ChatGPT Pro accounts.', platform: 'openai', rate: 0.25, peak: { start: '20:00', end: '23:00', multiplier: 1.5 } },
        ],
        plaza: [
          { groupId: 1, models: [{ name: 'claude-sonnet-5-5', base: sonnet }, { name: 'claude-opus-5-5', base: opus }, { name: 'claude-haiku-5', base: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 } }] },
          { groupId: 4, models: [{ name: 'claude-sonnet-5-5', base: sonnet }, { name: 'claude-opus-5-5', base: opus }] },
          { groupId: 7, models: [{ name: 'gpt-6-astra', base: astra }, { name: 'gpt-6.1-sol', base: sol }] },
        ],
        logs: [
          { groupId: 1, model: 'claude-sonnet-5-5', count: 12, shape: 'agent', cache: true, base: sonnet },
          { groupId: 4, model: 'claude-sonnet-5-5', count: 20, shape: 'agent', cache: true, base: sonnet },
          { groupId: 4, model: 'claude-opus-5-5', count: 8, shape: 'agent', cache: true, base: opus },
          { groupId: 7, model: 'gpt-6-astra', count: 10, shape: 'chat', cache: true, base: astra },
          { groupId: 7, model: 'gpt-6-luna', count: 15, shape: 'short', base: luna },
        ],
      },
      changes: [
        { daysAgo: 3, label: 'codex ×0.2 → ×0.25', revert: fixture => { fixture.groups.find(group => group.id === 7)!.rate = 0.2; } },
        { daysAgo: 6, label: 'claude-pro personal rate ×0.5 → ×0.55', revert: fixture => { fixture.groups.find(group => group.id === 4)!.personal = 0.5; } },
      ],
    },
  },
  {
    id: 'lumen-api', name: 'Lumen API', baseUrl: 'https://lumenapi.example', website: 'https://lumen-ai.example',
    routes: [{ url: 'https://cdn.lumenapi.example', label: 'CDN' }, { url: 'https://cf.lumenapi.example', label: 'Cloudflare' }], routeTestedHoursAgo: 5,
    auth: { method: 'access_token', userId: '1842', accessToken: 'nap_demo_9f2c41d7e8a0' },
    funding: { unit: 'CNY', unitsPerRawUnit: 7.3, basis: 'average', purchases: [{ paid: { amount: 300, currency: 'CNY' }, received: 3000, at: '2026-11-03', note: 'Alipay, 1:10 promotion' }] },
    notes: 'Panel shows prices and balance in ¥. Top up in CNY through the reseller portal.',
    kind: {
      platform: 'newapi', errorLog: LUMEN_ERRORS, fixture: {
        seed: 'lumen', version: 'v1.0.0-rc.48', price: 0.73, displayCny: 7.3, quotaUsd: 2569.1,
        groups: { default: { ratio: 1, desc: '默认分组' }, vip: { ratio: 0.8, desc: 'VIP 会员' }, svip: { ratio: 0.5, desc: 'SVIP 包月 · Claude 专线' }, auto: { ratio: 'auto', desc: '自动选择分组' } },
        pricing: [
          { model: 'claude-sonnet-5-5', groups: ['default', 'vip', 'svip'], ratio: 1, completion: 5, cache: 0.05, createCache: 1.25 },
          { model: 'claude-opus-5-5', groups: ['vip', 'svip'], ratio: 2, completion: 5, cache: 0.05, createCache: 1.25 },
          { model: 'gpt-6-astra', groups: ['all'], ratio: 5, completion: 5, cache: 0.1 },
          { model: 'gpt-6.1-sol', groups: ['default', 'vip'], ratio: 1, completion: 5, cache: 0.05 },
          { model: 'deepseek-v4-pro', groups: ['default'], ratio: 0.66, completion: 3, cache: 0.0333333 },
          { model: 'glm-5.3', groups: ['default', 'vip'], ratio: 0.7, completion: 3.1428571, cache: 0.1857143 },
          { model: 'gemini-3.1-pro-high', groups: ['vip'], ratio: 1, completion: 6, tiered: true },
        ],
        logs: [
          { group: 'default', model: 'claude-sonnet-5-5', count: 14, shape: 'agent', cache: true, ratio: 1, completion: 5, cacheRatio: 0.05, createCache: 1.25, other: 'full' },
          { group: 'svip', model: 'claude-opus-5-5', count: 6, shape: 'agent', cache: true, ratio: 2, completion: 5, cacheRatio: 0.05, createCache: 1.25, other: 'full' },
          { group: 'vip', model: 'kimi-k3.1-pro', count: 9, shape: 'chat', cache: true, ratio: 1, completion: 5, cacheRatio: 0.1, createCache: 1, other: 'full' },
          { group: 'default', model: 'grok-4.7', count: 10, shape: 'chat', ratio: 1, completion: 3, other: 'none' },
          { group: 'vip', model: 'gemini-3.1-pro-high', count: 12, shape: 'chat', ratio: 1, completion: 6, other: 'tiered' },
        ],
      },
      changes: [
        { daysAgo: 5, label: 'claude-opus-5-5 ratio 1.75 → 2', revert: fixture => {
          fixture.pricing.find(entry => entry.model === 'claude-opus-5-5')!.ratio = 1.75;
          for (const spec of fixture.logs) if (spec.model === 'claude-opus-5-5') spec.ratio = 1.75;
        } },
        { daysAgo: 9, label: 'svip ×0.6 → ×0.5', revert: fixture => { fixture.groups.svip!.ratio = 0.6; } },
      ],
    },
  },
  {
    id: 'orbit-gate', name: 'Orbit Gate', baseUrl: 'https://orbitgate.example',
    auth: { method: 'access_token', userId: '77', accessToken: '3f9a1c0e5b7d42e8a6c1f0b9d2e4a7c3' },
    funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [{ paid: { amount: 100, currency: 'CNY' }, received: 100, at: '2026-10-15', note: '¥1 per $1' }] },
    notes: 'One API panel; groups are not listed to users.',
    kind: {
      platform: 'oneapi', fixture: {
        seed: 'orbit', group: 'vip', quotaUsd: 364.8,
        models: ['gpt-6.1-sol', 'claude-sonnet-5-5', 'deepseek-flash', 'deepseek-v4-pro', 'minimax-m3', 'qwen-4-max', 'glm-5.3-flash'],
        logs: [
          { model: 'gpt-6.1-sol', count: 16, shape: 'chat', ratio: 1, group: 0.75, completion: 5, format: 'current' },
          { model: 'claude-sonnet-5-5', count: 12, shape: 'chat', ratio: 1, group: 0.75, completion: 5, format: 'legacy' },
          { model: 'deepseek-flash', count: 3, shape: 'short', ratio: 0.15, group: 0.75, completion: 4, format: 'current' },
          { model: 'deepseek-v4-pro', count: 9, shape: 'chat', ratio: 0.66, group: 0.75, completion: 3, format: 'current' },
          { model: 'minimax-m3', count: 1, shape: 'short', ratio: 0.15, group: 0.75, completion: 4, format: 'none' },
          { model: 'qwen-4-max', count: 7, shape: 'chat', ratio: 1.2345, group: 0.75, completion: 3, format: 'current' },
        ],
      },
      changes: [{ daysAgo: 8, label: 'vip ×0.8 → ×0.75', revert: fixture => { for (const spec of fixture.logs) spec.group = 0.8; } }],
      truth: { 'glm-5.3-flash': { ratio: 0.075, completion: 3.3333 } },
    },
  },
  {
    id: 'cobalt-hub', name: 'Cobalt Hub', baseUrl: 'https://cobalt-hub.example',
    routes: [{ url: 'https://cdd.cobalt-hub.example', label: '' }], routeTestedHoursAgo: 20,
    auth: { method: 'password', login: 'billing@kineticrouter.example', password: 'demo-password' },
    funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [{ paid: { amount: 150, currency: 'USD' }, received: 1000, at: '2026-09-28', note: 'Enterprise contract' }] },
    notes: 'Enterprise contract for Opus. Gemini image per call.',
    kind: {
      platform: 'newapi', fixture: {
        seed: 'cobalt', version: 'v0.13.2', price: 7.3, quotaUsd: 812.4,
        groups: { default: { ratio: 1, desc: 'Default' }, enterprise: { ratio: 0.85, desc: 'Enterprise contract' } },
        pricing: [
          { model: 'gpt-6-astra', groups: ['all'], ratio: 5, completion: 5, cache: 0.1 },
          { model: 'gpt-6.1-sol', groups: ['all'], ratio: 1, completion: 5, cache: 0.05 },
          { model: 'gemini-3.1-pro-high', groups: ['all'], ratio: 1, completion: 6, cache: 0.1 },
          { model: 'gemini-3.8-flash', groups: ['all'], ratio: 0.375, completion: 5, cache: 0.1 },
          { model: 'gemini-3.1-flash-image', groups: ['default'], perCall: 0.039 },
          { model: 'claude-opus-5-5', groups: ['enterprise'], ratio: 2, completion: 5, cache: 0.05, createCache: 1.25 },
        ],
        logs: [
          { group: 'enterprise', model: 'claude-opus-5-5', count: 10, shape: 'agent', cache: true, ratio: 2.12, completion: 5, cacheRatio: 0.05, createCache: 1.25, other: 'full' },
          { group: 'default', model: 'gemini-3.1-flash-image', count: 8, shape: 'image', perCall: 0.039, other: 'full' },
          { group: 'default', model: 'gpt-6-astra', count: 6, shape: 'chat', cache: true, ratio: 5, completion: 5, cacheRatio: 0.1, other: 'full' },
        ],
      },
      changes: [{ daysAgo: 4, label: 'enterprise Opus charged at ratio 2.12, price list still 2', revert: fixture => { for (const spec of fixture.logs) if (spec.model === 'claude-opus-5-5') spec.ratio = 2; } }],
    },
  },
  {
    id: 'pine-proxy', name: 'Pine Proxy', baseUrl: 'https://pine-proxy.example', routeTestedHoursAgo: 26,
    auth: { method: 'password', login: 'ops@kineticrouter.example', password: 'expired-password' },
    funding: { unit: 'CNY', unitsPerRawUnit: 1, basis: 'average', purchases: [{ paid: { amount: 30, currency: 'USD' }, received: 250, at: '2026-11-18', note: 'Pay in $, balance in ¥' }] },
    notes: 'Gemini accounts. Prices and balance are in ¥ (e.g. ¥3 per 1M input tokens). Model plaza is off.',
    credentialsRejected: true,
    kind: {
      platform: 'sub2api', errorLog: PINE_ERRORS, fixture: {
        seed: 'pine', balance: 812.5,
        groups: [
          { id: 2, name: 'default', description: 'Gemini pool.', platform: 'gemini', rate: 1 },
          { id: 5, name: 'gemini-pro', description: 'Gemini Ultra accounts.', platform: 'gemini', rate: 0.7 },
        ],
        plaza: null,
        logs: [
          { groupId: 2, model: 'gemini-2.5-pro', count: 9, shape: 'chat', base: { input: 1.875, output: 15, cacheRead: 0.1875 } },
          { groupId: 5, model: 'gemini-3.1-pro-high', count: 11, shape: 'chat', cache: true, base: { input: 3, output: 18, cacheRead: 0.3 } },
          { groupId: 5, model: 'gemini-3.8-flash', count: 14, shape: 'short', base: { input: 1.125, output: 5.625, cacheRead: 0.1125 } },
        ],
      },
      changes: [{ daysAgo: 12, label: 'gemini-pro ×0.65 → ×0.7', revert: fixture => { fixture.groups.find(group => group.id === 5)!.rate = 0.65; } }],
    },
  },
];

/** Sample data for a provider added in the demo: a plausible panel of the chosen platform. */
export function templateFor(platform: Platform, seed: string): FixtureKind {
  switch (platform) {
    case 'newapi': return {
      platform, fixture: {
        seed, version: 'v1.0.0-rc.52', price: 2.5, quotaUsd: 150,
        groups: { default: { ratio: 1, desc: 'Default' }, vip: { ratio: 0.7, desc: 'VIP' } },
        pricing: [
          { model: 'claude-sonnet-5-5', groups: ['all'], ratio: 1, completion: 5, cache: 0.05, createCache: 1.25 },
          { model: 'gpt-6.1-sol', groups: ['all'], ratio: 1, completion: 5, cache: 0.05 },
          { model: 'deepseek-flash', groups: ['default'], ratio: 0.15, completion: 4, cache: 0.02 },
          { model: 'gemini-3.1-pro-high', groups: ['vip'], ratio: 1, completion: 6, tiered: true },
        ],
        logs: [
          { group: 'vip', model: 'claude-sonnet-5-5', count: 8, shape: 'agent', cache: true, ratio: 1, completion: 5, cacheRatio: 0.05, createCache: 1.25, other: 'full' },
          { group: 'vip', model: 'kimi-k3', count: 5, shape: 'chat', ratio: 1.5, completion: 5, other: 'full' },
        ],
      },
    };
    case 'sub2api': return {
      platform, fixture: {
        seed, balance: 120,
        groups: [
          { id: 1, name: 'default', description: 'Standard pool.', platform: 'anthropic', rate: 1 },
          { id: 2, name: 'pro', description: 'Priority accounts.', platform: 'anthropic', rate: 0.5 },
        ],
        plaza: [
          { groupId: 1, models: [{ name: 'claude-sonnet-5-5', base: sonnet }, { name: 'claude-opus-5-5', base: opus }] },
          { groupId: 2, models: [{ name: 'claude-sonnet-5-5', base: sonnet }, { name: 'gpt-6.1-sol', base: sol, tiered: true }] },
        ],
        logs: [
          { groupId: 2, model: 'claude-sonnet-5-5', count: 10, shape: 'agent', cache: true, base: sonnet },
          { groupId: 2, model: 'claude-opus-5-5', count: 6, shape: 'agent', cache: true, base: opus },
        ],
      },
    };
    case 'oneapi': return {
      platform, fixture: {
        seed, group: 'default', quotaUsd: 80,
        models: ['gpt-6.1-sol', 'claude-sonnet-5-5', 'deepseek-v4-pro'],
        logs: [
          { model: 'gpt-6.1-sol', count: 9, shape: 'chat', ratio: 1, group: 0.9, completion: 5, format: 'current' },
          { model: 'claude-sonnet-5-5', count: 6, shape: 'chat', ratio: 1, group: 0.9, completion: 5, format: 'current' },
        ],
      },
      truth: { 'deepseek-v4-pro': { ratio: 0.66, completion: 3 } },
    };
  }
}
