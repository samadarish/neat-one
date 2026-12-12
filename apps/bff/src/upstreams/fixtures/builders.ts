import { seeded, times, tokens, type TokenShape } from './random.js';

/**
 * Builders for sample replies in each platform's real response shape, keyed by
 * the endpoint keys in packages/upstream-client/src/{newapi,sub2api,oneapi}.ts. The adapters'
 * normalisers read these exactly as they will read a live panel.
 */
export type Payloads = Record<string, unknown>;
type Base = { input: number; output: number; cacheRead?: number; cacheWrite?: number };
const QUOTA_PER_UNIT = 500_000;

// ---------------------------------------------------------------- New API

export type NewApiFixture = {
  seed: string;
  version: string;
  /** `/api/status.price`: the panel's top-up price per quota dollar. */
  price: number;
  /** Show money as ¥ at this many yuan per internal dollar (`quota_display_type` CNY). */
  displayCny?: number;
  quotaUsd: number;
  groups: Record<string, { ratio: number | 'auto'; desc: string }>;
  pricing: Array<{ model: string; groups: string[]; ratio?: number; completion?: number; cache?: number; createCache?: number; perCall?: number; tiered?: boolean }>;
  logs: Array<{
    group: string; model: string; count: number; shape: TokenShape; cache?: boolean;
    /** What the panel really charged: ratios, or a per-call price. */
    ratio?: number; completion?: number; cacheRatio?: number; createCache?: number; perCall?: number;
    /** `full`: factors in `other`; `none`: older rows without them; `tiered`: billed by an expression. */
    other: 'full' | 'none' | 'tiered';
  }>;
};

/** Logs cover this many days, at twice the listed count, so price changes have requests on both sides. */
export const LOG_DAYS = 14;
const LOG_DENSITY = 2;

/**
 * `fixture` is the panel as it is at `now`. `stateAt` gives the panel as it was
 * at an earlier moment, so each request is charged at the price of its day.
 */
