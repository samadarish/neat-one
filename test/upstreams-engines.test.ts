import { describe, expect, it } from 'vitest';
import type { Funding, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { blended, guessVendor, matchCatalogModel, modelKey, marginPct, realCost, revenuePerCredit, usdPerRawUnit, usdPerUnit, checkAgainstLogs, deriveFromLogs, newApiGroups, newApiLogs, newApiPricing, oneApiAdapter, parseOneApiContent, sub2apiAdapter, sub2apiGroups, sub2apiPlaza, sub2apiUsage } from '@kineticrouter/upstream-client';
import { accountServes, canSchedule, modelCoverage, normalizeOwn, ownAccountOf, ownEndpoints, ownGroupOf, ownStatusOf, routingFromSub2Api, routingRuleFor, routingRuleOf, servesModel, supportsModelRouting, type OwnGroupRaw } from '@kineticrouter/upstream-client';
import { demoSeeds, payloadsFor } from '../apps/bff/src/upstreams/fixtures/demo';

let next = 0;
function log(partial: Partial<UsageLog>): UsageLog {
  next += 1;
  return {
    id: `t:${next}`, upstreamId: 't', at: new Date(Date.UTC(2026, 10, 1, 0, next)).toISOString(), group: 'default', model: 'm',
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0, ...partial,
  };
}
/** Charges a request at exact per-1M prices. */
function charged(input: number, output: number, prices: { input: number; output: number; cacheRead?: number }, cacheRead = 0): UsageLog {
  return log({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, chargedQuotaUsd: (input * prices.input + output * prices.output + cacheRead * (prices.cacheRead ?? 0)) / 1e6 });
}

describe('New API', () => {
  const groups = newApiGroups({ success: true, data: { default: { ratio: 1, desc: 'Default' }, vip: { ratio: 0.8, desc: 'VIP' }, auto: { ratio: 'auto', desc: 'Auto' } } });

  it('reads group ratios, leaving the auto group without a multiplier', () => {
    expect(groups.map(group => [group.name, group.multiplier])).toEqual([['auto', null], ['default', 1], ['vip', 0.8]]);
  });

  it('converts ratios to USD per 1M tokens: ratio 1 is $2, times completion, cache and group ratios', () => {
    const { listed, unpriced } = newApiPricing({
      success: true,
      data: [
        { model_name: 'claude-sonnet-5-5', quota_type: 0, model_ratio: 1.5, completion_ratio: 5, cache_ratio: 0.1, create_cache_ratio: 1.25, enable_groups: ['all'] },
        { model_name: 'image-model', quota_type: 1, model_price: 0.04, enable_groups: ['default'] },
        { model_name: 'tiered', quota_type: 0, model_ratio: 1, completion_ratio: 4, billing_mode: 'tiered_expr', enable_groups: ['vip'] },
      ],
      group_ratio: { default: 1, vip: 0.8, auto: 'auto' },
    }, groups);
    expect(listed.find(price => price.group === 'vip' && price.model === 'claude-sonnet-5-5')?.listed).toEqual({ input: 2.4, output: 12, cacheRead: 0.24, cacheWrite: 3 });
    expect(listed.find(price => price.model === 'image-model')).toMatchObject({ group: 'default', billing: 'per_request', listed: { perRequest: 0.04 } });
    expect(listed.some(price => price.group === 'auto')).toBe(false);
    expect(unpriced).toEqual([{ group: 'vip', model: 'tiered' }]);
  });

  it('reads logs: quota / 500,000, cached tokens taken out of prompt tokens, factors from `other`', () => {
    const [entry] = newApiLogs({ success: true, data: { items: [{ id: 5, type: 2, created_at: 1_764_000_000, model_name: 'm', group: 'vip', prompt_tokens: 1_200, completion_tokens: 300, quota: 2_500, other: JSON.stringify({ model_ratio: 1, group_ratio: 0.8, completion_ratio: 5, cache_tokens: 200, cache_ratio: 0.1, model_price: -1 }) }] } }, 'u');
    expect(entry).toMatchObject({ inputTokens: 1_000, cacheReadTokens: 200, outputTokens: 300, chargedQuotaUsd: 0.005, ratios: { model: 1, group: 0.8, completion: 5, cache: 0.1 } });
  });
});

describe('Sub2API', () => {
  const groups = sub2apiGroups(
    { code: 0, data: [{ id: 1, name: 'default', rate_multiplier: 1 }, { id: 4, name: 'pro', rate_multiplier: 0.6 }] },
    { code: 0, data: { 4: 0.5 } },
  );

  it('applies a personal rate over the group multiplier', () => {
    expect(groups.map(group => group.multiplier)).toEqual([1, 0.5]);
  });

  it('turns model-plaza USD-per-token prices into per-1M prices with the multiplier', () => {
    const { listed } = sub2apiPlaza({ code: 0, data: { groups: [{ name: 'pro', models: [{ name: 'opus', pricing: { billing_mode: 'token', input_price: 4e-6, output_price: 2e-5, cache_read_price: 2e-7, cache_write_price: null, intervals: [] } }] }] } }, groups);
    expect(listed).toEqual([{ group: 'pro', model: 'opus', billing: 'token', listed: { input: 2, output: 10, cacheRead: 0.1 } }]);
  });

  it('leaves every price to the logs when the model plaza is off', () => {
    expect(sub2apiPlaza({ code: 404, message: 'model plaza is disabled' }, groups).listed).toEqual([]);
  });

  it('keeps each group’s own type and its Claude Code only switch, and leaves out what the panel does not say', () => {
    const typed = sub2apiGroups({ code: 0, data: [
      { id: 1, name: 'claude', platform: 'anthropic', rate_multiplier: 1, claude_code_only: false },
      { id: 2, name: 'Gemini【反重力】', platform: 'antigravity', rate_multiplier: 1 },
      { id: 3, name: 'Grok-Heavy', platform: 'Grok', rate_multiplier: 1 },
      { id: 4, name: 'cc', platform: 'anthropic', rate_multiplier: 1, claude_code_only: true },
      { id: 5, name: 'old', rate_multiplier: 1 },
      { id: 6, name: 'blank', platform: '', rate_multiplier: 1 },
      { id: 7, name: 'odd', platform: 'not a type!', rate_multiplier: 1 },
    ] });
    expect(typed.map(group => [group.name, group.apiType, group.claudeCodeOnly])).toEqual([
      ['claude', 'anthropic', undefined], ['Gemini【反重力】', 'antigravity', undefined], ['Grok-Heavy', 'grok', undefined], ['cc', 'anthropic', true],
      ['old', undefined, undefined], ['blank', undefined, undefined], ['odd', undefined, undefined],
    ]);
    // Left out, not undefined: snapshots of panels that do not send them stay as they were.
    expect(typed.find(group => group.name === 'old')).not.toHaveProperty('apiType');
    expect(typed.find(group => group.name === 'claude')).not.toHaveProperty('claudeCodeOnly');
    // normalize keeps them next to the own name, without the id.
    const normalized = sub2apiAdapter.normalize({ groups: { code: 0, data: [{ id: 2, name: 'Gemini', platform: 'gemini', rate_multiplier: 1 }] }, groupNames: { code: 0, data: [{ id: 2, name: 'Gemini 官方' }] } }, 'p');
    expect(normalized.groups).toEqual([{ name: 'Gemini', description: '', multiplier: 1, source: 'api', apiType: 'gemini', ownName: 'Gemini 官方' }]);
  });

  it('reads the models each group serves from the channel list, when the provider shows it, for what the model plaza leaves out (9 Dec 2026)', () => {
    const groups = [
      { id: 7, name: 'grok heavy', platform: 'grok', rate_multiplier: 1 },
      { id: 8, name: 'mixed', platform: 'composite', rate_multiplier: 1 },
      { id: 9, name: 'listed', platform: 'anthropic', rate_multiplier: 1 },
    ];
    const plaza = { code: 0, data: { groups: [{ name: 'listed', models: [{ name: 'claude-haiku-5', pricing: { billing_mode: 'token', input_price: 1e-6, output_price: 5e-6, intervals: [] } }] }] } };
    const channels = { code: 0, data: [
      { name: 'Grok', platforms: [{ platform: 'grok', groups: [{ id: 7, name: 'grok heavy' }, { id: 99, name: 'not yours' }], supported_models: [{ name: 'grok-4.7', platform: 'grok', pricing: { billing_mode: 'token' } }, { name: 'grok-imagine-video', platform: 'grok', pricing: { billing_mode: 'video' } }] }] },
      { name: 'Mixed', platforms: [{ platform: 'kimi', groups: [{ id: 8, name: 'mixed' }], supported_models: [{ name: 'kimi-k3', pricing: { billing_mode: 'token' } }] }] },
      // A model the plaza lists already: the plaza's price stands.
      { name: 'Claude', platforms: [{ platform: 'anthropic', groups: [{ id: 9, name: 'listed' }], supported_models: [{ name: 'claude-haiku-5' }, { name: 'claude-opus-5' }] }] },
    ] };
    const normalized = sub2apiAdapter.normalize({ groups: { code: 0, data: groups }, plaza, channels }, 'p');
    expect(normalized.listed.map(item => item.model)).toEqual(['claude-haiku-5']);
    expect(normalized.unpricedModels).toEqual([
      { group: 'grok heavy', model: 'grok-4.7' },
      { group: 'grok heavy', model: 'grok-imagine-video', billingMode: 'video' },
      { group: 'mixed', model: 'kimi-k3', apiType: 'kimi' },
      { group: 'listed', model: 'claude-opus-5' },
    ]);
    // Off (an empty list), missing, or an older panel's 404: nothing more.
    for (const off of [{ code: 0, data: [] }, undefined, { code: 404, message: 'not found' }]) {
      expect(sub2apiAdapter.normalize({ groups: { code: 0, data: groups }, plaza, ...(off ? { channels: off } : {}) }, 'p').unpricedModels).toEqual([]);
    }
    expect(sub2apiAdapter.endpoints.find(endpoint => endpoint.key === 'channels')).toMatchObject({ path: '/api/v1/channels/available', optional: true });
  });

  it('keeps a model’s own type in a mixed group and how a model is billed when not per token', () => {
    const typed = sub2apiGroups({ code: 0, data: [{ id: 1, name: 'mixed', platform: 'composite', rate_multiplier: 1 }, { id: 2, name: 'video', platform: 'grok', rate_multiplier: 1 }] });
    const token = (input: number, output: number) => ({ billing_mode: 'token', input_price: input / 1e6, output_price: output / 1e6, intervals: [] });
    const { listed, unpricedModels } = sub2apiPlaza({ code: 0, data: { groups: [
      { name: 'mixed', platform: 'composite', models: [
        { name: 'kimi-k3', platform: 'kimi', pricing: token(1, 4) },
        { name: 'claude-haiku-5', platform: 'antigravity', pricing: { ...token(1, 5), intervals: [{ min_tokens: 200_000 }] } },
        { name: 'mystery-1', platform: 'composite', pricing: token(1, 1) },
      ] },
      { name: 'video', platform: 'grok', models: [
        { name: 'grok-4.5', platform: 'grok', pricing: token(3, 15) },
        { name: 'grok-imagine-video', platform: 'grok', pricing: { billing_mode: 'video', input_price: null, output_price: null } },
        { name: 'grok-imagine-image', platform: 'grok', pricing: { billing_mode: 'image' } },
      ] },
    ] } }, typed);
    expect(listed).toEqual([
      { group: 'mixed', model: 'kimi-k3', billing: 'token', listed: { input: 1, output: 4 }, apiType: 'kimi' },
      { group: 'mixed', model: 'mystery-1', billing: 'token', listed: { input: 1, output: 1 } },
      { group: 'video', model: 'grok-4.5', billing: 'token', listed: { input: 3, output: 15 } },
    ]);
    expect(unpricedModels).toEqual([
      { group: 'mixed', model: 'claude-haiku-5', apiType: 'antigravity' },
      { group: 'video', model: 'grok-imagine-video', billingMode: 'video' },
      { group: 'video', model: 'grok-imagine-image', billingMode: 'image' },
    ]);
  });

  it('keeps how each usage row was billed when not per token (review, 9 Dec 2026)', () => {
    const row = (id: number, billing: Record<string, unknown>) => ({ id, group_id: 2, model: 'grok-imagine-video', created_at: '2026-12-09T10:00:00Z', input_tokens: 0, output_tokens: 0, total_cost: 0.5, actual_cost: 0.5, rate_multiplier: 1, ...billing });
    const logs = sub2apiUsage({ code: 0, data: { items: [
      row(1, { billing_mode: 'video' }), row(2, { billing_mode: 'IMAGE' }), row(3, { billing_mode: 'per_request' }),
      row(4, { billing_mode: 'token' }), row(5, {}), row(6, { billing_mode: '<b>odd</b>' }),
    ] } }, 'u', [{ id: '2', name: 'video', description: '', multiplier: 1, source: 'api' }]);
    expect(logs.map(item => item.billingMode)).toEqual(['video', 'image', 'per_request', undefined, undefined, undefined]);
    expect(logs[3]).not.toHaveProperty('billingMode');
  });

  it('works out an exact price from the per-component costs in usage logs', () => {
    const logs = sub2apiUsage({ code: 0, data: { items: [
      { id: 1, group_id: 4, model: 'luna', created_at: '2026-11-20T10:00:00Z', input_tokens: 1000, output_tokens: 500, input_cost: 0.0001, output_cost: 0.00025, total_cost: 0.00035, actual_cost: 0.000175, rate_multiplier: 0.5 },
      { id: 2, group_id: 4, model: 'luna', created_at: '2026-11-20T09:00:00Z', input_tokens: 3000, output_tokens: 100, input_cost: 0.0003, output_cost: 0.00005, total_cost: 0.00035, actual_cost: 0.000175, rate_multiplier: 0.5 },
    ] } }, 'u', groups);
    expect(logs[0]!.group).toBe('pro');
    const derived = deriveFromLogs(logs);
    expect(derived.derivation.method).toBe('log_costs');
    expect(derived.listed).toEqual({ input: 0.05, output: 0.25 });
  });
});

describe('One API', () => {
  it('reads the factors from both log formats', () => {
    expect(parseOneApiContent('倍率：1.50 × 0.75 × 4.00')).toEqual({ model: 1.5, group: 0.75, completion: 4 });
    expect(parseOneApiContent('模型倍率 1.50，分组倍率 0.75，补全倍率 4.00')).toEqual({ model: 1.5, group: 0.75, completion: 4 });
    expect(parseOneApiContent('')).toBeUndefined();
  });

  it('reads its only group, and its multiplier, from the logs', () => {
    const seed = demoSeeds.find(item => item.id === 'orbit-gate')!;
    const sync = oneApiAdapter.normalize(payloadsFor(seed.kind, Date.UTC(2026, 10, 29)), seed.id);
    expect(sync.groups).toEqual([expect.objectContaining({ name: 'vip', multiplier: 0.75, source: 'usage_logs' })]);
  });
});

describe('deriving prices from logs', () => {
  it('is exact when logs carry the panel’s factors', () => {
    const logs = [1, 2, 3].map(index => log({ inputTokens: 1000 * index, outputTokens: 200, chargedQuotaUsd: (1000 * index * 3.2 + 200 * 16) / 1e6, ratios: { model: 2, group: 0.8, completion: 5 } }));
    const derived = deriveFromLogs(logs);
    expect(derived.derivation.method).toBe('log_ratios');
    expect(derived.listed).toEqual({ input: 3.2, output: 16 });
  });

  it('fits prices to charges within 0.1%, even with quota rounding', () => {
    const prices = { input: 1.6, output: 9.6, cacheRead: 0.16 };
    const sizes: Array<[number, number, number]> = [[512, 980, 0], [3_400, 120, 8_000], [150, 2_200, 0], [9_000, 640, 32_000], [1_200, 1_200, 0], [4_100, 2_800, 1_000], [60, 15, 0]];
    const logs = sizes.map(([input, output, cache]) => {
      const exact = (input * prices.input + output * prices.output + cache * prices.cacheRead) / 1e6;
      return log({ inputTokens: input, outputTokens: output, cacheReadTokens: cache, chargedQuotaUsd: Math.round(exact * 500_000) / 500_000 });
    });
    const derived = deriveFromLogs(logs);
    expect(derived.derivation.method).toBe('least_squares');
    for (const key of ['input', 'output', 'cacheRead'] as const) expect(Math.abs(derived.listed![key]! - prices[key]) / prices[key]).toBeLessThan(0.001);
  });

  it('says how many more logs it needs', () => {
    const derived = deriveFromLogs([charged(100, 50, { input: 1, output: 4 })]);
    expect(derived.listed).toBeNull();
    expect(derived.derivation).toMatchObject({ method: 'insufficient', samples: 1, needed: 4 });
    expect(derived.derivation.note).toMatch(/3 more/);
  });

  it('will not guess when requests are too alike to separate input from output', () => {
    const logs = [1, 2, 3, 4, 5].map(scale => charged(1000 * scale, 250 * scale, { input: 2, output: 8 }));
    expect(deriveFromLogs(logs).derivation.method).toBe('insufficient');
  });

  it('recognises a per-call price', () => {
    const logs = [[20, 1290], [180, 1310], [90, 1400]].map(([input, output]) => log({ inputTokens: input, outputTokens: output, chargedQuotaUsd: 0.039 }));
    expect(deriveFromLogs(logs)).toMatchObject({ billing: 'per_request', listed: { perRequest: 0.039 } });
  });

  it('falls back to rounded One API factors with too few logs, and says it is approximate', () => {
    const logs = [log({ inputTokens: 100, outputTokens: 20, chargedQuotaUsd: 0.0003, ratios: { model: 1, group: 0.75, completion: 4 }, ratiosRounded: true })];
    const derived = deriveFromLogs(logs);
    expect(derived.listed).toEqual({ input: 1.5, output: 6 });
    expect(derived.derivation.note).toMatch(/Approximate/);
  });

  it('flags logs that charge more than the listed price', () => {
    const logs = [charged(1000, 100, { input: 2.12, output: 10.6 }), charged(500, 900, { input: 2.12, output: 10.6 }), charged(3000, 50, { input: 2.12, output: 10.6 })];
    expect(checkAgainstLogs({ input: 2, output: 10 }, logs)).toEqual({ samples: 3, diffPct: 6 });
  });
});

describe('top-ups: any mix of $ and ¥', () => {
  const funding = (purchases: Funding['purchases'], unit: Funding['unit'] = 'USD', extra: Partial<Funding> = {}): Funding => ({ unit, unitsPerRawUnit: 1, basis: 'average', purchases, ...extra });

  it('pays $5 for $33 of balance', () => {
    expect(usdPerUnit(funding([{ paid: { amount: 5, currency: 'USD' }, received: 33 }]), 7.1)).toBeCloseTo(0.151515, 5);
  });

  it('pools several purchases, or uses only the latest', () => {
    const purchases = [
      { paid: { amount: 5, currency: 'USD' as const }, received: 33, at: '2026-10-02' },
      { paid: { amount: 20, currency: 'USD' as const }, received: 140, at: '2026-11-12' },
      { paid: { amount: 5, currency: 'USD' as const }, received: 33, at: '2026-10-20' },
    ];
    expect(usdPerUnit(funding(purchases), 7.1)).toBeCloseTo(30 / 206, 5);
    expect(usdPerUnit(funding(purchases, 'USD', { basis: 'latest' }), 7.1)).toBeCloseTo(20 / 140, 5);
  });

  it('pays ¥ for $ balance, and $ for ¥ balance', () => {
    expect(usdPerUnit(funding([{ paid: { amount: 100, currency: 'CNY' }, received: 100 }]), 7.1)).toBeCloseTo(1 / 7.1, 5);
    expect(usdPerUnit(funding([{ paid: { amount: 15, currency: 'USD' }, received: 100 }], 'CNY'), 7.1)).toBe(0.15);
  });

  it('converts a New API panel shown in ¥ back to its internal dollar', () => {
    const yuanPanel = funding([{ paid: { amount: 300, currency: 'CNY' }, received: 3000 }], 'CNY', { unitsPerRawUnit: 7.3 });
    expect(usdPerUnit(yuanPanel, 7.1)).toBeCloseTo(300 / 7.1 / 3000, 6);
    expect(usdPerRawUnit(yuanPanel, 7.1)).toBeCloseTo(300 / 7.1 / 3000 * 7.3, 5);
    expect(realCost({ input: 2, output: 10 }, 0.35)).toEqual({ input: 0.7, output: 3.5 });
  });

  it('earns $0.075 per balance dollar at $15 for 200 credits', () => {
    expect(revenuePerCredit({ paid: { amount: 15, currency: 'USD' }, credits: 200 }, 7.1)).toBe(0.075);
    expect(revenuePerCredit({ paid: { amount: 100, currency: 'CNY' }, credits: 200 }, 7.1)).toBeCloseTo(100 / 7.1 / 200, 6);
  });
});

describe('matching and margins', () => {
  it('computes margin as a share of revenue', () => {
    expect(marginPct(4, 0.845)).toBe(78.9);
    expect(marginPct(0.6, 1.4)).toBe(-133.3);
    expect(marginPct(null, 1)).toBeNull();
    expect(blended({ input: 2, output: 10 }, { input: 3, output: 1 })).toBe(4);
  });

  it('matches provider model names to the catalog', () => {
    expect(modelKey('anthropic/Claude-Sonnet-5.5-20261001')).toBe('claude-sonnet-5-5');
    expect(matchCatalogModel('claude-sonnet-5.5')).toBe('anthropic/claude-sonnet-5-5');
    expect(matchCatalogModel('gpt-6.1-sol')).toBe('openai/gpt-6.1-sol');
    expect(matchCatalogModel('qwen-4-max')).toBeNull();
    expect(matchCatalogModel('qwen-4-max', { 'qwen-4-max': 'deepseek/deepseek-flash' })).toBe('deepseek/deepseek-flash');
    expect(guessVendor('claude-haiku-5')).toBe('anthropic');
    expect(guessVendor('qwen-4-max')).toBe('unknown');
  });
});

// ---------------------------------------------------------------- Stage 3: routing and accounts as Sub2API 0.2.26 applies them

const groupOf = (platform: string, modelRouting: Record<string, string[]>, enabled = true): OwnGroupRaw => ({
  id: '11', name: 'g', description: '', platform, multiplier: 1, status: 'active', exclusive: false, subscription: false, modelRouting, modelRoutingEnabled: enabled,
});

describe('Model Routing as Sub2API 0.2.26 applies it', () => {
  it('applies in Claude groups only: an OpenAI group keeps its rules but ignores them (C1)', () => {
    expect(supportsModelRouting('anthropic')).toBe(true);
    expect(supportsModelRouting('openai')).toBe(false);
    expect(supportsModelRouting('gemini')).toBe(false);
    expect(routingRuleFor(groupOf('openai', { m1: ['1'] }), 'm1')).toBeNull();
    expect(routingRuleFor(groupOf('anthropic', { m1: ['1'] }), 'm1')).toBe('m1');
    expect(routingRuleFor(groupOf('anthropic', { m1: ['1'] }, false), 'm1')).toBeNull();
  });

  it('takes an exact key with a list first, passes over an exact key with an empty list, and calls two covering prefixes random (C6)', () => {
    expect(routingRuleOf(groupOf('anthropic', { m1: ['1'], 'm*': ['2'] }), 'm1')).toEqual({ key: 'm1', via: 'exact', prefixes: ['m*'], emptyExact: false });
    expect(routingRuleOf(groupOf('anthropic', { m1: [], 'm*': ['2'] }), 'm1')).toEqual({ key: 'm*', via: 'prefix', prefixes: ['m*'], emptyExact: true });
    expect(routingRuleOf(groupOf('anthropic', { 'm*': ['2'], 'm1*': ['3'] }), 'm1x')).toEqual({ key: 'm1*', via: 'ambiguous', prefixes: ['m1*', 'm*'], emptyExact: false });
    // A prefix with an empty list covers nothing.
    expect(routingRuleOf(groupOf('anthropic', { 'm*': [] }), 'm1')).toEqual({ key: null, via: null, prefixes: [], emptyExact: false });
  });

  it('marks a model two prefixes cover as ambiguous', () => {
    const account = (id: string) => ({ id, groupIds: ['11'], status: 'active', models: [] as string[] });
    const routes = routingFromSub2Api([groupOf('anthropic', { 'm*': ['1'], 'm1*': ['2'] })], [account('1'), account('2'), account('3')], [{ groupId: '11', model: 'm1x' }]);
    expect(routes['11']!['m1x']).toMatchObject({ mode: 'rule', ambiguous: ['m1*', 'm*'] });
    const single = routingFromSub2Api([groupOf('anthropic', { m1: ['1'] })], [account('1'), account('2')], [{ groupId: '11', model: 'm1' }]);
    expect(single['11']!['m1']).toEqual({ mode: 'rule', rule: 'm1', on: ['1'], backup: ['2'], composite: null });
  });
});

describe('which accounts can serve', () => {
  const now = Date.UTC(2026, 11, 4, 12);
  it('counts an expired account as paused, unless its auto-pause is off', () => {
    const past = new Date(now - 1000).toISOString(), future = new Date(now + 60_000).toISOString();
    expect(canSchedule({ status: 'active', expiresAt: past }, now)).toBe(false);
    expect(canSchedule({ status: 'active', expiresAt: past, autoPauseOnExpired: false }, now)).toBe(true);
    expect(canSchedule({ status: 'active', expiresAt: future }, now)).toBe(true);
    expect(canSchedule({ status: 'active', expiresAt: new Date(1000).toISOString() }, now)).toBe(false);
    expect(canSchedule({ status: 'active', schedulable: false }, now)).toBe(false);
    expect(canSchedule({ status: 'disabled' }, now)).toBe(false);
  });

  it('tells how a model list covers a model, patterns included', () => {
    expect(modelCoverage([], 'm1')).toEqual({ by: 'all', pattern: null });
    expect(modelCoverage(['m1', 'm*'], 'm1')).toEqual({ by: 'exact', pattern: null });
    expect(modelCoverage(['m*'], 'm1')).toEqual({ by: 'pattern', pattern: 'm*' });
    expect(modelCoverage(['x'], 'm1')).toEqual({ by: 'none', pattern: null });
    expect(servesModel(['m*'], 'm1')).toBe(true);
    // A passthrough account serves every model, whatever its list says.
    expect(accountServes({ models: ['x'], ignoresModelList: true }, 'm1')).toBe(true);
    expect(accountServes({ models: ['x'] }, 'm1')).toBe(false);
  });
});

describe('reading your Sub2API for Stage 3', () => {
  it('reads concurrency, load factor, expiry, passthrough, the billing check and group sync, only when the reply has them', () => {
    const account = ownAccountOf({
      id: 7, name: 'a', platform: 'openai', type: 'apikey', credentials: { base_url: 'https://p.example', model_mapping: { o1: 'o1' } }, group_ids: [3],
      concurrency: 10, load_factor: 700, expires_at: 1, auto_pause_on_expired: true,
      extra: { openai_passthrough: true, upstream_billing_probe_enabled: true, upstream_billing_group_sync_enabled: false },
    });
    expect(account).toMatchObject({ id: '7', groupIds: ['3'], concurrency: 10, loadFactor: 700, expiresAt: '1970-01-01T00:00:01.000Z', autoPauseOnExpired: true, ignoresModelList: true, billingProbe: true });
    expect(account).not.toHaveProperty('groupSync');
    // The model filter makes a passthrough account honour its list; only OpenAI accounts pass through.
    expect(ownAccountOf({ id: 8, platform: 'openai', extra: { openai_passthrough: true, openai_passthrough_model_filter: true } })).not.toHaveProperty('ignoresModelList');
    expect(ownAccountOf({ id: 9, platform: 'anthropic', extra: { openai_passthrough: true } })).not.toHaveProperty('ignoresModelList');
    expect(ownAccountOf({ id: 10, platform: 'openai', extra: { openai_passthrough: false, openai_oauth_passthrough: true } })).not.toHaveProperty('ignoresModelList');
    // An account that never expires, from an older reply: none of the new fields.
    const plain = ownAccountOf({ id: 11, name: 'b', platform: 'anthropic', expires_at: null });
    for (const field of ['concurrency', 'loadFactor', 'expiresAt', 'autoPauseOnExpired', 'ignoresModelList', 'billingProbe', 'groupSync']) expect(plain).not.toHaveProperty(field);
  });

  it('reads a group’s updated_at, and takes the short simple-mode reply for simple mode', () => {
    expect(ownGroupOf({ id: 1, name: 'g', platform: 'anthropic', rate_multiplier: 1, model_routing: { m1: [5, 6] }, model_routing_enabled: true, updated_at: '2026-12-04T10:00:00Z' }))
      .toMatchObject({ id: '1', modelRouting: { m1: ['5', '6'] }, modelRoutingEnabled: true, updatedAt: '2026-12-04T10:00:00.000Z' });
    expect(ownGroupOf({ id: 1, name: 'g', platform: 'anthropic', rate_multiplier: 1, model_routing: null })).not.toHaveProperty('routingMissing');
    expect(ownGroupOf({ id: 1, name: 'g', platform: 'anthropic', status: 'active', sort_order: 0 })).toMatchObject({ routingMissing: true, modelRouting: {} });
    // The full read keeps the demo's groups as they were.
    const own = normalizeOwn({ groups: [{ id: 1, name: 'g', platform: 'anthropic', rate_multiplier: 1, model_routing: {} }], accounts: { items: [] } });
    expect(own.groups[0]).not.toHaveProperty('routingMissing');
    expect(own.groups[0]).not.toHaveProperty('updatedAt');
  });

  it('keeps only the version, the run mode and session binding of the three status reads', () => {
    expect(ownStatusOf({
      publicSettings: { code: 0, data: { version: 'v0.2.26', site_name: 'x' } },
      me: { code: 0, data: { id: 1, email: 'a@example.test', run_mode: 'standard' } },
      adminSettings: { code: 0, data: { session_binding_enabled: true, smtp_password: 'never-kept' } },
    })).toEqual({ version: 'v0.2.26', runMode: 'standard', sessionBinding: true });
    expect(ownStatusOf({ me: { run_mode: 'simple' } })).toEqual({ version: null, runMode: 'simple', sessionBinding: null });
    expect(ownStatusOf({ me: { code: 401, message: 'no' } })).toEqual({ version: null, runMode: null, sessionBinding: null });
  });

  it('names the reads Stage 3 adds', () => {
    expect(ownEndpoints.map(endpoint => endpoint.key)).toEqual(expect.arrayContaining(['account', 'group', 'accountSearch', 'publicSettings', 'me', 'adminSettings']));
  });
});
