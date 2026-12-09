import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import type { DashboardSettings, GroupModelPrice, OwnAccount, PriceComponents, Upstream, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import {
  assemble, accountReal, compareReport, costOf, isMarketplace, labelLogs, labelSync, logChanges, marginReport, marketplaceChanges, matchAccountKeys, newApiAdapter, newApiLogs, oneApiLogs, predictCharge, priceMove,
  priceSeries, providerKeys, providerLogChanges, providerVerdicts, runways, sellerMultiplier, sub2apiUsage, withAccountKeys,
  type KeyMatchAccount, type NormalizedSync, type OwnSnapshot, type OwnUsage,
} from '@kineticrouter/upstream-client';
import { demoSeeds, payloadsFor } from '../apps/bff/src/upstreams/fixtures/demo';
import { PostgresUpstreamStore } from '../apps/bff/src/upstreams/postgres-store';
import { MemoryUpstreamStore, type UpstreamRecord, type UpstreamStore } from '../apps/bff/src/upstreams/store';

// a6api (a New API model marketplace) and the 4-hour average price, decided on 3 Dec 2026. The fixture is cut
// down from real a6api replies (see its `about`): key-A's kimi-k3 on channel 5760 (×0.016) for the last 3.6
// hours and on channel 5761 (×0.024) before that, key-B's deepseek on channels 7405 and 7465, and key-D's
// kimi-k3 on channel 6001 (×0.02).

type Item = { id: number; request_id: string; created_at: number; token_name: string; token_id: number; model_name: string; quota: number; prompt_tokens: number; completion_tokens: number; channel: number; group: string; other: string };
const raw = JSON.parse(readFileSync(new URL('./fixtures/a6api-marketplace.json', import.meta.url), 'utf8'));
const items: Item[] = raw.logs.data.items;
const payloads = () => structuredClone({ status: raw.status, self: raw.self, groups: raw.groups, pricing: raw.pricing, logs: raw.logs, errors: raw.errors });
const NEWEST = '2026-12-03T16:43:53.000Z';
const OBSERVED = '2026-12-03T16:45:00.000Z';
const HOUR = 3_600_000;
const read = () => newApiAdapter.normalize(payloads(), 'a6');
const assembled = (sync: NormalizedSync = read(), observedAt = OBSERVED) => assemble({ upstreamId: 'a6', sync, usdPerRawUnit: 1, mappings: {}, observedAt });
const priceOf = (result: { prices: GroupModelPrice[] }, model: string, group = 'default') => result.prices.find(price => price.group === group && price.model === model)!;

const at = (item: Item) => new Date(item.created_at * 1000).toISOString();
const within4h = (item: Item) => Date.parse(NEWEST) - item.created_at * 1000 <= 4 * HOUR;
/** What these rows paid, straight from their own fields: each part's price × its tokens, over its tokens. */
function paid(rows: Item[]): { input: number; output: number; cacheRead: number } {
  let input = 0, inputPaid = 0, output = 0, outputPaid = 0, cache = 0, cachePaid = 0;
  for (const item of rows) {
    const other = JSON.parse(item.other);
    const cached = other.cache_tokens ?? 0;
    const price = other.model_ratio * 2 * other.group_ratio;
    input += item.prompt_tokens - cached; inputPaid += (item.prompt_tokens - cached) * price;
    output += item.completion_tokens; outputPaid += item.completion_tokens * price * other.completion_ratio;
    cache += cached; cachePaid += cached * price * other.cache_ratio;
  }
  return { input: inputPaid / input, output: outputPaid / output, cacheRead: cachePaid / cache };
}
const near = (actual: number | null | undefined, expected: number) => expect(Math.abs((actual ?? NaN) - expected) / expected).toBeLessThan(1e-5);
const kimiRows = items.filter(item => item.model_name === 'kimi-k3');
const deepseekRows = items.filter(item => item.model_name === 'deepseek-v4.1-flash-1017');

describe('a6api logs (a New API model marketplace)', () => {
  it('reads each request’s channel, key and seller price, and counts it for the account’s own group', () => {
    const sync = read();
    expect(sync.accountGroup).toBe('default');
    expect(new Set(sync.logs.map(log => log.group))).toEqual(new Set(['default']));
    expect(sync.logs.find(log => log.id === 'a6:r:req-14')).toMatchObject({
      group: 'default', model: 'kimi-k3', channel: { id: '5760', name: 'Channel ID 5760' }, key: { id: '9001', name: 'key-A' },
      marketplace: { multiplier: 0.016, officialInput: 3, prices: { input: 0.048, output: 0.24, cacheRead: 0.0048 }, listingId: '32578', supplierId: '1229' },
    });
    // a6api writes "Channel unavailable" in the group of some requests that worked: the channel is still known.
    expect(items.find(item => item.id === 25)!.group).toBe('Channel unavailable');
    expect(sync.logs.find(log => log.id === 'a6:r:req-25')).toMatchObject({ group: 'default', channel: { id: '7405', name: 'Channel ID 7405' }, key: { name: 'key-B' } });
    expect(isMarketplace(sync.logs)).toBe(true);
    // Error logs too; a label with no channel behind it is kept as the channel.
    expect(sync.errors!.every(error => error.group === 'default')).toBe(true);
    expect(sync.errors!.find(error => error.id.startsWith('a6:err:r:req-err-0:'))).toMatchObject({ channel: { id: '6165', name: 'Channel ID 6165' }, key: { id: '9003', name: 'key-C' } });
    expect(sync.errors!.find(error => error.id.startsWith('a6:err:r:req-err-4:'))).toMatchObject({ channel: { name: 'auto' }, key: { name: 'key-A' } });
  });

  it('costs a model at the average of what its requests paid over the last 4 hours, not at the placeholder list', () => {
    const result = assembled();
    const kimi = priceOf(result, 'kimi-k3');
    expect(kimi.listed).toEqual({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1 });
    const recent = kimiRows.filter(within4h);
    expect(recent).toHaveLength(19);
    const expected = paid(recent);
    near(kimi.real!.input, expected.input);
    near(kimi.real!.output, expected.output);
    near(kimi.real!.cacheRead, expected.cacheRead);
    expect(kimi.charged).toMatchObject({ method: 'log_ratios', samples: 19, maxErrorPct: expect.any(Number) });
    expect(kimi.charged!.maxErrorPct).toBeLessThan(1);
    expect(kimi.logCheck!.diffPct).toBeLessThan(-90);
    expect(kimi.window).toEqual({ from: at(recent.at(-1)!), to: NEWEST, requests: 19, stale: false, method: 'average' });
    expect(kimi.listedOnly).toBeUndefined();
    // Only the requests behind the price are marked on the Sync & logs tab: the older channel 5761 ones are not.
    const used = new Set(result.logs.filter(log => log.usedFor === 'default/kimi-k3').map(log => log.id));
    expect(used).toEqual(new Set(recent.map(item => `a6:r:${item.request_id}`)));

    const deepseek = priceOf(result, 'deepseek-v4.1-flash-1017');
    const tokens = paid(deepseekRows);
    near(deepseek.real!.input, tokens.input);
    near(deepseek.real!.output, tokens.output);
    // No request read the cache, so the cache price is the plain average of what each request would have paid.
    near(deepseek.real!.cacheRead, (5 * 0.000052 + 11 * 0.000078) / 16);
  });

  it('shows the seller multiplier: the average, the lowest and highest, and each channel', () => {
    const kimi = priceOf(assembled(), 'kimi-k3');
    const recent = kimiRows.filter(within4h);
    const inputTokens = (item: Item) => item.prompt_tokens - (JSON.parse(item.other).cache_tokens ?? 0);
    const paidInput = recent.reduce((sum, item) => sum + inputTokens(item) * JSON.parse(item.other).model_ratio * 2, 0);
    const officialInput = recent.reduce((sum, item) => sum + inputTokens(item) * 3, 0);
    expect(kimi.seller).toMatchObject({ min: 0.016, max: 0.02, official: { input: 3, output: 15 }, officialFrom: 'logs', requests: 19 });
    near(kimi.seller!.average, paidInput / officialInput);
    const spend = (rows: Item[]) => rows.reduce((sum, item) => sum + item.quota, 0);
    const [main, second] = kimi.seller!.channels;
    expect(main).toMatchObject({ id: '5760', name: 'Channel ID 5760', multiplier: 0.016, prices: { input: 0.048, output: 0.24, cacheRead: 0.0048 }, requests: 14, requestShare: 73.7, lastAt: NEWEST });
    expect(second).toMatchObject({ id: '6001', multiplier: 0.02, prices: { input: 0.06, output: 0.3, cacheRead: 0.006 }, requests: 5, requestShare: 26.3 });
    expect(main!.spendShare).toBeCloseTo(Math.round(spend(recent.filter(item => item.channel === 5760)) / spend(recent) * 1000) / 10, 1);

    const deepseek = priceOf(assembled(), 'deepseek-v4.1-flash-1017');
    expect(deepseek.seller).toMatchObject({ min: 0.0173333, max: 0.026, official: { input: 0.15 }, requests: 16 });
    expect(deepseek.seller!.channels.map(channel => [channel.id, channel.requests])).toEqual([['7465', 11], ['7405', 5]]);
  });

  it('takes the official price from the catalog when a log gives neither it nor a multiplier above 0', () => {
    const logs = read().logs.filter(log => log.model === 'kimi-k3' && log.key?.name === 'key-A').slice(0, 5)
      .map(log => ({ ...log, marketplace: { ...log.marketplace, multiplier: 0, officialInput: undefined } }));
    expect(sellerMultiplier(logs, 3)).toMatchObject({ average: 0.016, officialFrom: 'catalog', official: { input: 3, output: 15 } });
    // Without one the multiplier is unknown ("×—"), and the lowest and highest are the logs' own.
    expect(sellerMultiplier(logs)).toMatchObject({ average: null, official: null, officialFrom: null, min: 0, max: 0 });
    // A provider whose logs carry no multiplier shows none.
    expect(sellerMultiplier(logs.map(({ marketplace: _marketplace, ...log }) => log))).toBeUndefined();
  });

  it('prices each key on its own, and flags a key’s move of 10% or more against the 4 hours before', () => {
    const kimi = priceOf(assembled(), 'kimi-k3');
    expect(kimi.byKey).toHaveLength(2);
    const [keyA, keyD] = kimi.byKey!;
    expect(keyA).toMatchObject({ key: '9001', name: 'key-A', prices: { input: 0.048, output: 0.24, cacheRead: 0.0048 }, real: { input: 0.048, output: 0.24, cacheRead: 0.0048 }, requests: 14, lastAt: NEWEST, stale: false, seller: { average: 0.016, min: 0.016, max: 0.016 } });
    // A part no request of the key gives (cache write) is the group's price moved by the key's own gap, as the group's is moved from the list.
    near(keyA!.prices.cacheWrite, kimi.charged!.prices.cacheWrite! * 0.048 / kimi.charged!.prices.input!);
    expect(keyD).toMatchObject({ key: '9004', name: 'key-D', prices: { input: 0.06, output: 0.3, cacheRead: 0.006 }, requests: 5 });
    // key-A moved from ×0.024 at 12:00 (UTC, clock-aligned 4 hours, as Price changes records it); its newest 4 hours, from 16:00, are within 10% of those.
    expect(keyA!.move).toBeUndefined();
    expect(keyD!.move).toBeUndefined();
    const keyALogs = read().logs.filter(log => log.key?.name === 'key-A' && log.model === 'kimi-k3');
    expect(priceMove(keyALogs.filter(log => log.at < '2026-12-03T16:00:00.000Z'))).toEqual({
      at: '2026-12-03T12:00:00.000Z', from: { input: 0.072, output: 0.36, cacheRead: 0.0072 }, to: { input: 0.0503877, output: 0.250457, cacheRead: 0.00482467 },
      changePct: -30, multiplier: { from: 0.024, to: 0.0167959, changePct: -30 }, requests: { before: 5, after: 12 },
    });
    // With two keys the whole price has no move of its own (traffic shifting between keys is none); with one key, its move is the price's.
    expect(kimi.move).toBeUndefined();
    const deepseek = priceOf(assembled(), 'deepseek-v4.1-flash-1017');
    expect(deepseek.byKey).toBeUndefined();
    expect(deepseek.move).toMatchObject({ at: '2026-12-03T16:00:00.000Z', changePct: 19.2, multiplier: { from: 0.0218076, to: 0.026, changePct: 19.2 }, requests: { before: 12, after: 4 } });
    // Under 10% is no move.
    const steady = read().logs.filter(log => log.key?.name === 'key-A' && log.model === 'kimi-k3')
      .map(log => log.channel?.id === '5761' ? { ...log, ratios: { ...log.ratios, model: log.ratios!.model! * 0.0175 / 0.024 }, chargedQuotaUsd: log.chargedQuotaUsd * 0.0175 / 0.024 } : log);
    expect(priceMove(steady)).toBeUndefined();
  });

  it('never uses a placeholder list price nobody has paid: its cost is unknown until a request is made', () => {
    const gemini = priceOf(assembled(), 'gemini-3.5-flash');
    expect(gemini).toMatchObject({ source: 'pricing_api', listed: { input: 1, output: 1 }, real: null, listedOnly: true });
    expect(gemini.window).toBeUndefined();
    expect(gemini.seller).toBeUndefined();
  });

  it('gives a seller multiplier only of the requests a price averaged, so none beside “No requests yet”', () => {
    // One gemini-3.5-flash request charged 10 times its own price (an estimate): it explains nothing, so it prices nothing.
    const base = payloads();
    const extra = structuredClone(base.logs.data.items[0]);
    Object.assign(extra, { id: 999_998, model_name: 'gemini-3.5-flash', quota: extra.quota * 10 });
    base.logs.data.items.unshift(extra);
    const gemini = priceOf(assembled(newApiAdapter.normalize(base, 'a6')), 'gemini-3.5-flash');
    expect(gemini).toMatchObject({ listedOnly: true, real: null });
    expect(gemini.seller).toBeUndefined();
  });

  it('counts a request the panel raised to its minimum charge at its own price, not as a different price', () => {
    // a6api charges a tiny request at least 5 quota units and says so in `other.minimum_charge` (seen live on 3 Dec 2026).
    const withFloor = (floor: boolean) => {
      const base = payloads();
      const row = structuredClone(base.logs.data.items[0]);
      const other = {
        model_ratio: 0.0022, completion_ratio: 4, cache_ratio: 0.02, group_ratio: 1, model_price: -1, cache_tokens: 0,
        marketplace_price_input_micros: 4400, marketplace_price_output_micros: 17600, marketplace_price_cache_read_micros: 88, marketplace_price_cache_write_micros: 0, marketplace_price_charge_type: 'per_token',
        channel_ratio_snapshot: { channel_id: 7405, usd: 0.0146667, official_input_price_micros: 300000, input_price_micros: 4400, model_name: 'gemini-3.5-flash' },
        ...(floor ? { minimum_charge: { final_quota: 5, original_quota: 1, quota_floor: 5, rule_version: 'model-minimum-charge-v1', top_up_quota: 4 } } : {}),
      };
      Object.assign(row, { id: 999_999, request_id: 'req-floor', model_name: 'gemini-3.5-flash', prompt_tokens: 80, completion_tokens: 20, quota: 5, channel: 7405, channel_name: 'Channel ID 7405', group: 'Channel ID 7405', channel_ratio_usd: 0.0146667, other: JSON.stringify(other) });
      base.logs.data.items.unshift(row);
      return newApiAdapter.normalize(base, 'a6');
    };
    const sync = withFloor(true);
    expect(sync.logs.find(log => log.id === 'a6:r:req-floor')).toMatchObject({ chargedQuotaUsd: 0.00001, minimumCharge: { before: 0.000002 } });
    const gemini = priceOf(assembled(sync), 'gemini-3.5-flash');
    expect(gemini.listedOnly).toBeUndefined();
    expect(gemini.window).toMatchObject({ requests: 1, method: 'average' });
    near(gemini.real?.input, 0.0044);
    near(gemini.real?.output, 0.0176);
    // Without the panel saying so, a charge 5 times its own price explains nothing: no cost yet, as before.
    expect(priceOf(assembled(withFloor(false)), 'gemini-3.5-flash')).toMatchObject({ listedOnly: true, real: null });
  });

  it('is named a marketplace in Compare prices, with no “charged vs list” mark against its placeholder list', () => {
    const { prices } = assembled();
    expect(priceOf({ prices }, 'kimi-k3').charged).toBeDefined();
    const settings: DashboardSettings = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
    const report = compareReport({ upstreams: [{ upstream: { id: 'a6', name: 'a6api', platform: 'newapi' } as Upstream, prices, multipliers: new Map([['default', 1]]) }], settings, selling: null });
    const entries = [...report.rows.flatMap(row => row.sources), ...report.unmatched];
    expect(entries.length).toBe(prices.length);
    for (const entry of entries) {
      expect(entry.marketplace).toBe(true);
      expect(entry.logCheckPct).toBeUndefined();
    }
  });

  it('counts logs kept from before, with no channel, key or seller fields and the channel in the group, the same way', () => {
    const labels = new Map(items.map(item => [`a6:r:${item.request_id}`, item.group]));
    const fresh = read();
    const stored = (log: UsageLog): UsageLog => { const { channel: _channel, key: _key, marketplace: _marketplace, ...rest } = log; return { ...rest, group: labels.get(log.id)! }; };
    const before = assembled({ ...fresh, logs: fresh.logs.map(stored) });
    const now = assembled(fresh);
    expect(before.logs.find(log => log.id === 'a6:r:req-25')).toMatchObject({ group: 'default', channel: { name: 'Channel unavailable' } });
    expect(before.logs.find(log => log.id === 'a6:r:req-14')).toMatchObject({ group: 'default', channel: { name: 'Channel ID 5760' } });
    // The factors in each log still give what it paid, so the cost is the same; nothing says it is a marketplace yet.
    expect(priceOf(before, 'kimi-k3').real).toEqual(priceOf(now, 'kimi-k3').real);
    expect(priceOf(before, 'kimi-k3').seller).toBeUndefined();
    expect(priceOf(before, 'gemini-3.5-flash')).toMatchObject({ real: { input: 1, output: 1 }, listedOnly: true });
    // Old and new rows together: the same cost, and the seller multiplier from the rows that carry one.
    const mixed = assembled({ ...fresh, logs: fresh.logs.map((log, index) => index % 2 ? stored(log) : log) });
    expect(priceOf(mixed, 'kimi-k3').real).toEqual(priceOf(now, 'kimi-k3').real);
    expect(priceOf(mixed, 'kimi-k3').seller!.requests).toBeLessThan(19);
    expect(priceOf(mixed, 'gemini-3.5-flash').real).toBeNull();
  });

  it('counts a log for the panel’s only group when the account’s group is unknown, and leaves it when there are several', () => {
    const { accountGroup: _accountGroup, ...sync } = read();
    const stored = sync.logs.map(log => ({ ...log, group: 'Channel ID 5760', channel: undefined }));
    expect(labelSync({ ...sync, logs: stored }).logs.every(log => log.group === 'default' && log.channel?.name === 'Channel ID 5760')).toBe(true);
    const two = { ...sync, logs: stored, groups: [...sync.groups, { name: 'vip', description: '', multiplier: 0.8, source: 'api' as const }] };
    expect(labelSync(two).logs.every(log => log.group === 'Channel ID 5760')).toBe(true);
    expect(labelSync({ ...two, accountGroup: 'vip' }).logs.every(log => log.group === 'vip')).toBe(true);
    // A group that is one of the panel's own is never touched, nor a log with no group.
    expect(labelLogs([{ group: 'vip' }, { group: null }], ['default', 'vip'], 'default')).toEqual([{ group: 'vip' }, { group: null }]);
  });

  it('says "as of" when the newest request is more than 4 hours older than the sync', () => {
    const later = priceOf(assembled(read(), '2026-12-03T21:00:00.000Z'), 'kimi-k3');
    expect(later.window).toMatchObject({ to: NEWEST, stale: true, requests: 19 });
    expect(later.real).toEqual(priceOf(assembled(), 'kimi-k3').real);
    expect(later.byKey![0]!.stale).toBe(true);
  });

  it('records only moves of the 4-hour average as its price changes, not every request at another seller’s price', () => {
    const logs = read().logs;
    const changes = providerLogChanges(logs);
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.every(change => change.change.kind === 'price' && change.average)).toBe(true);
    // Each key on its own: key-A's kimi-k3 paid ×0.024 from 08:00, then mostly ×0.016 from 12:00, and ×0.016 from 16:00 (UTC, by input tokens).
    const kimi = changes.filter(change => change.model === 'kimi-k3');
    expect(kimi.map(change => change.at)).toEqual(['2026-12-03T12:00:00.000Z']);
    expect(kimi[0]).toMatchObject({ group: 'default', change: { kind: 'price', from: { input: 0.072, output: 0.36 } }, average: { requests: { before: 5, after: 12 }, multiplier: { from: 0.024 }, key: { key: '9001', name: 'key-A' } } });
    expect(kimi[0]!.note).toContain('with key-A');
    // The move on the provider page is the same move, measured the same way.
    const deepseek = changes.find(change => change.model === 'deepseek-v4.1-flash-1017')!;
    const page = priceOf(assembled(), 'deepseek-v4.1-flash-1017').move!;
    expect([deepseek.at, deepseek.average!.requests, deepseek.average!.multiplier]).toEqual([page.at, page.requests, page.multiplier]);
    // Requests that take turns between two sellers, two at a time, for 8 hours: read one by one, a change every
    // few requests; as 4-hour averages, none.
    const base = logs.find(log => log.id === 'a6:r:req-36')!;
    const turns = Array.from({ length: 48 }, (_, index) => {
      const cheap = (index >> 1) % 2 === 0, ratio = cheap ? 0.0013 : 0.00195;
      return {
        ...base, id: `turn:${index}`, at: new Date(Date.parse(NEWEST) - index * 600_000).toISOString(), ratios: { ...base.ratios, model: ratio },
        chargedQuotaUsd: (base.inputTokens + base.outputTokens * 4) * ratio * 2 / 1e6, channel: { id: cheap ? '7405' : '7465' },
        marketplace: { multiplier: cheap ? 0.0173333 : 0.026, officialInput: 0.15 },
      };
    });
    expect(logChanges(turns).length).toBeGreaterThan(10);
    expect(providerLogChanges(turns)).toEqual([]);
    // The history steps by those averages too: its price moves only where a 4-hour period starts.
    const steps = priceSeries([], logs, 'default', 'kimi-k3');
    const moves = steps.filter((step, index) => index > 0 && step.base?.input !== steps[index - 1]!.base?.input).map(step => step.at);
    expect(moves).toEqual(['2026-12-03T12:00:00.000Z', '2026-12-03T16:00:00.000Z']);
    expect(steps[0]).toMatchObject({ at: '2026-12-03T08:00:00.000Z', base: { input: 0.072 } });
  });

  it('lists the keys its logs show, newest first, with their models and the groups their requests billed to', () => {
    expect(providerKeys(read().logs)).toEqual([
      { key: '9001', name: 'key-A', requests: 20, lastAt: NEWEST, models: ['kimi-k3'], groups: ['default'] },
      { key: '9002', name: 'key-B', requests: 16, lastAt: '2026-12-03T16:43:23.000Z', models: ['deepseek-v4.1-flash-1017'], groups: ['default'] },
      { key: '9004', name: 'key-D', requests: 5, lastAt: '2026-12-03T16:33:53.000Z', models: ['kimi-k3'], groups: ['default'] },
    ]);
  });
});

