import { seeded, times, tokens, type TokenShape } from './random.js';

/**
 * Your own Sub2API (the selling side), in the admin response shapes of v0.2.26.
 * Groups price their models three ways, as Sub2API does: a group's own
 * `model_pricing` (codex → gpt-6-luna), a channel's (Anthropic, OpenAI, Open
 * models) and the catalogue (the Gemini models).
 *
 * Its upstream accounts point at the five demo providers, plus a subscription
 * OAuth account and a relay that is not in the dashboard. Sub2API never shows an
 * account's key, so the provider group comes from Sub2API's billing snapshot
 * (accounts on another Sub2API with its 30-minute check on), from its group
 * check (`sampleGroupPreviews`: hand-made accounts on another Sub2API), from
 * you, from the key's requests in the provider's logs, or from the panel
 * having one group.
 *
 * No group has Model Routing rules or composite routes yet, every account can
 * be scheduled and its model list is empty (every model): Sub2API decides who
 * serves each model until the dashboard changes that.
 *
 * Failures come as ops monitoring lists them: `requestErrors`, what your
 * customers got, and `upstreamErrors`, every failure at a provider. The second
 * repeats each provider-side failure of the first (same request id and
 * account), and adds the ones Sub2API retried on another account.
 */
type Base = { input: number; output: number; cacheRead?: number; cacheWrite?: number };
const perToken = (base: Base) => ({
  billing_mode: 'token', input_price: base.input / 1e6, output_price: base.output / 1e6,
  cache_read_price: base.cacheRead === undefined ? null : base.cacheRead / 1e6, cache_write_price: base.cacheWrite === undefined ? null : base.cacheWrite / 1e6,
  cache_write_1h_price: null, per_request_price: null, intervals: [],
});

const prices: Record<string, Base> = {
  // Your prices need not follow the official ratios: cache reads here cost customers 3× the official rate.
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.3, cacheWrite: 2.5 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'gpt-6-astra': { input: 10, output: 60, cacheRead: 1, cacheWrite: 12.5 },
  'gpt-6.1-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'gpt-6-luna': { input: 0.12, output: 0.6, cacheRead: 0.012 },
  'deepseek-v4-pro': { input: 1.32, output: 3.96, cacheRead: 0.044 },
  'glm-5.3': { input: 1.4, output: 4.4, cacheRead: 0.26 },
  'kimi-k3.1-pro': { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 },
  'grok-4.7': { input: 2, output: 6 },
  'gemini-3.1-pro-high': { input: 2, output: 12, cacheRead: 0.2 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75, cacheRead: 0.075 },
  'gemini-2.5-pro': { input: 1.25, output: 10, cacheRead: 0.125 },
};

/** When the sample groups and accounts were made and last edited (Sub2API's `created_at` / `updated_at`; every group write moves `updated_at`). */
const SAMPLE_CREATED_AT = '2026-10-01T08:00:00.000Z';
const SAMPLE_UPDATED_AT = '2026-11-20T08:00:00.000Z';

const groups = [
  { id: 11, name: 'claude', description: 'Claude, standard rate.', platform: 'anthropic', rate_multiplier: 1.5, is_exclusive: false, model_pricing: [] },
  { id: 12, name: 'claude-max', description: 'Claude for heavy users.', platform: 'anthropic', rate_multiplier: 0.8, is_exclusive: true, model_pricing: [] },
  { id: 13, name: 'codex', description: 'OpenAI models for coding tools.', platform: 'openai', rate_multiplier: 0.6, is_exclusive: false, model_pricing: [{ platform: 'openai', models: ['gpt-6-luna'], ...perToken(prices['gpt-6-luna']!) }] },
  { id: 14, name: 'gemini', description: 'Gemini models.', platform: 'gemini', rate_multiplier: 2, is_exclusive: false, model_pricing: [] },
  { id: 15, name: 'cn-models', description: 'DeepSeek, GLM, Kimi and Grok.', platform: 'openai', rate_multiplier: 1.6, is_exclusive: false, model_pricing: [] },
].map(group => ({
  ...group, status: 'active', subscription_type: 'standard', peak_rate_enabled: false, long_context_pricing_enabled: false, account_count: 0, active_account_count: 0,
  model_routing: {} as Record<string, string[]>, model_routing_enabled: false, created_at: SAMPLE_CREATED_AT, updated_at: SAMPLE_UPDATED_AT,
}));