export function newApiPayloads(fixture: NewApiFixture, now: number, stateAt: (at: number) => NewApiFixture = () => fixture): Payloads {
  const random = seeded(fixture.seed);
  const items: unknown[] = [];
  let id = 90_000;
  for (const [index, current] of fixture.logs.entries()) {
    for (const at of times(random, current.count * LOG_DENSITY, now, LOG_DAYS)) {
      const state = stateAt(at), spec = state.logs[index] ?? current;
      const groupRatio = state.groups[spec.group]?.ratio;
      const group = typeof groupRatio === 'number' ? groupRatio : 1;
      const size = tokens(random, spec.shape, spec.cache ?? false);
      const ratio = spec.ratio ?? 0, completion = spec.completion ?? 1, cacheRatio = spec.cacheRatio ?? 0.1, createCache = spec.createCache ?? 1.25;
      const quota = spec.perCall !== undefined
        ? Math.round(spec.perCall * group * QUOTA_PER_UNIT)
        : Math.round((size.input + size.cacheRead * cacheRatio + size.cacheWrite * createCache + size.output * completion) * ratio * group);
      const other = spec.other === 'none' ? '' : JSON.stringify(spec.other === 'tiered'
        ? { billing_mode: 'tiered_expr', expr_b64: 'cHJvbXB0IDw9IDIwMGsgPyAxIDogMg==', group_ratio: group, cache_tokens: size.cacheRead, frt: Math.round(300 + random() * 900) }
        : {
            model_ratio: spec.perCall !== undefined ? 0 : ratio, group_ratio: group, completion_ratio: spec.perCall !== undefined ? 0 : completion,
            cache_tokens: size.cacheRead, cache_ratio: cacheRatio, cache_creation_tokens: size.cacheWrite, cache_creation_ratio: createCache,
            model_price: spec.perCall ?? -1, user_group_ratio: -1, frt: Math.round(300 + random() * 900),
          });
      items.push({
        id: id++, user_id: 1842, created_at: Math.floor(at / 1000), type: 2, content: '', username: 'kr-ops', token_name: 'kr-pool-1',
        model_name: spec.model, quota, prompt_tokens: size.input + size.cacheRead + size.cacheWrite, completion_tokens: size.output,
        use_time: Math.round(2 + random() * 40), is_stream: true, channel: 0, channel_name: '', token_id: 7, group: spec.group, ip: '',
        request_id: `req_${(id * 7919).toString(36)}`, other,
      });
    }
  }
  items.sort((left, right) => (right as { created_at: number }).created_at - (left as { created_at: number }).created_at);
  return {
    status: { success: true, message: '', data: { version: fixture.version, quota_per_unit: QUOTA_PER_UNIT, display_in_currency: true, quota_display_type: fixture.displayCny ? 'CNY' : 'USD', usd_exchange_rate: fixture.displayCny ?? 7.3, price: fixture.price, turnstile_check: false, password_login_enabled: true, log_max_range_days: 365 } },
    self: { success: true, message: '', data: { id: 1842, username: 'kr-ops', group: 'default', quota: Math.round(fixture.quotaUsd * QUOTA_PER_UNIT), used_quota: 0, request_count: items.length } },
    groups: { success: true, message: '', data: fixture.groups },
    pricing: {
      success: true,
      data: fixture.pricing.map(model => ({
        model_name: model.model, quota_type: model.perCall !== undefined ? 1 : 0,
        model_ratio: model.ratio ?? 0, model_price: model.perCall ?? 0, completion_ratio: model.completion ?? 1,
        ...(model.cache !== undefined ? { cache_ratio: model.cache } : {}), ...(model.createCache !== undefined ? { create_cache_ratio: model.createCache } : {}),
        enable_groups: model.groups, supported_endpoint_types: ['openai'], owner_by: '', vendor_id: 0,
        ...(model.tiered ? { billing_mode: 'tiered_expr', billing_expr: 'prompt <= 200k ? 1 : 2' } : {}),
      })),
      group_ratio: Object.fromEntries(Object.entries(fixture.groups).map(([name, group]) => [name, group.ratio])),
      usable_group: Object.fromEntries(Object.entries(fixture.groups).map(([name, group]) => [name, group.desc])),
      vendors: [], supported_endpoint: {}, auto_groups: Object.entries(fixture.groups).filter(([, group]) => group.ratio === 'auto').map(([name]) => name),
    },
    logs: { success: true, message: '', data: { page: 1, page_size: 100, total: items.length, items } },
  };
}

// ---------------------------------------------------------------- Sub2API

export type Sub2ApiFixture = {
  seed: string;
  balance: number;
  /**
   * `platform`: the group's type (anthropic, openai, gemini, …, composite); `claudeCodeOnly`: it takes only Claude Code clients;
   * `models`: what `GET /v1/models` with a key in it names (left out: its model plaza entry's models, else none).
   */
  groups: Array<{ id: number; name: string; description: string; platform: string; rate: number; personal?: number; peak?: { start: string; end: string; multiplier: number }; claudeCodeOnly?: boolean; models?: string[] }>;
  /**
   * Null when the model plaza is switched off (the panel answers 404). A
   * model's `platform` is its own type in a mixed group (left out: the
   * group's); `billing`, a model billed per image or video (no token prices).
   */
  plaza: null | Array<{ groupId: number; models: Array<{ name: string; base: Base; tiered?: boolean; platform?: string; billing?: 'image' | 'video' }> }>;
  /**
   * `perCall`: rows of a model billed per image or video, as Sub2API writes
   * them: no tokens, every cost part 0, `usd` (before the multiplier) as the
   * total, and `billing_mode` set to `mode` (left out with no `mode`, as an
   * older panel's rows).
   */
  logs: Array<{ groupId: number; model: string; count: number; shape: TokenShape; cache?: boolean; base: Base; perCall?: { usd: number; mode?: 'image' | 'video' } }>;
  /** The channel list (`channels/available`), when the provider turned it on: each channel's sections, their groups by id and their models. Left out: not read. */
  channels?: Array<{ name: string; platform: string; groupIds: number[]; models: Array<{ name: string; platform?: string; billing?: 'token' | 'image' | 'video' | 'per_request' }> }>;
};