// ---------------------------------------------------------------- Any provider

let next = 0;
const START = Date.UTC(2026, 10, 20, 12);
/** A New API log with its pricing factors (ratio 1 = $2 per 1M input), `minutes` after START. */
function newApi(minutes: number, input: number, output: number, ratio: number, extra: Partial<UsageLog> = {}): UsageLog {
  next += 1;
  return {
    id: `n:${next}`, upstreamId: 'p', at: new Date(START + minutes * 60_000).toISOString(), group: 'x', model: 'claude-sonnet-5-5',
    inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0,
    chargedQuotaUsd: (input + output * 5) * ratio * 2 / 1e6, ratios: { model: ratio, group: 1, completion: 5 }, ...extra,
  };
}
/** A log with nothing in it saying how it was priced. */
function plain(minutes: number, input: number, output: number, prices: { input: number; output: number }): UsageLog {
  next += 1;
  return {
    id: `n:${next}`, upstreamId: 'p', at: new Date(START + minutes * 60_000).toISOString(), group: 'x', model: 'claude-sonnet-5-5',
    inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: (input * prices.input + output * prices.output) / 1e6,
  };
}
function price(logs: UsageLog[], listed?: PriceComponents, observedAt = new Date(START + 6 * HOUR).toISOString()) {
  return assemble({
    upstreamId: 'p', usdPerRawUnit: 0.5, mappings: {}, observedAt,
    sync: { groups: [{ name: 'x', description: '', multiplier: 1, source: 'api' }], listed: listed ? [{ group: 'x', model: 'claude-sonnet-5-5', billing: 'token', listed }] : [], logs, unpricedModels: [], balanceRaw: null },
  }).prices[0]!;
}