const channels = [
  { id: 1, name: 'Anthropic', status: 'active', group_ids: [11, 12], model_pricing: ['claude-sonnet-5-5', 'claude-opus-5-5'].map(model => ({ platform: 'anthropic', models: [model], ...perToken(prices[model]!) })) },
  { id: 2, name: 'OpenAI', status: 'active', group_ids: [13], model_pricing: ['gpt-6-astra', 'gpt-6.1-sol'].map(model => ({ platform: 'openai', models: [model], ...perToken(prices[model]!) })) },
  { id: 3, name: 'Open models', status: 'active', group_ids: [15], model_pricing: ['deepseek-v4-pro', 'glm-5.3', 'kimi-k3.1-pro', 'grok-4.7'].map(model => ({ platform: 'openai', models: [model], ...perToken(prices[model]!) })) },
];

const accounts = [
  { id: 101, name: 'lumen-claude-svip', platform: 'anthropic', type: 'apikey', base: 'https://cdn.lumenapi.example', groups: [11] },
  { id: 102, name: 'harbor-claude-pro', platform: 'anthropic', type: 'apikey', base: 'https://api.harbor-relay.example', groups: [11, 12] },
  { id: 103, name: 'harbor-codex', platform: 'openai', type: 'apikey', base: 'https://edge.harbor-relay.example', groups: [13] },
  { id: 104, name: 'pine-gemini', platform: 'gemini', type: 'apikey', base: 'https://pine-proxy.example', groups: [14] },
  { id: 105, name: 'cobalt-enterprise', platform: 'gemini', type: 'apikey', base: 'https://cobalt-hub.example/v1', groups: [14] },
  { id: 106, name: 'lumen-default', platform: 'openai', type: 'apikey', base: 'https://lumenapi.example', groups: [15] },
  { id: 107, name: 'lumen-kimi', platform: 'openai', type: 'apikey', base: 'https://lumenapi.example', groups: [15] },
  { id: 108, name: 'orbit-deepseek', platform: 'openai', type: 'apikey', base: 'https://orbitgate.example', groups: [15] },
  { id: 109, name: 'claude-max-oauth-3', platform: 'anthropic', type: 'oauth', base: null, groups: [12] },
  { id: 110, name: 'quickrelay-glm', platform: 'openai', type: 'apikey', base: 'https://api.quickrelay.example', groups: [15] },
  // A spare Harbor key added by hand and not in any group yet: Harbor no longer accepts it.
  { id: 111, name: 'harbor-claude-spare', platform: 'anthropic', type: 'apikey', base: 'https://api.harbor-relay.example', groups: [] as number[] },
];

/**
 * Accounts with Sub2API's 30-minute billing check on: their upstream is
 * another Sub2API (Harbor Relay, Pine Proxy), so the snapshots below exist.
 * harbor-codex (103) and harbor-claude-spare (111) were made by hand, with the
 * check off: their group comes from the group check (`sampleGroupPreviews`).
 */
const billingChecked = new Set([102, 104]);

/** What a provider answers your Sub2API's group check for an account's key (FakeSub2Api): its group, no group name, or an error. */
export type SampleGroupPreview = { group: string } | 'unsupported' | 'failed' | 'invalid';

/**
 * The answer each sample account's provider gives to your Sub2API's group
 * check (`POST admin/accounts/upstream-billing-probe/group-preview`), by
 * account id. Harbor Relay and Pine Proxy run Sub2API, so they name the
 * key's group; Harbor refuses the spare key (111). Accounts left out are at
 * providers without the check (New API, One API): no group name.
 */