export function sub2apiPayloads(fixture: Sub2ApiFixture, now: number, stateAt: (at: number) => Sub2ApiFixture = () => fixture): Payloads {
  const random = seeded(fixture.seed);
  const effective = (state: Sub2ApiFixture, id: number) => { const group = state.groups.find(item => item.id === id)!; return group.personal ?? group.rate; };
  const items: unknown[] = [];
  let id = 41_000;
  for (const [index, current] of fixture.logs.entries()) {
    for (const at of times(random, current.count * LOG_DENSITY, now, LOG_DAYS)) {
      const state = stateAt(at), spec = state.logs[index] ?? current;
      const multiplier = effective(state, spec.groupId);
      const drawn = tokens(random, spec.shape, spec.cache ?? false);
      const size = spec.perCall ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : drawn;
      const cost = (count: number, price = 0) => Number((count * price / 1_000_000).toFixed(10));
      const input = cost(size.input, spec.base.input), output = cost(size.output, spec.base.output);
      const cacheRead = cost(size.cacheRead, spec.base.cacheRead), cacheWrite = cost(size.cacheWrite, spec.base.cacheWrite);
      const total = spec.perCall ? spec.perCall.usd : Number((input + output + cacheRead + cacheWrite).toFixed(10));
      const billingMode = spec.perCall ? spec.perCall.mode : 'token';
      items.push({
        id: id++, user_id: 311, api_key_id: 12, model: spec.model, response_model: spec.model, group_id: spec.groupId,
        input_tokens: size.input, output_tokens: size.output, cache_creation_tokens: size.cacheWrite, cache_read_tokens: size.cacheRead,
        input_cost: input, output_cost: output, cache_creation_cost: cacheWrite, cache_read_cost: cacheRead,
        total_cost: total, actual_cost: Number((total * multiplier).toFixed(10)), rate_multiplier: multiplier,
        ...(billingMode ? { billing_mode: billingMode } : {}), billing_type: 0, stream: true, duration_ms: Math.round(900 + random() * 30_000), first_token_ms: Math.round(250 + random() * 1500),
        created_at: new Date(at).toISOString(),
      });
    }
  }
  items.sort((left, right) => String((right as { created_at: string }).created_at).localeCompare(String((left as { created_at: string }).created_at)));
  const perToken = (value?: number) => value === undefined ? null : value / 1_000_000;
  return {
    profile: { code: 0, message: 'success', data: { id: 311, email: 'ops@kineticrouter.example', username: 'kr-ops', role: 'user', status: 'active', balance: fixture.balance, concurrency: 20 } },
    groups: {
      code: 0, message: 'success',
      data: fixture.groups.map(group => ({
        id: group.id, name: group.name, description: group.description, platform: group.platform, rate_multiplier: group.rate, is_exclusive: false, status: 'active', subscription_type: 'standard',
        peak_rate_enabled: Boolean(group.peak), ...(group.peak ? { peak_start: group.peak.start, peak_end: group.peak.end, peak_rate_multiplier: group.peak.multiplier } : {}),
        claude_code_only: group.claudeCodeOnly ?? false,
      })),
    },
    rates: { code: 0, message: 'success', data: Object.fromEntries(fixture.groups.filter(group => group.personal !== undefined).map(group => [String(group.id), group.personal])) },
    plaza: fixture.plaza === null ? { code: 404, message: 'model plaza is disabled' } : {
      code: 0, message: 'success',
      data: {
        description: '',
        groups: fixture.plaza.map(entry => {
          const group = fixture.groups.find(item => item.id === entry.groupId)!;
          return {
            id: group.id, name: group.name, platform: group.platform, subscription_type: 'standard', rate_multiplier: group.rate, user_rate_multiplier: group.personal ?? null,
            peak_rate_enabled: Boolean(group.peak), is_exclusive: false, long_context_pricing_enabled: false,
            models: entry.models.map(model => ({
              name: model.name, platform: model.platform ?? group.platform,
              pricing: model.billing ? { billing_mode: model.billing, input_price: null, output_price: null, cache_write_price: null, cache_read_price: null, per_request_price: null, intervals: [] } : {
                billing_mode: 'token', input_price: perToken(model.base.input), output_price: perToken(model.base.output),
                cache_write_price: perToken(model.base.cacheWrite), cache_write_1h_price: null, cache_read_price: perToken(model.base.cacheRead), per_request_price: null,
                intervals: model.tiered ? [{ min_tokens: 200_000, input_price: perToken(model.base.input * 2), output_price: perToken(model.base.output * 1.5) }] : [],
              },
              official_pricing: null, time_pricing: null,
            })),
          };
        }),
      },
    },
    usage: { code: 0, message: 'success', data: { items, total: items.length, page: 1, page_size: 500, pages: 1 } },
    ...(fixture.channels ? {
      channels: {
        code: 0, message: 'success',
        data: fixture.channels.map(channel => ({
          name: channel.name, description: '',
          platforms: [{
            platform: channel.platform,
            groups: channel.groupIds.map(id => fixture.groups.find(group => group.id === id)!).map(group => ({ id: group.id, name: group.name, platform: group.platform, subscription_type: 'standard', rate_multiplier: group.rate, is_exclusive: false })),
            supported_models: channel.models.map(model => ({ name: model.name, platform: model.platform ?? channel.platform, pricing: { billing_mode: model.billing ?? 'token', input_price: null, output_price: null, intervals: [] } })),
          }],
        })),
      },
    } : {}),
  };
}