describe('the 4-hour window on an ordinary provider', () => {
  it('keeps the 2% rule: a listed price its recent logs agree with stands; one they disagree with gives way to what they paid', () => {
    const listed = { input: 3, output: 15 };
    const agree = price([newApi(10, 1000, 100, 1.5 * 1.01), newApi(20, 500, 900, 1.5 * 1.01), newApi(30, 3000, 50, 1.5 * 1.01)], listed);
    expect(agree).toMatchObject({ listed, real: { input: 1.5, output: 7.5 }, logCheck: { samples: 3, diffPct: 1 }, window: { requests: 3, method: 'average' } });
    expect(agree.charged).toBeUndefined();
    expect(agree.listedOnly).toBeUndefined();
    const disagree = price([newApi(10, 1000, 100, 1.5 * 1.05), newApi(20, 500, 900, 1.5 * 1.05), newApi(30, 3000, 50, 1.5 * 1.05)], listed);
    expect(disagree.charged).toMatchObject({ method: 'log_ratios', diffPct: 5, prices: { input: 3.15, output: 15.75 }, samples: 3 });
    expect(disagree.real).toEqual({ input: 1.575, output: 7.875 });
    // A listed price no request checked is marked, and still used: this is no marketplace.
    expect(price([newApi(10, 1000, 100, 3)], listed)).toMatchObject({ real: { input: 1.5, output: 7.5 }, listedOnly: true });
    expect(price([], listed)).toMatchObject({ real: { input: 1.5, output: 7.5 }, listedOnly: true });
  });

  it('averages a price that changed inside the window, each part weighted by its tokens', () => {
    const logs = [newApi(10, 1000, 100, 1), newApi(20, 1000, 100, 1), newApi(30, 1000, 100, 1), newApi(40, 3000, 100, 1.2), newApi(50, 3000, 100, 1.2), newApi(60, 3000, 100, 1.2)];
    const derived = price(logs);
    expect(derived.source).toBe('usage_logs');
    expect(derived.listed!.input).toBeCloseTo((3 * 1000 * 2 + 3 * 3000 * 2.4) / 12_000, 6);
    expect(derived.listed!.output).toBeCloseTo((300 * 10 + 300 * 12) / 600, 6);
    expect(derived.derivation).toMatchObject({ method: 'log_ratios', samples: 6 });
    expect(derived.derivation!.note).toMatch(/different prices/);
  });

  it('uses the last 4 hours when they hold enough requests, and otherwise reaches back over the current price', () => {
    // Four recent requests at a new price: the older ones are left out, whatever they paid.
    const recent = price([newApi(-600, 1000, 100, 1), newApi(-590, 1000, 100, 1), newApi(10, 1000, 100, 1.2), newApi(20, 1000, 100, 1.2), newApi(30, 1000, 100, 1.2), newApi(40, 1000, 100, 1.2)]);
    expect(recent.listed).toMatchObject({ input: 2.4, output: 12 });
    expect(recent.window).toMatchObject({ requests: 4, method: 'average' });
    // Two recent requests, and three a day earlier at the same price: all five check the list.
    const listed = { input: 2, output: 10 };
    const quiet = price([newApi(-1440, 1000, 100, 1.1), newApi(-1430, 800, 100, 1.1), newApi(-1420, 600, 100, 1.1), newApi(10, 1000, 100, 1.1), newApi(20, 500, 100, 1.1)], listed);
    expect(quiet).toMatchObject({ logCheck: { samples: 5, diffPct: 10 }, charged: { prices: { input: 2.2, output: 11 } }, window: { requests: 5 } });
    expect(quiet.window!.from).toBe(new Date(START - 1440 * 60_000).toISOString());
    // The same, but the earlier three paid another price: two requests are too few to check the list.
    const changed = price([newApi(-1440, 1000, 100, 1), newApi(-1430, 800, 100, 1), newApi(-1420, 600, 100, 1), newApi(10, 1000, 100, 1.1), newApi(20, 500, 100, 1.1)], listed);
    expect(changed).toMatchObject({ real: { input: 1, output: 5 }, listedOnly: true });
    expect(changed.logCheck).toBeUndefined();
  });

  it('fits logs that give no exact price, to the window when it holds enough of them', () => {
    const prices = { input: 3, output: 15 };
    const fitted = price([plain(-900, 9000, 10, { input: 9, output: 9 }), plain(10, 1000, 100, prices), plain(20, 500, 900, prices), plain(30, 3000, 50, prices), plain(40, 200, 700, prices)]);
    expect(fitted).toMatchObject({ source: 'usage_logs', listed: prices, derivation: { method: 'least_squares', samples: 4 }, window: { requests: 4, method: 'fit' } });
  });

  it('reads the key on One API and Sub2API logs too; New API panels that hide channels show none', () => {
    expect(oneApiLogs({ success: true, data: [{ created_at: 1, type: 2, token_name: 'pool', model_name: 'm', quota: 10, prompt_tokens: 1, completion_tokens: 1 }] }, 'o', 'default')[0]!.key).toEqual({ name: 'pool' });
    const usage = sub2apiUsage({ code: 0, data: { items: [{ id: 1, created_at: '2026-11-20T00:00:00Z', model: 'm', api_key_id: 12, api_key: { id: 12, name: 'main', key: 'sk-never-read' }, actual_cost: 0.1 }] } }, 's');
    expect(usage[0]!.key).toEqual({ id: '12', name: 'main' });
    expect(JSON.stringify(usage)).not.toContain('sk-never-read');
    const lumen = demoSeeds.find(seed => seed.id === 'lumen-api')!;
    const logs = newApiAdapter.normalize(payloadsFor(lumen.kind, Date.UTC(2026, 10, 29, 12)), lumen.id).logs;
    expect(logs[0]!.key).toEqual({ id: '7', name: 'kr-pool-1' });
    expect(logs.some(log => log.channel || log.marketplace)).toBe(false);
    expect(isMarketplace(logs)).toBe(false);
  });
});

