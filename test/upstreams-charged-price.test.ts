import { describe, expect, it } from 'vitest';
import type { DashboardSettings, PriceComponents, Upstream, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { assemble, compareReport, marginReport, matchAccounts, newApiAdapter, type ListedPrice, type OwnSnapshot } from '@kineticrouter/upstream-client';
import { demoSeeds, payloadsFor } from '../apps/bff/src/upstreams/fixtures/demo';

// When a panel's own logs charge 2% or more away from its listed price, costs use what the logs charge.

const MODEL = 'claude-sonnet-5-5';
let next = 0;
function log(partial: Partial<UsageLog>): UsageLog {
  next += 1;
  return {
    id: `c:${next}`, upstreamId: 'p', at: new Date(Date.UTC(2026, 10, 20, 0, next)).toISOString(), group: 'x', model: MODEL,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0, ...partial,
  };
}
/** A request charged at exact per-1M prices, with nothing in its log saying how. */
function plain(input: number, output: number, prices: { input: number; output: number }, extra: Partial<UsageLog> = {}): UsageLog {
  return log({ inputTokens: input, outputTokens: output, chargedQuotaUsd: (input * prices.input + output * prices.output) / 1e6, ...extra });
}
/** A Sub2API log: each component's cost before the multiplier, and the multiplier charged. */
function sub2api(input: number, output: number, base: { input: number; output: number; cacheRead?: number }, multiplier: number, cacheRead = 0, extra: Partial<UsageLog> = {}): UsageLog {
  const costs = { input: input * base.input / 1e6, output: output * base.output / 1e6, ...(cacheRead ? { cacheRead: cacheRead * base.cacheRead! / 1e6 } : {}) };
  return log({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, componentCosts: costs, multiplier, chargedQuotaUsd: (costs.input + costs.output + (costs.cacheRead ?? 0)) * multiplier, ...extra });
}
/** The same log, `hours` earlier: outside the 4-hour window of the logs made after it. */
const hoursBefore = (item: UsageLog, hours: number): UsageLog => ({ ...item, at: new Date(Date.parse(item.at) - hours * 3_600_000).toISOString() });
/** A New API log with the pricing factors the panel writes into it (ratio 1 = $2 per 1M input). */
function newApi(input: number, output: number, ratios: { model: number; group: number; completion: number }): UsageLog {
  return log({ inputTokens: input, outputTokens: output, ratios, chargedQuotaUsd: (input + output * ratios.completion) * ratios.model * ratios.group * 2 / 1e6 });
}

function priceOf(listed: PriceComponents, logs: UsageLog[], options: { usdPerRawUnit?: number; billing?: ListedPrice['billing'] } = {}) {
  const result = assemble({
    upstreamId: 'p', usdPerRawUnit: options.usdPerRawUnit ?? 1, mappings: {}, observedAt: '2026-11-21T00:00:00Z',
    sync: { groups: [{ name: 'x', description: '', multiplier: 1, source: 'api' }], listed: [{ group: 'x', model: MODEL, billing: options.billing ?? 'token', listed }], logs, unpricedModels: [], balanceRaw: null },
  });
  return { price: result.prices[0]!, logs: result.logs };
}

const close = (actual: PriceComponents | null | undefined, expected: PriceComponents) => {
  expect(Object.keys(actual ?? {}).sort()).toEqual(Object.keys(expected).sort());
  for (const [key, value] of Object.entries(expected) as Array<[keyof PriceComponents, number]>) expect(actual![key]).toBeCloseTo(value, 6);
};

describe('a listed price its logs agree with', () => {
  it('keeps the listed price, under 2% either way', () => {
    const listed = { input: 3, output: 15 };
    const shapes: Array<[number, number]> = [[1000, 100], [500, 900], [3000, 50]];
    for (const factor of [1.01, 1.019, 0.985]) {
      const { price } = priceOf(listed, shapes.map(([input, output]) => plain(input, output, { input: 3 * factor, output: 15 * factor })), { usdPerRawUnit: 0.5 });
      expect(Math.abs(price.logCheck!.diffPct)).toBeLessThan(2);
      expect(price.charged).toBeUndefined();
      expect(price).toMatchObject({ source: 'pricing_api', listed, real: { input: 1.5, output: 7.5 } });
    }
  });

  it('keeps the listed price when there are too few logs to check it', () => {
    const { price } = priceOf({ input: 3, output: 15 }, [plain(1000, 100, { input: 6, output: 30 }), plain(500, 900, { input: 6, output: 30 })]);
    expect(price.logCheck).toBeUndefined();
    expect(price.charged).toBeUndefined();
    expect(price.real).toEqual({ input: 3, output: 15 });
  });
});

describe('a listed price its logs disagree with', () => {
  const settings: DashboardSettings = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };

  it('costs what Sub2API cost logs charge, +20%: read from the logs, and the cache write they never used moved by the median', () => {
    const listed = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
    const base = { input: 3, output: 15, cacheRead: 0.3 };
    const logs = [sub2api(1000, 200, base, 1.2), sub2api(400, 900, base, 1.2, 8000), sub2api(2500, 60, base, 1.2), sub2api(800, 800, base, 1.2, 2000)];
    const { price, logs: kept } = priceOf(listed, logs, { usdPerRawUnit: 0.5 });
    expect(price.logCheck).toEqual({ samples: 4, diffPct: 20, newestAt: logs.at(-1)!.at });
    expect(price.listed).toEqual(listed);
    expect(price.charged).toMatchObject({ method: 'log_costs', diffPct: 20, scaled: ['cacheWrite'], samples: 4, maxErrorPct: 0 });
    close(price.charged!.prices, { input: 3.6, output: 18, cacheRead: 0.36, cacheWrite: 4.5 });
    close(price.real, { input: 1.8, output: 9, cacheRead: 0.18, cacheWrite: 2.25 });
    expect(price.charged!.logIds.sort()).toEqual(logs.map(item => item.id).sort());
    // The requests show as used to work out this price on the Sync & logs tab.
    expect(kept.every(item => item.usedFor === `x/${MODEL}`)).toBe(true);

    // Margins, realised cost and Compare prices all use what the logs charge.
    const snapshot: OwnSnapshot = {
      groups: [{ id: '1', name: 'claude', description: '', platform: 'anthropic', multiplier: 1, status: 'active', exclusive: false, subscription: false }],
      prices: [{ groupId: '1', group: 'claude', model: MODEL, billing: 'token', priceSource: 'channel', base: { input: 30, output: 150 }, credits: { input: 30, output: 150 } }],
      accounts: [{ id: 'a', name: 'a', platform: 'anthropic', type: 'apikey', baseUrl: 'https://p.example', groupIds: ['1'], status: 'active', costMultiplier: null, billingGroup: null }],
      usage: [{ id: 'u1', at: '2026-11-20T12:00:00Z', groupId: '1', accountId: 'a', model: MODEL, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 30 }],
      errors: [], unpriced: [],
    };
    const refs = [{ upstreamId: 'p', upstreamName: 'P', baseUrl: 'https://p.example', groups: ['x'] }];
    const report = marginReport({
      own: snapshot, accounts: matchAccounts(snapshot.accounts, snapshot.usage, refs), refs, manual: {}, settings,
      providers: [{ upstreamId: 'p', prices: [price] }], names: new Map([['p', 'P']]), now: new Date('2026-11-21T00:00:00Z'), days: 7,
    });
    const row = report.groups[0]!.rows[0]!;
    close(row.cost, { input: 1.8, output: 9, cacheRead: 0.18, cacheWrite: 2.25 });
    expect(row.margin.input).toBe(20); // earns 30 × $0.075 = $2.25, costs $1.80
    expect(report.total.cost).toBeCloseTo(1.8, 6);

    const compare = compareReport({ upstreams: [{ upstream: { id: 'p', name: 'P', platform: 'sub2api' } as Upstream, prices: [price], multipliers: new Map([['x', 1]]) }], settings, selling: null });
    const source = compare.rows.find(item => item.catalogModelId === `anthropic/${MODEL}`)!.sources[0]!;
    expect(source.logCheckPct).toBe(20);
    close(source.real, { input: 1.8, output: 9, cacheRead: 0.18, cacheWrite: 2.25 });
  });

  it('moves the listed price by the median difference when the logs are too few or too alike to give each price', () => {
    const logs = [plain(1000, 100, { input: 3.3, output: 16.5 }), plain(500, 900, { input: 3.3, output: 16.5 }), plain(3000, 50, { input: 3.3, output: 16.5 })];
    const { price } = priceOf({ input: 3, output: 15 }, logs);
    expect(price.charged).toMatchObject({ method: 'scaled', diffPct: 10, scaled: ['input', 'output'], samples: 3, maxErrorPct: 0 });
    close(price.charged!.prices, { input: 3.3, output: 16.5 });
    close(price.real, { input: 3.3, output: 16.5 });
  });

  it('reads New API factors exactly, and moves the cache prices the logs never used', () => {
    // Listed: model ratio 2 → $4 input, completion 5, cache 0.1, cache creation 1.25. The logs charge ratio 2.12 (+6%).
    const listed = { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 };
    const ratios = { model: 2.12, group: 1, completion: 5 };
    const { price } = priceOf(listed, [newApi(1000, 200, ratios), newApi(300, 700, ratios), newApi(5000, 40, ratios)]);
    expect(price.charged).toMatchObject({ method: 'log_ratios', diffPct: 6, scaled: ['cacheRead', 'cacheWrite'] });
    close(price.charged!.prices, { input: 4.24, output: 21.2, cacheRead: 0.424, cacheWrite: 5.3 });
  });

  it('costs less when the logs charge less (−10%)', () => {
    const base = { input: 3, output: 15 };
    const { price } = priceOf({ input: 3, output: 15 }, [sub2api(1000, 200, base, 0.9), sub2api(400, 900, base, 0.9), sub2api(2500, 60, base, 0.9)], { usdPerRawUnit: 0.5 });
    expect(price.charged).toMatchObject({ method: 'log_costs', diffPct: -10, scaled: [] });
    close(price.charged!.prices, { input: 2.7, output: 13.5 });
    close(price.real, { input: 1.35, output: 6.75 });
    expect(price.listed).toEqual({ input: 3, output: 15 });
  });

  it('ignores logs from before a price change, older than the last 4 hours', () => {
    const listed = { input: 4, output: 20 };
    const at = (ratio: number) => ({ model: ratio, group: 1, completion: 5 });
    // Charged 20% over the list, then back to the listed price: nothing to correct.
    const back = priceOf(listed, [...[newApi(900, 100, at(2.4)), newApi(200, 800, at(2.4)), newApi(4000, 30, at(2.4)), newApi(700, 700, at(2.4))].map(item => hoursBefore(item, 5)), newApi(1000, 200, at(2)), newApi(300, 700, at(2)), newApi(5000, 40, at(2))]).price;
    expect(back.logCheck).toEqual({ samples: 3, diffPct: 0, newestAt: expect.any(String) });
    expect(back.charged).toBeUndefined();
    expect(back.real).toEqual(listed);
    // Charged as listed, then 20% over: only the newest logs count.
    const older = [newApi(900, 100, at(2)), newApi(200, 800, at(2)), newApi(4000, 30, at(2)), newApi(700, 700, at(2))].map(item => hoursBefore(item, 5));
    const newer = [newApi(1000, 200, at(2.4)), newApi(300, 700, at(2.4)), newApi(5000, 40, at(2.4))];
    const raised = priceOf(listed, [...older, ...newer]).price;
    expect(raised.charged).toMatchObject({ method: 'log_ratios', diffPct: 20, samples: 3 });
    expect(raised.charged!.logIds.sort()).toEqual(newer.map(item => item.id).sort());
    expect(raised.charged!.note).toMatch(/4 earlier logs/);
    close(raised.real, { input: 4.8, output: 24 });
  });

  it('counts a single price-test request, but not a single ordinary one', () => {
    const base = { input: 3, output: 15 };
    const tested = priceOf({ input: 3, output: 15 }, [sub2api(1200, 60, base, 1.2, 0, { test: true })]).price;
    expect(tested.charged).toMatchObject({ method: 'log_costs', diffPct: 20, samples: 1, fromTest: true });
    close(tested.real, { input: 3.6, output: 18 });
    const ordinary = priceOf({ input: 3, output: 15 }, [sub2api(1200, 60, base, 1.2)]).price;
    expect(ordinary.charged).toBeUndefined();
    expect(ordinary.real).toEqual({ input: 3, output: 15 });
  });

  it('works for a per-call price', () => {
    const flat = [log({ inputTokens: 20, outputTokens: 1290, chargedQuotaUsd: 0.05 }), log({ inputTokens: 180, outputTokens: 1310, chargedQuotaUsd: 0.05 }), log({ inputTokens: 90, outputTokens: 1400, chargedQuotaUsd: 0.05 })];
    const { price } = priceOf({ perRequest: 0.04 }, flat, { billing: 'per_request', usdPerRawUnit: 0.5 });
    expect(price.billing).toBe('per_request');
    expect(price.charged).toMatchObject({ method: 'least_squares', diffPct: 25, scaled: [], prices: { perRequest: 0.05 } });
    close(price.real, { perRequest: 0.025 });
    // Too alike to tell it is billed per call: the listed price moved by the median difference.
    const alike = priceOf({ perRequest: 0.04 }, [0, 1, 2].map(() => log({ inputTokens: 50, outputTokens: 1300, chargedQuotaUsd: 0.05 })), { billing: 'per_request' }).price;
    expect(alike.charged).toMatchObject({ method: 'scaled', scaled: ['perRequest'] });
    close(alike.charged!.prices, { perRequest: 0.05 });
  });

  it('keeps a ¥ panel’s prices in its own units, and converts what the logs charge through what each unit cost', () => {
    const logs = [plain(1000, 100, { input: 23.1, output: 115.5 }), plain(500, 900, { input: 23.1, output: 115.5 }), plain(3000, 50, { input: 23.1, output: 115.5 })];
    const { price } = priceOf({ input: 21, output: 105 }, logs, { usdPerRawUnit: 0.12 });
    expect(price.listed).toEqual({ input: 21, output: 105 });
    close(price.charged!.prices, { input: 23.1, output: 115.5 });
    close(price.real, { input: 2.772, output: 13.86 });
  });

  it('corrects the demo’s Cobalt Hub, whose logs charge Opus at ratio 2.12 while its list says 2', () => {
    const now = Date.UTC(2026, 10, 29, 12);
    const seed = demoSeeds.find(item => item.id === 'cobalt-hub')!;
    const { prices } = assemble({ upstreamId: seed.id, sync: newApiAdapter.normalize(payloadsFor(seed.kind, now), seed.id), usdPerRawUnit: 1, mappings: {}, observedAt: new Date(now).toISOString() });
    const opus = prices.find(item => item.group === 'enterprise' && item.model === 'claude-opus-5-5')!;
    expect(opus.listed?.input).toBeCloseTo(2 * 2 * 0.85, 6);
    expect(opus.charged).toMatchObject({ method: 'log_ratios', diffPct: 6 });
    expect(opus.charged!.prices.input).toBeCloseTo(2.12 * 2 * 0.85, 6);
    expect(opus.real!.input).toBeCloseTo(2.12 * 2 * 0.85, 6);
  });
});