export const sampleGroupPreviews: Record<number, SampleGroupPreview> = {
  102: { group: 'claude-pro' },
  103: { group: 'codex' },
  104: { group: 'gemini-pro' },
  111: 'failed',
};

/** Accounts whose group you already chose in an earlier visit (Sub2API cannot tell which key group they use). */
export const ownAccountGroups: Record<string, { upstreamId: string; group: string }> = {
  101: { upstreamId: 'lumen-api', group: 'svip' },
  105: { upstreamId: 'cobalt-hub', group: 'enterprise' },
  106: { upstreamId: 'lumen-api', group: 'default' },
};

const traffic: Array<{ group: number; account: number; model: string; count: number; shape: TokenShape; cache?: boolean }> = [
  { group: 11, account: 101, model: 'claude-sonnet-5-5', count: 120, shape: 'agent', cache: true },
  { group: 11, account: 101, model: 'claude-opus-5-5', count: 30, shape: 'agent', cache: true },
  { group: 11, account: 102, model: 'claude-sonnet-5-5', count: 50, shape: 'agent', cache: true },
  { group: 11, account: 102, model: 'claude-opus-5-5', count: 12, shape: 'agent', cache: true },
  { group: 12, account: 102, model: 'claude-sonnet-5-5', count: 90, shape: 'agent', cache: true },
  { group: 12, account: 102, model: 'claude-opus-5-5', count: 25, shape: 'agent', cache: true },
  { group: 12, account: 109, model: 'claude-sonnet-5-5', count: 20, shape: 'agent', cache: true },
  { group: 13, account: 103, model: 'gpt-6-astra', count: 60, shape: 'chat', cache: true },
  { group: 13, account: 103, model: 'gpt-6.1-sol', count: 80, shape: 'chat', cache: true },
  { group: 13, account: 103, model: 'gpt-6-luna', count: 150, shape: 'short' },
  { group: 14, account: 104, model: 'gemini-3.1-pro-high', count: 70, shape: 'chat', cache: true },
  { group: 14, account: 104, model: 'gemini-3.8-flash', count: 120, shape: 'short' },
  { group: 14, account: 104, model: 'gemini-2.5-pro', count: 25, shape: 'chat' },
  { group: 14, account: 105, model: 'gemini-3.1-pro-high', count: 40, shape: 'chat', cache: true },
  { group: 14, account: 105, model: 'gemini-3.8-flash', count: 30, shape: 'short' },
  { group: 15, account: 106, model: 'deepseek-v4-pro', count: 90, shape: 'chat', cache: true },
  { group: 15, account: 106, model: 'glm-5.3', count: 60, shape: 'chat' },
  { group: 15, account: 106, model: 'grok-4.7', count: 40, shape: 'chat' },
  { group: 15, account: 107, model: 'kimi-k3.1-pro', count: 70, shape: 'chat', cache: true },
  { group: 15, account: 108, model: 'deepseek-v4-pro', count: 30, shape: 'chat', cache: true },
  { group: 15, account: 110, model: 'glm-5.3', count: 10, shape: 'chat' },
];

/**
 * How each upstream account behaves, so health has stories to find. Timings
 * and errors come from their own random stream, so prices and token counts
 * stay exactly as they were.
 * - harbor-claude-pro (102): Harbor rotates its Claude accounts, so most cached
 *   prompts miss and are written again: cache hit far below Lumen's for the same model.
 * - harbor-codex (103): rate-limited at Harbor's busy hours (20:00–23:00 China time, 12:00–15:00 UTC).
 * - pine-gemini (104): every request has failed for the last 3 hours: the balance on Pine ran out.
 * - lumen-claude-svip (101): about an hour, 5–6 hours ago, when Lumen had no channel for claude-opus in svip.
 * - orbit-deepseek (108): works, but its first token takes about 2.5× as long as Lumen's.
 * - harbor-claude-pro (102) again: about 1 request in 50 gets "Overloaded" (529)
 *   from Harbor, which your Sub2API retries on another account. Your customers
 *   never see these, so they show as retried, not as failures.
 */