// ---------------------------------------------------------------- Which key each of your accounts uses

/** One of your Sub2API's requests mirroring a provider log: Sub2API counts the whole prompt as input here. */
function mirror(log: UsageLog, accountId: string, change: Partial<OwnUsage> = {}): OwnUsage {
  return {
    id: `own:${accountId}:${log.id}`, at: new Date(Date.parse(log.at) - 4000).toISOString(), groupId: 'g1', accountId, model: log.model,
    inputTokens: log.inputTokens + log.cacheReadTokens, outputTokens: log.outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 0.01, ...change,
  };
}
const accountsAt = (ids: string[]): KeyMatchAccount[] => ids.map(id => ({ id, upstreamId: 'a6' }));

describe('matching your accounts to the provider keys they use', () => {
  const logs = read().logs;
  const keyA = logs.filter(log => log.key?.name === 'key-A' && log.model === 'kimi-k3');
  const keyD = logs.filter(log => log.key?.name === 'key-D');

  it('matches an account to the key whose requests it shares, with the evidence', () => {
    const usage = [...keyA.slice(0, 4).map(log => mirror(log, 'acc-1')), ...keyD.slice(0, 3).map(log => mirror(log, 'acc-2'))];
    const { matches, evidence } = matchAccountKeys({ usage, accounts: accountsAt(['acc-1', 'acc-2']), logs: { a6: logs } });
    expect(matches).toEqual([
      { accountId: 'acc-1', upstreamId: 'a6', key: '9001', name: 'key-A', matched: 4, total: 4, at: usage[0]!.at },
      { accountId: 'acc-2', upstreamId: 'a6', key: '9004', name: 'key-D', matched: 3, total: 3, at: usage[4]!.at },
    ]);
    expect(evidence.find(item => item.accountId === 'acc-1')).toMatchObject({ upstreamId: 'a6', ambiguous: 0, names: { 9001: 'key-A' } });
  });

  it('needs at least 3 matched requests, and clearly most of the account’s', () => {
    const two = matchAccountKeys({ usage: keyA.slice(0, 2).map(log => mirror(log, 'acc-1')), accounts: accountsAt(['acc-1']), logs: { a6: logs } });
    expect(two.matches).toEqual([]);
    const split = matchAccountKeys({ usage: [...keyA.slice(0, 3), ...keyD.slice(0, 2)].map(log => mirror(log, 'acc-1')), accounts: accountsAt(['acc-1']), logs: { a6: logs } });
    expect(split.matches).toEqual([]);
    expect(split.evidence[0]!.rows).toHaveLength(5);
  });

  it('keeps its evidence between runs and never counts a request twice', () => {
    const first = matchAccountKeys({ usage: keyA.slice(0, 2).map(log => mirror(log, 'acc-1')), accounts: accountsAt(['acc-1']), logs: { a6: logs } });
    expect(first.matches).toEqual([]);
    // Sub2API still holds the first two (raw rows are kept half an hour) and adds a third.
    const usage = keyA.slice(0, 3).map(log => mirror(log, 'acc-1'));
    const second = matchAccountKeys({ usage, accounts: accountsAt(['acc-1']), logs: { a6: logs }, previous: first.evidence });
    expect(second.matches).toMatchObject([{ key: '9001', matched: 3, total: 3 }]);
    const third = matchAccountKeys({ usage, accounts: accountsAt(['acc-1']), logs: { a6: logs }, previous: second.evidence });
    expect(third.matches).toMatchObject([{ matched: 3, total: 3 }]);
    // Evidence for another provider is dropped once the account buys elsewhere.
    expect(matchAccountKeys({ usage: [], accounts: [{ id: 'acc-1', upstreamId: 'other' }], logs: {}, previous: third.evidence }).evidence).toEqual([]);
    // A request whose provider log has not been read yet waits for a later run.
    const waiting = matchAccountKeys({ usage, accounts: accountsAt(['acc-1']), logs: { a6: [] } });
    expect(waiting.evidence).toEqual([]);
  });

  it('matches only the same model, equal output, a prompt within a few tokens, and a time within 2 minutes', () => {
    const log = keyA[0]!;
    const run = (change: Partial<OwnUsage>) => matchAccountKeys({ usage: [0, 1, 2].map(index => ({ ...mirror(keyA[index]!, 'acc-1', change), id: `x:${index}`, ...(change.at ? { at: new Date(Date.parse(keyA[index]!.at) + (Date.parse(change.at) - Date.parse(log.at))).toISOString() } : {}) })), accounts: accountsAt(['acc-1']), logs: { a6: logs } }).matches.length;
    expect(run({})).toBe(1);
    expect(run({ at: new Date(Date.parse(log.at) + 100_000).toISOString() })).toBe(1);
    expect(run({ at: new Date(Date.parse(log.at) - 200_000).toISOString() })).toBe(0);
    // Sub2API's time is the request's start: its end, 3 minutes later, is when the provider logged it.
    expect(run({ at: new Date(Date.parse(log.at) - 200_000).toISOString(), durationMs: 195_000 })).toBe(1);
    expect(run({ outputTokens: log.outputTokens + 1 })).toBe(0);
    expect(run({ model: 'gpt-6-luna' })).toBe(0);
    // An account that maps the model to another name upstream still matches.
    const mapped = matchAccountKeys({ usage: keyA.slice(0, 3).map(item => mirror(item, 'acc-1', { model: 'kimi' })), accounts: [{ id: 'acc-1', upstreamId: 'a6', modelMapping: { kimi: 'kimi-k3' } }], logs: { a6: logs } });
    expect(mapped.matches).toHaveLength(1);
  });

  it('counts a request that matches two keys for neither', () => {
    const twins = keyA.slice(0, 3).map(log => ({ ...log, id: `${log.id}:twin`, key: { id: '9002', name: 'key-B' } }));
    const { matches, evidence } = matchAccountKeys({ usage: keyA.slice(0, 3).map(log => mirror(log, 'acc-1')), accounts: accountsAt(['acc-1']), logs: { a6: [...logs, ...twins] } });
    expect(matches).toEqual([]);
    expect(evidence[0]).toMatchObject({ ambiguous: 3 });
    expect(evidence[0]!.rows.map(row => [row.key, row.ambiguous])).toEqual([[null, true], [null, true], [null, true]]);
  });

  it('never matches a provider log to a second request, in a later run either', () => {
    // X uses key-A and Y key-B, and both send the same short request a minute apart. Your Sub2API is read before
    // the provider's log of Y's request is: only X's log, already matched to X, is there to take.
    const T0 = Date.parse('2026-12-03T12:00:00.000Z');
    const iso = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
    const providerLog = (id: string, seconds: number, key: string): UsageLog => ({ id, upstreamId: 'a6', at: iso(seconds), group: 'default', model: 'kimi-k3', inputTokens: 20, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0.00001, key: { id: key, name: key } });
    const request = (id: string, seconds: number, accountId: string): OwnUsage => ({ id, at: iso(seconds), groupId: 'g1', accountId, model: 'kimi-k3', inputTokens: 20, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 0.0001 });
    const accounts = accountsAt(['X', 'Y']);
    let previous: ReturnType<typeof matchAccountKeys>['evidence'] = [];
    const provider: UsageLog[] = [], usage: OwnUsage[] = [];
    let result: ReturnType<typeof matchAccountKeys> | undefined;
    for (let cycle = 0; cycle < 3; cycle++) {
      const at = cycle * 600;
      provider.push(providerLog(`a${cycle}`, at, 'key-A')); usage.push(request(`x${cycle}`, at, 'X'));
      ({ evidence: previous } = matchAccountKeys({ usage, accounts, logs: { a6: provider }, previous }));
      usage.push(request(`y${cycle}`, at + 60, 'Y'));
      ({ evidence: previous } = matchAccountKeys({ usage, accounts, logs: { a6: provider }, previous }));
      provider.push(providerLog(`b${cycle}`, at + 60, 'key-B'));
      result = matchAccountKeys({ usage, accounts, logs: { a6: provider }, previous });
      previous = result.evidence;
    }
    expect(result!.matches.map(match => [match.accountId, match.key, match.matched])).toEqual([['X', 'key-A', 3], ['Y', 'key-B', 3]]);
    expect(previous.find(entry => entry.accountId === 'X')!.credited).toEqual(['a0', 'a1', 'a2']);
  });

  it('looks at a request only once the provider’s logs cover it, and matches no key for an account whose key they do not show', () => {
    const T0 = Date.parse('2026-12-03T12:00:00.000Z');
    const iso = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
    const providerLog = (id: string, seconds: number, output: number): UsageLog => ({ id, upstreamId: 'a6', at: iso(seconds), group: 'default', model: 'kimi-k3', inputTokens: 20, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0.00001, key: { id: 'key-A', name: 'key-A' } });
    const request = (id: string, seconds: number, accountId: string, output: number): OwnUsage => ({ id, at: iso(seconds), groupId: 'g1', accountId, model: 'kimi-k3', inputTokens: 20, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 0.0001, durationMs: 2000 });
    // X uses key-A. Y's key is on another login at the same panel: none of its 44 requests is in these logs, and 4 of
    // them have the shape of X's requests 30 seconds later.
    const usage: OwnUsage[] = [], logs: UsageLog[] = [];
    for (let index = 0; index < 40; index++) usage.push(request(`y${index}`, index * 30, 'Y', 100 + index));
    for (let index = 0; index < 4; index++) {
      usage.push(request(`x${index}`, 300 + index * 400 + 30, 'X', 1), request(`y-short${index}`, 300 + index * 400, 'Y', 1));
      logs.push(providerLog(`a${index}`, 300 + index * 400 + 32, 1));
    }
    const accounts = accountsAt(['X', 'Y']);
    // The panel was last read before X's newest request ended: that one waits.
    const early = matchAccountKeys({ usage, accounts, logs: { a6: logs }, coverage: { a6: { from: iso(0), to: iso(1600) } } });
    const x = early.evidence.find(entry => entry.accountId === 'X')!;
    expect(x.rows.map(row => row.id).sort()).toEqual(['x0', 'x1', 'x2']);
    expect(x.seen).not.toContain('x3');
    // Read again later: X matches key-A; Y's look-alikes are closer to X's requests, so they count for neither, and
    // its other covered requests are in no log, so Y matches nothing.
    const later = matchAccountKeys({ usage, accounts, logs: { a6: logs }, coverage: { a6: { from: iso(0), to: iso(2000) } }, previous: early.evidence });
    expect(later.matches.map(match => [match.accountId, match.key, match.matched, match.total])).toEqual([['X', 'key-A', 4, 4]]);
    const y = later.evidence.find(entry => entry.accountId === 'Y')!;
    expect(y.rows.filter(row => row.ambiguous)).toHaveLength(4);
    expect(y.rows.filter(row => row.key === null && !row.ambiguous).length).toBeGreaterThan(30);
    // It never took one of X's logs.
    expect(later.evidence.find(entry => entry.accountId === 'Y')!.credited).toBeUndefined();
  });

  it('puts your choice first, and a match only for the provider the account buys from now', () => {
    const account = (id: string, upstreamId: string | null): OwnAccount => ({
      id, name: id, platform: 'openai', type: 'apikey', baseUrl: 'https://a6api.vip', groupIds: ['g1'], status: 'active', costMultiplier: null, requests: 0,
      match: { upstreamId, upstreamName: upstreamId, group: 'default', groupSource: 'single_group', reason: '', via: 'address', route: null },
    });
    const matches = [{ accountId: 'acc-1', upstreamId: 'a6', key: '9001', name: 'key-A', matched: 4, total: 4, at: NEWEST }, { accountId: 'acc-2', upstreamId: 'a6', key: '9004', name: 'key-D', matched: 3, total: 3, at: NEWEST }];
    const result = withAccountKeys([account('acc-1', 'a6'), account('acc-2', 'other'), account('acc-3', 'a6')], matches, { 'acc-3': { upstreamId: 'a6', key: '9002', name: 'key-B', at: OBSERVED } });
    expect(result.map(item => item.key)).toEqual([
      { key: '9001', name: 'key-A', source: 'auto', matched: 4, total: 4, at: NEWEST },
      null,
      { key: '9002', name: 'key-B', source: 'manual', matched: 0, total: 0, at: OBSERVED },
    ]);
  });
});