describe('what the logs charge must explain the logs', () => {
  /** A New API log as the panel writes it: whole quota units (500,000 to the dollar), the factors it priced at, and any surcharge on top of them. */
  function quota(input: number, output: number, ratios: { model: number; group: number; completion: number; cache?: number }, surcharge = 1, cacheRead = 0, extra: Partial<UsageLog> = {}): UsageLog {
    const units = (input + output * ratios.completion + cacheRead * (ratios.cache ?? 0)) * ratios.model * ratios.group * surcharge;
    return log({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, ratios, chargedQuotaUsd: Math.round(units) / 500_000, ...extra });
  }
  const listed = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

  it('moves every listed price by the median when the log factors match the list but the charges do not', () => {
    // The factors written in each log are the listed ones (ratio 1.5 = $3), yet each request cost 20% more.
    const ratios = { model: 1.5, group: 1, completion: 5 };
    const { price } = priceOf(listed, [quota(1000, 200, ratios, 1.2), quota(300, 700, ratios, 1.2), quota(5000, 40, ratios, 1.2)]);
    expect(price.charged).toMatchObject({ method: 'scaled', diffPct: 20, scaled: ['input', 'output', 'cacheRead', 'cacheWrite'], maxErrorPct: 0 });
    expect(price.charged!.note).toMatch(/pricing factors in these logs do not match/);
    close(price.charged!.prices, { input: 3.6, output: 18, cacheRead: 0.36, cacheWrite: 4.5 });
    close(price.real, { input: 3.6, output: 18, cacheRead: 0.36, cacheWrite: 4.5 });
  });

  it('does the same when a Sub2API cost breakdown is at the list but the charge is 25% more', () => {
    const base = { input: 3, output: 15 };
    const over = (input: number, output: number) => { const item = sub2api(input, output, base, 1); return { ...item, chargedQuotaUsd: item.chargedQuotaUsd * 1.25 }; };
    const { price } = priceOf({ input: 3, output: 15 }, [over(1000, 200), over(300, 700), over(5000, 40)]);
    expect(price.charged).toMatchObject({ method: 'scaled', diffPct: 25, scaled: ['input', 'output'] });
    expect(price.charged!.note).toMatch(/cost breakdowns in these logs do not add up/);
    close(price.real, { input: 3.75, output: 18.75 });
  });

  it('does not let a few odd requests pull a fitted price away from the median', () => {
    const normal = { input: 3.09, output: 15.45 }, odd = { input: 9, output: 45 };
    const logs = [plain(1000, 100, normal), plain(500, 900, normal), plain(3000, 50, normal), plain(1500, 400, normal), plain(2000, 600, odd), plain(700, 200, odd)];
    const { price } = priceOf({ input: 3, output: 15 }, logs);
    expect(price.logCheck).toEqual({ samples: 6, diffPct: 3, newestAt: logs.at(-1)!.at });
    expect(price.charged).toMatchObject({ method: 'scaled', diffPct: 3, samples: 6 });
    expect(price.charged!.note).toMatch(/No single price fits/);
    expect(price.charged!.maxErrorPct).toBeGreaterThan(100);
    close(price.real, { input: 3.09, output: 15.45 });
  });

  it('uses the median when the price rose partway through logs that cannot show the change', () => {
    const before = { input: 3, output: 15 }, after = { input: 3.6, output: 18 };
    const logs = [plain(1000, 100, before), plain(200, 900, before), plain(3000, 50, before), plain(1500, 600, after), plain(800, 300, after), plain(2500, 100, after), plain(400, 1000, after)];
    const { price } = priceOf(before, logs);
    expect(price.charged).toMatchObject({ method: 'scaled', diffPct: 20 });
    close(price.real, after);
  });

  it('treats a quota unit of rounding on tiny requests as no difference', () => {
    // Ratio 0.15 = $0.30 per 1M input: 5, 15 and 25 tokens cost 0.75, 2.25 and 3.75 quota units, charged as 1, 2 and 4.
    const ratios = { model: 0.15, group: 1, completion: 4 };
    const { price } = priceOf({ input: 0.3, output: 1.2 }, [quota(5, 0, ratios), quota(15, 0, ratios), quota(25, 0, ratios)]);
    expect(price.logCheck).toEqual({ samples: 3, diffPct: 0, newestAt: expect.any(String) });
    expect(price.charged).toBeUndefined();
    expect(price.real).toEqual({ input: 0.3, output: 1.2 });
  });

  it('moves a part the logs never used as much as the input price moved, not by the whole median', () => {
    // Only the cache read factor differs (0.5 against 0.1 listed); no request wrote to the cache.
    const cached = { model: 1.5, group: 1, completion: 5, cache: 0.5 };
    const cache = priceOf(listed, [quota(1000, 200, cached, 1, 20000), quota(300, 700, cached, 1, 30000), quota(500, 40, cached, 1, 40000)]).price;
    expect(cache.charged).toMatchObject({ method: 'log_ratios', diffPct: 200, scaled: ['cacheWrite'] });
    close(cache.charged!.prices, { input: 3, output: 15, cacheRead: 1.5, cacheWrite: 3.75 });
    // Only the completion ratio differs (6 against 5): the cache prices, multiples of input, stay as listed.
    const completion = { model: 1.5, group: 1, completion: 6 };
    const output = priceOf(listed, [quota(1000, 200, completion), quota(300, 700, completion), quota(5000, 40, completion)]).price;
    expect(output.charged).toMatchObject({ method: 'log_ratios', scaled: ['cacheRead', 'cacheWrite'] });
    close(output.charged!.prices, { input: 3, output: 18, cacheRead: 0.3, cacheWrite: 3.75 });
  });

  it('compares the median with 2% before rounding it, the same either way', () => {
    const shapes: Array<[number, number]> = [[1000, 100], [500, 900], [3000, 50]];
    const at = (factor: number) => priceOf({ input: 3, output: 15 }, shapes.map(([input, output]) => plain(input, output, { input: 3 * factor, output: 15 * factor }))).price;
    expect(at(1.0195).charged).toBeUndefined();
    expect(at(0.9805).charged).toBeUndefined();
    expect(at(1.02).charged).toMatchObject({ diffPct: 2 });
    expect(at(0.98).charged).toMatchObject({ diffPct: -2 });
  });
});