type Incident = { model: string; count: number; fromHours: number; toHours: number; status: number; type: string; message: string };
type Perf = { ttft: number; jitter: number; tps: number; errorRate: number; cacheMiss?: number; rateLimitPeak?: boolean; outageHours?: number; authErrors?: boolean; incidents?: Incident[] };
const perf: Record<number, Perf> = {
  101: { ttft: 950, jitter: 0.35, tps: 64, errorRate: 0.004, incidents: [{ model: 'claude-opus-5-5', count: 10, fromHours: 6, toHours: 5, status: 503, type: 'upstream_error', message: 'No available channel for model claude-opus-5-5 under group svip' }] },
  102: { ttft: 1400, jitter: 0.45, tps: 52, errorRate: 0.012, cacheMiss: 0.85 },
  103: { ttft: 620, jitter: 0.3, tps: 88, errorRate: 0.006, rateLimitPeak: true },
  104: { ttft: 1250, jitter: 0.4, tps: 70, errorRate: 0.01, outageHours: 3 },
  105: { ttft: 820, jitter: 0.3, tps: 95, errorRate: 0.003 },
  106: { ttft: 1100, jitter: 0.4, tps: 48, errorRate: 0.008 },
  107: { ttft: 1500, jitter: 0.5, tps: 40, errorRate: 0.02 },
  108: { ttft: 2800, jitter: 0.55, tps: 21, errorRate: 0.03 },
  109: { ttft: 780, jitter: 0.3, tps: 60, errorRate: 0.002 },
  110: { ttft: 1300, jitter: 0.4, tps: 45, errorRate: 0.05, authErrors: true },
};

const errorSamples = {
  server: [[502, 'upstream_error', 'Upstream returned 502 Bad Gateway'], [500, 'upstream_error', 'Upstream returned 500 Internal Server Error'], [529, 'upstream_error', 'Overloaded']],
  balance: [[403, 'billing_error', 'Insufficient account balance']],
  timeout: [[504, 'timeout', 'Upstream request timed out after 300s']],
  rate_limit: [[429, 'rate_limit', 'Rate limit exceeded for this group, try again later']],
  auth: [[401, 'upstream_auth', 'Invalid API key']],
  client: [[400, 'invalid_request', 'prompt is too long: 214377 tokens > 200000 maximum']],
} as const;

/** Each traffic row stands for this many requests, so a week looks like a week. */
const SCALE = 10;
/** Share of harbor-claude-pro's requests that fail at Harbor and are retried on another account. */
const RETRIED_SHARE = 0.02;

/**
 * The sample groups and upstream accounts alone, as `GET admin/groups/all`
 * and `GET admin/accounts` answer (v0.2.26 DTO fields: `notes`, `extra`,
 * `expires_at`, `auto_pause_on_expired`, `created_at`, `updated_at`; no
 * `load_factor`, which Sub2API leaves out when it is not set). They do not
 * depend on the time, so FakeSub2Api starts from them without building the
 * week of traffic.
 */
export function ownObjects(): { groups: Envelope; accounts: Envelope } {
  return {
    groups: { code: 0, message: 'success', data: structuredClone(groups) },
    accounts: {
      code: 0, message: 'success',
      data: {
        items: accounts.map(account => ({
          id: account.id, name: account.name, notes: null, platform: account.platform, type: account.type,
          credentials: account.base ? { base_url: account.base, model_mapping: {} } : {}, credentials_status: { has_api_key: account.type === 'apikey' },
          extra: billingChecked.has(account.id) ? { upstream_billing_probe_enabled: true } : {},
          status: 'active', schedulable: true, priority: 1, concurrency: 5, rate_multiplier: null, group_ids: [...account.groups],
          expires_at: null, auto_pause_on_expired: true, created_at: SAMPLE_CREATED_AT, updated_at: SAMPLE_UPDATED_AT,
        })),
        total: accounts.length, page: 1, page_size: 1000, pages: 1,
      },
    },
  };
}