describe('costs at each account’s own key price', () => {
  const settings: DashboardSettings = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
  const now = new Date(OBSERVED);
  const prices = assembled().prices;
  const kimi = priceOf({ prices }, 'kimi-k3');
  const account = (id: string, key: string | null): OwnAccount => ({
    id, name: id, platform: 'openai', type: 'apikey', baseUrl: 'https://a6api.vip', groupIds: ['g1'], status: 'active', costMultiplier: null, requests: 0, schedulable: true, models: [],
    match: { upstreamId: 'a6', upstreamName: 'a6api', group: 'default', groupSource: 'single_group', reason: 'The panel has one group', via: 'address', route: null },
    key: key ? { key, name: null, source: 'auto', matched: 3, total: 3, at: NEWEST } : null,
  });
  const request = (id: string, accountId: string): OwnUsage => ({ id, at: '2026-12-03T16:00:00.000Z', groupId: 'g1', accountId, model: 'kimi-k3', inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 1 });
  const own: OwnSnapshot = {
    groups: [{ id: 'g1', name: 'kimi', description: '', platform: 'openai', multiplier: 1, status: 'active', exclusive: false, subscription: false }],
    prices: [{ groupId: 'g1', group: 'kimi', model: 'kimi-k3', billing: 'token', priceSource: 'group', base: { input: 0.6, output: 3 }, credits: { input: 0.6, output: 3 } }],
    accounts: [], usage: [request('r1', 'acc-A'), request('r2', 'acc-A'), request('r3', 'acc-D')], errors: [], unpriced: [],
  };
  const report = (accounts: OwnAccount[]) => marginReport({
    own, accounts, providers: [{ upstreamId: 'a6', prices }], refs: [{ upstreamId: 'a6', upstreamName: 'a6api', baseUrl: 'https://a6api.vip', groups: ['default'] }],
    manual: {}, settings, names: new Map([['a6', 'a6api']]), now, days: 7,
  });

  it('realised cost and a model’s cost use each account’s key, and the group’s price without one', () => {
    const keyed = report([account('acc-A', '9001'), account('acc-D', '9004')]);
    // 1M input and 100k output: $0.072 at key-A's price, $0.09 at key-D's.
    expect(keyed.total.cost).toBeCloseTo(0.072 * 2 + 0.09, 4);
    const row = keyed.groups[0]!.rows[0]!;
    expect(row.cost!.input).toBeCloseTo((0.048 * 2 + 0.06) / 3, 6);
    expect(row.cost!.output).toBeCloseTo((0.24 * 2 + 0.3) / 3, 6);
    const plainCost = report([account('acc-A', null), account('acc-D', null)]);
    expect(plainCost.total.cost).toBeCloseTo((kimi.real!.input! * 1 + kimi.real!.output! * 0.1) * 3, 4);
    expect(plainCost.groups[0]!.rows[0]!.cost).toEqual(kimi.real);
    expect(accountReal(kimi, '9004')).toEqual(kimi.byKey![1]!.real);
    expect(accountReal(kimi, 'unknown-key')).toEqual(kimi.real);
  });

  it('offers no provider group as cheaper than itself, and its verdict prices it as the row does', () => {
    // Both accounts buy a6api with key-D, dearer than the group's average, which is mostly key-A's.
    const dearer = report([account('acc-A', '9004'), account('acc-D', '9004')]);
    const row = dearer.groups[0]!.rows[0]!;
    expect(row.cost).toMatchObject({ input: 0.06, output: 0.3 });
    expect(row.alternative).toBeNull();
    expect(row.options.map(option => [option.upstreamId, option.group, option.real, option.realBlended])).toEqual([['a6', 'default', row.cost, row.costBlended]]);
    const [verdict] = providerVerdicts(dearer, [{ upstreamId: 'a6', upstreamName: 'a6api', prices: prices.length }]);
    expect(verdict!.lines.map(line => [line.kind, line.cost, line.now.cost, line.gainUsd])).toEqual([['serving', row.costBlended, row.costBlended, 0]]);
  });

  it('days of balance left count each account at its key’s price', () => {
    const [runway] = runways({
      providers: [{ upstreamId: 'a6', upstreamName: 'a6api', balanceUsd: 10, balanceAt: '2026-12-03T00:00:00.000Z', stale: false, prices, failingSince: null }],
      usage: own.usage, accounts: [account('acc-A', '9001'), account('acc-D', '9004')], mappings: {}, now: now.getTime(),
    });
    expect(runway!.perDay24hUsd).toBeCloseTo(0.072 * 2 + 0.09, 4);
  });
});