describe('enough logs at the current price', () => {
  it('does not count unbilled requests', () => {
    const { price } = priceOf({ input: 3, output: 15 }, [log({ inputTokens: 100 }), log({ inputTokens: 100 }), plain(1000, 100, { input: 4.5, output: 22.5 })]);
    expect(price.logCheck).toBeUndefined();
    expect(price.charged).toBeUndefined();
    expect(price.real).toEqual({ input: 3, output: 15 });
  });

  it('does not count requests charged at an earlier price, nor an earlier price test, before the last 4 hours', () => {
    const base = { input: 3, output: 15 };
    const older = priceOf(base, [hoursBefore(sub2api(1000, 100, base, 1), 5), hoursBefore(sub2api(500, 900, base, 1), 5), sub2api(800, 300, base, 1.5)]).price;
    expect(older.logCheck).toBeUndefined();
    expect(older.real).toEqual(base);
    const tested = priceOf(base, [hoursBefore(sub2api(1000, 100, base, 1, 0, { test: true }), 5), sub2api(800, 300, base, 1.4)]).price;
    expect(tested.charged).toBeUndefined();
    expect(tested.real).toEqual(base);
  });

  it('does not let one newest request at another per-token cost replace the price', () => {
    const at = (input: number, output: number, perMillion: number) => log({ inputTokens: input, outputTokens: output, componentCosts: { input: input * perMillion / 1e6, output: output * 15 / 1e6 }, multiplier: 1, chargedQuotaUsd: (input * perMillion + output * 15) / 1e6 });
    const { price } = priceOf({ input: 3, output: 15 }, [at(1000, 100, 3), at(500, 900, 3), at(3000, 50, 3), at(1500, 400, 3), at(2000, 600, 3), at(250_000, 800, 6)]);
    expect(price.charged).toBeUndefined();
    expect(price.real).toEqual({ input: 3, output: 15 });
  });
});