export function ownPayloads(now: number): Record<string, unknown> {
  const random = seeded('own-sub2api');
  const timing = seeded('own-perf');
  const items: Array<Record<string, unknown>> = [];
  const errors: Array<Record<string, unknown>> = [];
  let id = 900_000, errorId = 700_000;
  const peakHour = (at: number) => { const hour = new Date(at).getUTCHours(); return hour >= 12 && hour < 15; };
  for (const flow of traffic) {
    const multiplier = groups.find(group => group.id === flow.group)!.rate_multiplier;
    const price = prices[flow.model]!;
    const profile = perf[flow.account]!;
    const platform = accounts.find(account => account.id === flow.account)!.platform;
    const fail = (at: number, kind: keyof typeof errorSamples) => {
      const samples = errorSamples[kind];
      const [status, type, message] = samples[Math.floor(timing() * samples.length)]!;
      errors.push({ id: errorId, request_id: `req-${errorId++}`, created_at: new Date(at).toISOString(), account_id: flow.account, group_id: flow.group, model: flow.model, platform, status_code: status, error_type: type, message, duration_ms: kind === 'timeout' ? 300_000 : Math.round(200 + timing() * 2_000) });
    };
    for (const at of times(random, flow.count * SCALE, now)) {
      const size = tokens(random, flow.shape, flow.cache ?? false);
      // Inside an outage nothing succeeds (the failures are added below).
      if (profile.outageHours && at > now - profile.outageHours * 3_600_000) continue;
      if (profile.cacheMiss && size.cacheRead > 0 && timing() < profile.cacheMiss) { size.cacheWrite += size.cacheRead; size.cacheRead = 0; }
      const slow = profile.rateLimitPeak && peakHour(at) ? 1.6 : 1;
      const tail = timing() < 0.05 ? 2.5 : 1;
      const firstToken = Math.round(profile.ttft * slow * tail * Math.exp((timing() - 0.5) * 2 * profile.jitter));
      const speed = profile.tps * (0.8 + timing() * 0.4);
      const total = (size.input * price.input + size.output * price.output + size.cacheRead * (price.cacheRead ?? price.input) + size.cacheWrite * (price.cacheWrite ?? price.input)) / 1e6;
      items.push({
        id: id++, user_id: 5000 + Math.floor(random() * 300), api_key_id: 1, account_id: flow.account, group_id: flow.group, model: flow.model, upstream_model: flow.model,
        input_tokens: size.input, output_tokens: size.output, cache_read_tokens: size.cacheRead, cache_creation_tokens: size.cacheWrite,
        total_cost: Number(total.toFixed(10)), actual_cost: Number((total * multiplier).toFixed(10)), rate_multiplier: multiplier, account_rate_multiplier: null,
        billing_mode: 'token', stream: true, created_at: new Date(at).toISOString(),
        first_token_ms: firstToken, duration_ms: Math.round(firstToken + size.output / speed * 1000),
      });
    }
    const requests = flow.count * SCALE;
    for (const at of times(timing, Math.round(requests * profile.errorRate), now)) {
      const pick = timing();
      fail(at, profile.authErrors && pick < 0.5 ? 'auth' : pick < 0.55 ? 'server' : pick < 0.8 ? 'timeout' : 'rate_limit');
    }
    // Customers' own mistakes: not the provider's fault, and not counted against its health.
    for (const at of times(timing, Math.round(requests * 0.004), now)) fail(at, 'client');
    if (profile.rateLimitPeak) {
      for (let index = 0; index < Math.round(requests * 0.09); index++) {
        const day = new Date(now - Math.floor(timing() * 6) * 86_400_000);
        const at = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 12) + Math.floor(timing() * 3 * 3_600_000);
        if (at < now) fail(at, 'rate_limit');
      }
    }
    if (profile.outageHours) {
      for (let at = now - profile.outageHours * 3_600_000; at < now - 60_000; at += Math.round((2 + timing() * 4) * 60_000)) fail(at, 'balance');
    }
    for (const incident of (profile.incidents ?? []).filter(item => item.model === flow.model)) {
      for (let index = 0; index < incident.count; index++) {
        const at = now - (incident.toHours + timing() * (incident.fromHours - incident.toHours)) * 3_600_000;
        errors.push({ id: errorId, request_id: `req-${errorId++}`, created_at: new Date(at).toISOString(), account_id: flow.account, group_id: flow.group, model: flow.model, platform, status_code: incident.status, error_type: incident.type, message: incident.message, duration_ms: Math.round(150 + timing() * 600) });
      }
    }
  }
  errors.sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)));
  items.sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)));
  // Every failure at a provider: those your customers got (same request and account), then those retried on another account.
  let upstreamId = 800_000;
  const upstream: Array<Record<string, unknown>> = errors
    .filter(error => Number(error.status_code) !== 400)
    .map(({ id: _id, duration_ms: _duration, ...error }) => ({ ...error, id: upstreamId++ }));
  const retrying = seeded('own-retried');
  for (const flow of traffic.filter(item => item.account === 102)) {
    for (const at of times(retrying, Math.round(flow.count * SCALE * RETRIED_SHARE), now)) {
      upstream.push({ id: upstreamId, request_id: `req-r${upstreamId++}`, created_at: new Date(at).toISOString(), account_id: flow.account, group_id: flow.group, model: flow.model, platform: 'anthropic', status_code: 529, error_type: 'upstream_error', message: 'Overloaded' });
    }
  }
  upstream.sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)));
  const catalogue = Object.fromEntries(Object.entries(prices).map(([model, base]) => [model, { code: 0, message: 'success', data: { found: true, ...perToken(base) } }]));
  const objects = ownObjects();
  return {
    groups: objects.groups,
    channels: { code: 0, message: 'success', data: { items: channels, total: channels.length, page: 1, page_size: 1000, pages: 1 } },
    catalogue,
    accounts: objects.accounts,
    compositeRoutes: Object.fromEntries(groups.map(group => [group.id, { code: 0, message: 'success', data: [] }])),
    // Snapshots exist only for accounts whose upstream is another Sub2API (here Harbor Relay and Pine Proxy).
    billingRates: { code: 0, message: 'success', data: [
      { account_id: 102, group_name: 'claude-pro', effective_rate_multiplier: 0.55, synced_at: new Date(now - 3_600_000).toISOString() },
      { account_id: 104, group_name: 'gemini-pro', effective_rate_multiplier: 0.7, synced_at: new Date(now - 3_600_000).toISOString() },
    ] },
    usage: { code: 0, message: 'success', data: { items, total: items.length, page: 1, page_size: items.length, pages: 1 } },
    requestErrors: { code: 0, message: 'success', data: { items: errors, total: errors.length, page: 1, page_size: errors.length, pages: 1 } },
    upstreamErrors: { code: 0, message: 'success', data: { items: upstream, total: upstream.length, page: 1, page_size: upstream.length, pages: 1 } },
  };
}

/** A reply as Sub2API wraps it. */
export type Envelope = { code: number; message: string; data: unknown };
type ListData = { items: Array<Record<string, unknown>>; total: number } & Record<string, unknown>;

/** One page of a sample list reply, as Sub2API pages it. */
export function pageSample(reply: unknown, page: number, size: number): unknown {
  if (!Number.isFinite(size)) return reply;
  const { data, ...envelope } = reply as Envelope & { data: ListData };
  return { ...envelope, data: { ...data, items: data.items.slice((page - 1) * size, page * size), total: data.items.length, page, page_size: size, pages: Math.max(1, Math.ceil(data.items.length / size)) } };
}