// ---------------------------------------------------------------- Keys, moves and the list, under the group's rules

/** An ordinary New API panel (no marketplace fields), one group: gpt-x listed at `listedRatio` × ($2 in, $8 out), cache read 0.1 and cache write 1.25 of input. */
function ordinaryPanel(rows: Array<{ at: string; key?: string; ratio?: number }>, listedRatio = 1): NormalizedSync {
  const items = rows.map((row, index) => {
    const prompt = 1000 + (index % 5) * 700, completion = 200 + (index % 3) * 90, ratio = row.ratio ?? 1;
    return {
      id: 100 + index, type: 2, created_at: Date.parse(row.at) / 1000, token_name: row.key ?? 'key-A', token_id: row.key === 'key-B' ? 2 : 1, model_name: 'gpt-x',
      quota: Math.round((prompt + completion * 4) * ratio), prompt_tokens: prompt, completion_tokens: completion, group: 'default',
      other: JSON.stringify({ model_ratio: ratio, completion_ratio: 4, group_ratio: 1, model_price: -1 }),
    };
  });
  return newApiAdapter.normalize({
    status: { success: true, data: { quota_per_unit: 500000 } }, self: { success: true, data: { group: 'default', quota: 1e9 } },
    groups: { success: true, data: { default: { ratio: 1, desc: '' } } },
    pricing: { success: true, group_ratio: { default: 1 }, data: [{ model_name: 'gpt-x', quota_type: 0, model_ratio: listedRatio, completion_ratio: 4, cache_ratio: 0.1, create_cache_ratio: 1.25, enable_groups: ['default'] }] },
    logs: { success: true, data: { items } },
  }, 'p');
}
const minutesBefore = (minutes: number) => new Date(Date.parse('2026-12-03T16:00:00.000Z') - minutes * 60_000).toISOString();
const gptOf = (sync: NormalizedSync) => assemble({ upstreamId: 'p', sync, usdPerRawUnit: 1, mappings: {}, observedAt: '2026-12-03T16:05:00.000Z' }).prices.find(price => price.model === 'gpt-x')!;
const listedGpt = { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 };