describe('a price the list shows as free', () => {
  const paid = { input: 3, output: 15 };
  const shapes: Array<[number, number]> = [[1000, 100], [500, 900], [3000, 50], [1500, 400]];

  it('costs what the logs charge for a model listed as free', () => {
    const { price } = priceOf({ input: 0, output: 0 }, shapes.map(([input, output]) => plain(input, output, paid)), { usdPerRawUnit: 0.5 });
    expect(price.logCheck).toBeUndefined();
    expect(price.charged).toMatchObject({ method: 'least_squares', diffPct: null, scaled: [] });
    expect(price.charged!.unknown).toBeUndefined();
    close(price.real, { input: 1.5, output: 7.5 });
    // In Compare prices, the mark says it is charged though listed free.
    const compare = compareReport({ upstreams: [{ upstream: { id: 'p', name: 'P', platform: 'newapi' } as Upstream, prices: [price], multipliers: new Map() }], settings: { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} }, selling: null });
    expect(compare.rows.find(item => item.catalogModelId === `anthropic/${MODEL}`)!.sources[0]!.logCheckPct).toBeNull();
  });

  it('has no known cost, rather than $0, when the logs are too few to show the price', () => {
    const { price } = priceOf({ input: 0, output: 0 }, shapes.slice(0, 3).map(([input, output]) => plain(input, output, paid)));
    expect(price.charged).toMatchObject({ method: 'scaled', diffPct: null, prices: {}, unknown: ['input', 'output'] });
    expect(price.charged!.note).toMatch(/cannot show what input and output really cost yet/);
    expect(price.real).toBeNull();
  });

  it('takes a part listed at 0 from the logs, and never moves it by a percentage', () => {
    const fitted = priceOf({ input: 3, output: 0 }, shapes.map(([input, output]) => plain(input, output, paid))).price;
    expect(fitted.charged).toMatchObject({ method: 'least_squares', scaled: [] });
    close(fitted.real, paid);
    // Too few to fit: the output price is unknown, so is the cost.
    const few = priceOf({ input: 3, output: 0 }, shapes.slice(0, 3).map(([input, output]) => plain(input, output, paid))).price;
    expect(few.charged).toMatchObject({ method: 'scaled', unknown: ['output'] });
    expect(few.charged!.prices.output).toBeUndefined();
    expect(few.real).toBeNull();
  });

  it('leaves a price listed as free unknown when no single price fits its logs', () => {
    const odd = { input: 9, output: 45 };
    const logs = [...shapes.map(([input, output]) => plain(input, output, paid)), plain(2000, 600, odd), plain(700, 200, odd)];
    const { price } = priceOf({ input: 0, output: 0 }, logs);
    expect(price.charged).toMatchObject({ method: 'scaled', diffPct: null, prices: {}, unknown: ['input', 'output'] });
    expect(price.charged!.note).toMatch(/^No single price fits every one of these requests. These requests cannot show/);
    expect(price.real).toBeNull();
  });

  it('keeps a part listed at 0 that the requests never used at 0', () => {
    const { price } = priceOf({ input: 3, output: 15, cacheRead: 0 }, shapes.slice(0, 3).map(([input, output]) => plain(input, output, { input: 3.3, output: 16.5 })));
    expect(price.charged).toMatchObject({ method: 'scaled', scaled: ['input', 'output'] });
    close(price.charged!.prices, { input: 3.3, output: 16.5, cacheRead: 0 });
  });
});

describe('a model outside the catalog', () => {
  it('still carries its charged mark in Compare prices, so Needs attention can list it', () => {
    const { price } = priceOf({ input: 3, output: 15 }, [plain(1000, 100, { input: 3.6, output: 18 }), plain(500, 900, { input: 3.6, output: 18 }), plain(3000, 50, { input: 3.6, output: 18 })]);
    const uncatalogued = { ...price, model: 'house-model-9', catalogModelId: null };
    const settings: DashboardSettings = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
    const compare = compareReport({ upstreams: [{ upstream: { id: 'p', name: 'P', platform: 'newapi' } as Upstream, prices: [uncatalogued], multipliers: new Map() }], settings, selling: null });
    expect(compare.unmatched).toEqual([expect.objectContaining({ upstreamId: 'p', group: 'x', model: 'house-model-9', logCheckPct: 20 })]);
  });
});