// ---------------------------------------------------------------- One API

export type OneApiFixture = {
  seed: string;
  group: string;
  quotaUsd: number;
  models: string[];
  logs: Array<{ model: string; count: number; shape: TokenShape; ratio: number; group: number; completion: number; format: 'current' | 'legacy' | 'none' }>;
};

export function oneApiPayloads(fixture: OneApiFixture, now: number, stateAt: (at: number) => OneApiFixture = () => fixture): Payloads {
  const random = seeded(fixture.seed);
  const items: Array<Record<string, unknown>> = [];
  const two = (value: number) => value.toFixed(2);
  for (const [index, current] of fixture.logs.entries()) {
    for (const at of times(random, current.count * LOG_DENSITY, now, LOG_DAYS)) {
      const spec = stateAt(at).logs[index] ?? current;
      const size = tokens(random, spec.shape, false);
      const quota = Math.ceil((size.input + size.output * spec.completion) * spec.ratio * spec.group);
      const content = spec.format === 'current' ? `倍率：${two(spec.ratio)} × ${two(spec.group)} × ${two(spec.completion)}`
        : spec.format === 'legacy' ? `模型倍率 ${two(spec.ratio)}，分组倍率 ${two(spec.group)}，补全倍率 ${two(spec.completion)}`
        : '';
      items.push({
        user_id: 77, created_at: Math.floor(at / 1000), type: 2, content, username: 'kr-ops', token_name: 'kr-pool', model_name: spec.model,
        quota, prompt_tokens: size.input, completion_tokens: size.output, channel: 0, request_id: `${Math.floor(at / 1000)}${items.length}`,
        elapsed_time: Math.round(800 + random() * 20_000), is_stream: true, system_prompt_reset: false,
      });
    }
  }
  items.sort((left, right) => Number(right.created_at) - Number(left.created_at));
  return {
    self: { success: true, message: '', data: { id: 77, username: 'kr-ops', display_name: 'kineticRouter ops', role: 1, status: 1, group: fixture.group, quota: Math.round(fixture.quotaUsd * QUOTA_PER_UNIT), used_quota: 0 } },
    models: { success: true, message: '', data: fixture.models },
    logs: { success: true, message: '', data: items },
  };
}