describe('each key’s price, under the rules of the group’s price', () => {
  it('is the listed price, every part of it, when the key’s requests agree with the list: cache tokens cost what the group’s cost', () => {
    const gpt = gptOf(ordinaryPanel(Array.from({ length: 8 }, (_, index) => ({ at: minutesBefore(index * 10), key: index % 2 ? 'key-A' : 'key-B' }))));
    expect(gpt).toMatchObject({ real: listedGpt, logCheck: { diffPct: 0 } });
    expect(gpt.charged).toBeUndefined();
    expect(gpt.byKey!.map(entry => [entry.key, entry.real])).toEqual([['1', listedGpt], ['2', listedGpt]]);
    // 10k input, 90k cache read and 500 output through an account matched to key-A cost what the group's price says.
    const item: OwnUsage = { id: 'u1', at: minutesBefore(0), groupId: 'g1', accountId: 'acc-1', model: 'gpt-x', inputTokens: 10_000, outputTokens: 500, cacheReadTokens: 90_000, cacheWriteTokens: 0, chargedCredits: 1 };
    expect(costOf(item, accountReal(gpt, '1')!)).toBeCloseTo(0.042, 10);
    expect(costOf(item, gpt.real!)).toBeCloseTo(0.042, 10);
  });

  it('is what the key’s requests paid when they disagree with the list by 2% or more, with the parts they do not give moved by its own gap', () => {
    // key-B is charged 20% more than the list, key-A as listed.
    const rows = Array.from({ length: 8 }, (_, index) => ({ at: minutesBefore(index * 10), key: index % 2 ? 'key-A' : 'key-B', ratio: index % 2 ? 1 : 1.2 }));
    const gpt = gptOf(ordinaryPanel(rows));
    const keyA = gpt.byKey!.find(entry => entry.key === '1')!, keyB = gpt.byKey!.find(entry => entry.key === '2')!;
    expect(keyA.prices).toEqual(listedGpt);
    near(keyB.prices.input, 2.4); near(keyB.prices.output, 9.6); near(keyB.prices.cacheRead, 0.24); near(keyB.prices.cacheWrite, 3);
    expect(keyB.real).toEqual(keyB.prices);
    // Fewer than 3 requests check nothing: that key pays the listed price, as the group would.
    const few = gptOf(ordinaryPanel([...rows.filter((_, index) => index % 2), { at: minutesBefore(5), key: 'key-B', ratio: 1.2 }]));
    expect(few.byKey!.find(entry => entry.key === '2')!.prices).toEqual(listedGpt);
  });
});

describe('a price that changed to its listed price inside the 4 hours', () => {
  const settings: DashboardSettings = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
  /** gpt-x moved from ratio 1 to 1.5 at `at`, every 10 minutes for 4 hours to 16:00. */
  const changedAt = (at: string) => Array.from({ length: 24 }, (_, index) => { const time = minutesBefore(index * 10); return { at: time, ratio: time >= at ? 1.5 : 1 }; });

  it('is no disagreement with the list: costs use the average, and nothing calls the list wrong', () => {
    const gpt = gptOf(ordinaryPanel(changedAt('2026-12-03T15:00:00.000Z'), 1.5));
    expect(gpt.charged).toMatchObject({ listedSince: '2026-12-03T15:00:00.000Z', diffPct: -33.3 });
    expect(gpt.real!.input).toBeGreaterThan(2);
    expect(gpt.real!.input).toBeLessThan(3);
    const report = compareReport({ upstreams: [{ upstream: { id: 'p', name: 'Plain', platform: 'newapi' } as Upstream, prices: [gpt], multipliers: new Map([['default', 1]]) }], settings, selling: null });
    expect(report.unmatched).toHaveLength(1);
    expect(report.unmatched[0]!.logCheckPct).toBeUndefined();
  });

  it('is still a disagreement when the list kept the old price', () => {
    const gpt = gptOf(ordinaryPanel(changedAt('2026-12-03T13:00:00.000Z'), 1));
    expect(gpt.charged).toMatchObject({ diffPct: 50 });
    expect(gpt.charged!.listedSince).toBeUndefined();
    const report = compareReport({ upstreams: [{ upstream: { id: 'p', name: 'Plain', platform: 'newapi' } as Upstream, prices: [gpt], multipliers: new Map([['default', 1]]) }], settings, selling: null });
    expect(report.unmatched[0]!.logCheckPct).toBe(50);
  });
});

describe('price moves, per key and per clock-aligned 4 hours', () => {
  /** A marketplace request for kimi-k3 through `key`, at the seller multiplier given. */
  const marketLog = (id: number, at: number, key: 'key-A' | 'key-B', multiplier: number): UsageLog => {
    const prices = { input: 3 * multiplier, output: 15 * multiplier };
    const log: UsageLog = {
      id: `m:${id}`, upstreamId: 'a6', at: new Date(at).toISOString(), group: 'default', model: 'kimi-k3', inputTokens: 10_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0,
      key: { id: key, name: key }, channel: { id: key === 'key-A' ? '5760' : '5745' }, marketplace: { multiplier, officialInput: 3, prices },
    };
    return { ...log, chargedQuotaUsd: predictCharge(log, prices) };
  };
  const start = Date.parse('2026-12-03T04:00:00.000Z');
  const priced = (logs: UsageLog[]) => assemble({
    upstreamId: 'a6', sync: { groups: [{ name: 'default', description: '', multiplier: 1, source: 'api' }], listed: [], unpricedModels: [], logs, balanceRaw: null, accountGroup: 'default' },
    usdPerRawUnit: 1, mappings: {}, observedAt: '2026-12-03T12:00:00.000Z',
  }).prices[0]!;

  it('is none when only the mix of keys changes and each key pays what it paid before', () => {
    // 04:00–08:00: 16 requests on key-A (×0.016), 4 on key-B (×0.03); 08:00–12:00 the other way round.
    const logs: UsageLog[] = [];
    for (let index = 0; index < 20; index++) logs.push(marketLog(index, start + index * 600_000, index < 16 ? 'key-A' : 'key-B', index < 16 ? 0.016 : 0.03));
    for (let index = 0; index < 20; index++) logs.push(marketLog(100 + index, start + 4 * HOUR + index * 600_000, index < 4 ? 'key-A' : 'key-B', index < 4 ? 0.016 : 0.03));
    const price = priced(logs);
    expect(Object.fromEntries(price.byKey!.map(entry => [entry.key, entry.move ?? null]))).toEqual({ 'key-A': null, 'key-B': null });
    expect(price.move).toBeUndefined();
    expect(marketplaceChanges(logs)).toEqual([]);
  });

  it('is the move of the key whose own price moved, recorded with that key, as the page measures it', () => {
    const logs: UsageLog[] = [];
    for (let index = 0; index < 20; index++) logs.push(marketLog(index, start + index * 600_000, index % 2 ? 'key-A' : 'key-B', 0.016));
    for (let index = 0; index < 20; index++) logs.push(marketLog(100 + index, start + 4 * HOUR + index * 600_000, index % 2 ? 'key-A' : 'key-B', index % 2 ? 0.02 : 0.016));
    const price = priced(logs);
    const keyA = price.byKey!.find(entry => entry.key === 'key-A')!;
    expect(keyA.move).toMatchObject({ at: '2026-12-03T08:00:00.000Z', changePct: 25, multiplier: { from: 0.016, to: 0.02, changePct: 25 }, requests: { before: 10, after: 10 } });
    expect(price.byKey!.find(entry => entry.key === 'key-B')!.move).toBeUndefined();
    const [change, ...others] = marketplaceChanges(logs);
    expect(others).toEqual([]);
    expect(change).toMatchObject({ at: keyA.move!.at, model: 'kimi-k3', average: { requests: keyA.move!.requests, multiplier: keyA.move!.multiplier, key: { key: 'key-A', name: 'key-A' } } });
  });
});

describe('cache writes kept for an hour', () => {
  const row = (other: Record<string, unknown>) => ({ success: true, data: { items: [{ id: 1, type: 2, created_at: Date.parse(NEWEST) / 1000, model_name: 'claude-x', quota: 1000, prompt_tokens: 3000, completion_tokens: 100, group: 'default', channel_ratio_usd: 0.016, other: JSON.stringify(other) }] } });
  const market = { marketplace_price_input_micros: 48000, marketplace_price_output_micros: 240000, marketplace_price_cache_read_micros: 4800, marketplace_price_cache_write_micros: 0, marketplace_price_cache_write_1h_micros: 76800, marketplace_price_charge_type: 'per_token' };

  it('are priced from the log at the 1-hour price when it splits a request’s writes, and from the list when it cannot say', () => {
    const [hour] = newApiLogs(row({ ...market, cache_creation_tokens: 2000, cache_creation_tokens_1h: 2000 }), 'a6');
    expect(hour).toMatchObject({ inputTokens: 1000, cacheWriteTokens: 2000, marketplace: { prices: { cacheWrite: 0.0768 } } });
    const [both] = newApiLogs(row({ ...market, marketplace_price_cache_write_micros: 60000, cache_creation_tokens: 2000, cache_creation_tokens_5m: 1000, cache_creation_tokens_1h: 1000 }), 'a6');
    near(both!.marketplace!.prices!.cacheWrite, 0.0684);
    // Half kept 5 minutes, whose price is not set here, or a log that does not split them: not known from the log.
    expect(newApiLogs(row({ ...market, cache_creation_tokens: 2000, cache_creation_tokens_5m: 1000, cache_creation_tokens_1h: 1000 }), 'a6')[0]!.marketplace!.prices!.cacheWrite).toBeUndefined();
    expect(newApiLogs(row({ ...market, cache_creation_tokens: 2000 }), 'a6')[0]!.marketplace!.prices!.cacheWrite).toBeUndefined();
  });

  it('take New API’s 1-hour factor for the 1-hour part', () => {
    const [log] = newApiLogs(row({ model_ratio: 1, completion_ratio: 4, group_ratio: 1, model_price: -1, cache_creation_ratio: 1.25, cache_creation_ratio_1h: 2, cache_creation_tokens: 2000, cache_creation_tokens_5m: 500, cache_creation_tokens_1h: 1500 }), 'p');
    near(log!.ratios!.cacheCreation, (500 * 1.25 + 1500 * 2) / 2000);
    expect(newApiLogs(row({ model_ratio: 1, completion_ratio: 4, group_ratio: 1, model_price: -1, cache_creation_ratio: 1.25, cache_creation_tokens: 2000 }), 'p')[0]!.ratios!.cacheCreation).toBe(1.25);
  });
});

// ---------------------------------------------------------------- Kept as they were read

// The PostgreSQL run needs `node scripts/analytics-test-db.mjs` and TEST_UPSTREAMS_DATABASE_URL (or TEST_ANALYTICS_DATABASE_URL).
const database = process.env.TEST_UPSTREAMS_DATABASE_URL || process.env.TEST_ANALYTICS_DATABASE_URL;
for (const kind of ['memory', 'postgres'] as const) {
  describe.skipIf(kind === 'postgres' && !database)(`a ${kind} store`, () => {
    it('keeps each log’s channel, key and seller price, and each read’s account group', async () => {
      let store: UpstreamStore, root: Pool | undefined, schema: string | undefined;
      if (kind === 'memory') store = new MemoryUpstreamStore();
      else {
        schema = `kr_upstreams_test_${randomUUID().replaceAll('-', '')}`;
        root = new Pool({ connectionString: database!, connectionTimeoutMillis: 3000 });
        await root.query(`CREATE SCHEMA ${schema}`);
        store = new PostgresUpstreamStore(database!, { searchPath: schema });
      }
      try {
        const record: UpstreamRecord = {
          id: 'a6', name: 'a6api', platform: 'newapi', baseUrl: 'https://a6api.example', website: '', icon: null, iconCheckedAt: null, routes: [], routeTests: [], preferredRoute: null,
          errorLogRead: false, auth: { method: 'access_token', userId: '1', tokenHint: '…' },
          funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [{ paid: { amount: 1, currency: 'USD' }, received: 1 }] },
          notes: '', createdAt: NEWEST, lastSync: { status: 'never', at: null, message: null, dataFrom: null }, credentialsRejected: false,
        };
        await store.saveProvider(record, null);
        const sync = read();
        await store.mergeLogs('a6', 'usage', sync.logs, { replaceFrom: '' });
        await store.mergeLogs('a6', 'error', sync.errors!);
        await store.saveSnapshot('a6', { sync: { ...sync, logs: [], errors: undefined }, observedAt: OBSERVED });
        const kept = await store.readLogs('a6', 'usage', { limit: Number.MAX_SAFE_INTEGER });
        expect(kept.find(log => log.id === 'a6:r:req-14')).toEqual(sync.logs.find(log => log.id === 'a6:r:req-14'));
        expect((await store.readLogs('a6', 'error')).find(log => log.id.startsWith('a6:err:r:req-err-0:'))).toMatchObject({ channel: { id: '6165' }, key: { name: 'key-C' } });
        expect((await store.readSnapshot('a6'))!.sync.accountGroup).toBe('default');
        // Prices worked out from what was kept are the ones worked out from the read.
        expect(priceOf(assembled({ ...sync, logs: kept }), 'kimi-k3')).toEqual(priceOf(assembled(sync), 'kimi-k3'));
      } finally {
        await store.close();
        if (root) {
          if (!schema || !/^kr_upstreams_test_[a-f0-9]{32}$/.test(schema)) throw new Error('Unsafe test schema');
          await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
          await root.end();
        }
      }
    }, 30_000);
  });
}
