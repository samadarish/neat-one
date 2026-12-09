import { describe, expect, it } from 'vitest';
import { COMPARE_SHOWN, UNMATCHED_OFFERS_SHOWN, UNMATCHED_SHOWN, type CompareReport, type CompareSource, type UnmatchedModel } from '@kineticrouter/portal-contract/upstreams';
import { compareKey, compareView } from '@kineticrouter/upstream-client';

/*
 * Compare prices as the page gets it (GET …/compare, CompareView): bounded
 * however many providers there are. Each model keeps its cheapest few
 * provider groups and those serving the selling group now; one provider's
 * groups, or every one of one model, on demand. Pure engine, no network.
 */

const MODEL = 'anthropic/claude-sonnet-5-5';
let next = 0;
const source = (upstreamId: string, realBlended: number | null, extra: Partial<CompareSource> = {}): CompareSource => ({
  upstreamId, upstreamName: `P ${upstreamId}`, platform: 'newapi', group: extra.group ?? `g${++next}`, multiplier: 1, model: 'claude-sonnet-5-5', source: 'pricing_api', billing: 'token',
  real: realBlended === null ? {} : { input: realBlended, output: realBlended * 5 }, realBlended, marginPct: null, ...extra,
});
/** The full comparison as compareReport sorts it: not served last, then cheapest blended first. */
const report = (sources: CompareSource[], unmatched: UnmatchedModel[] = []): CompareReport => {
  const sorted = [...sources].sort((left, right) => Number(Boolean(left.notServed)) - Number(Boolean(right.notServed)) || (left.realBlended ?? Infinity) - (right.realBlended ?? Infinity));
  return {
    generatedAt: '2026-12-08T00:00:00.000Z', blend: { input: 3, output: 1 }, usdPerCny: 7.1, sellingGroup: { id: '11', name: 'claude', multiplier: 1.5 },
    rows: [
      { catalogModelId: MODEL, name: 'Claude Sonnet 5.5', vendor: 'anthropic', lifecycle: 'active', sell: { input: 4.5, output: 22.5 }, sellBlended: 9, sources: sorted, cheapest: sorted[0]?.realBlended != null ? 0 : null },
      { catalogModelId: 'openai/gpt-5', name: 'GPT-5', vendor: 'openai', lifecycle: 'active', sell: null, sellBlended: null, sources: [], cheapest: null },
    ],
    unmatched,
  };
};
const many = (count: number) => Array.from({ length: count }, (_, index) => source(`p${index}`, 10 + index));

describe('Compare prices for hundreds of providers', () => {
  it('keeps each model’s cheapest few, cheapest first, and counts them all', () => {
    const view = compareView(report(many(300)));
    const row = view.rows[0]!;
    expect(view.filter).toEqual({ model: null, upstreamId: null, shown: COMPARE_SHOWN });
    expect(row.sources.map(item => item.realBlended)).toEqual([10, 11, 12, 13, 14]);
    expect(row).toMatchObject({ total: 300, priced: 300, cheapest: 0 });
    // A model nobody lists keeps its place, with nothing in it.
    expect(view.rows[1]).toMatchObject({ total: 0, priced: 0, sources: [], cheapest: null });
  });

  it('always shows what serves the model in the selling group now, however dear', () => {
    const sources = many(300);
    const dear = sources[250]!;
    const view = compareView(report(sources), { serving: new Map([[MODEL, new Set([compareKey(dear)])]]) });
    const row = view.rows[0]!;
    expect(row.sources).toHaveLength(COMPARE_SHOWN + 1);
    expect(row.sources.at(-1)).toMatchObject({ upstreamId: dear.upstreamId, group: dear.group, serving: true });
    expect(row.sources.filter(item => item.serving)).toHaveLength(1);
  });

  it('ranks per-token prices, then per-call prices, then unknown prices and those not served, never comparing $ per call with $ per 1M tokens', () => {
    const notServed = source('n', 1, { notServed: { at: '2026-12-01T00:00:00.000Z', message: 'No such model' } });
    const unknown = source('u', null, { source: 'missing' });
    const perCall = source('c', null, { billing: 'per_request', real: { perRequest: 0.02 } });
    const view = compareView(report([notServed, unknown, perCall, source('a', 3), source('b', 2)]));
    expect(view.rows[0]!.sources.map(item => item.upstreamId)).toEqual(['b', 'a', 'c', 'u', 'n']);
    // The outline stays on the lowest blended cost.
    const row = view.rows[0]!;
    expect(row.sources[row.cheapest!]!.upstreamId).toBe('b');
    expect(row.priced).toBe(3);
  });

  it('keeps the cheapest per-token price in the cheapest few, however many groups price the model per call', () => {
    const perCall = Array.from({ length: 8 }, (_, index) => source(`call${index}`, null, { billing: 'per_request', real: { perRequest: 0.01 + index / 1000 } }));
    const view = compareView(report([...perCall, source('dear', 3), source('cheap', 1)]));
    const row = view.rows[0]!;
    expect(row.sources).toHaveLength(COMPARE_SHOWN);
    expect(row.sources.slice(0, 2).map(item => item.upstreamId)).toEqual(['cheap', 'dear']);
    expect(row.sources[row.cheapest!]!.upstreamId).toBe('cheap');
    expect(row.sources.slice(2).map(item => item.upstreamId)).toEqual(['call0', 'call1', 'call2']);
  });

  it('shows one provider’s groups instead, with what serves it now, and no outline when the cheapest is elsewhere', () => {
    const sources = [...many(50), source('pine', 40, { group: 'pro' }), source('pine', 45, { group: 'vip' })];
    const serving = new Map([[MODEL, new Set([compareKey(sources[3]!)])]]);
    const view = compareView(report(sources), { upstreamId: 'pine', serving });
    const row = view.rows[0]!;
    expect(view.filter.upstreamId).toBe('pine');
    expect(row.sources.map(item => `${item.upstreamId}/${item.group}`)).toEqual([`p3/${sources[3]!.group}`, 'pine/pro', 'pine/vip']);
    expect(row.cheapest).toBeNull();
    expect(row.total).toBe(52);
  });

  it('lists every provider group of one model on demand (“Show all”)', () => {
    const view = compareView(report(many(300)), { model: MODEL });
    expect(view.rows).toHaveLength(1);
    expect(view.rows[0]!.sources).toHaveLength(300);
    expect(view.rows[0]!.cheapest).toBe(0);
    expect(compareView(report(many(3)), { model: 'nobody/none' }).rows).toEqual([]);
  });

  it('bounds the models not in the catalog, most listed first, and counts them all', () => {
    const unmatched: UnmatchedModel[] = [];
    for (let model = 0; model < UNMATCHED_SHOWN + 30; model++) {
      const listedBy = model === 7 ? 40 : 1;
      for (let index = 0; index < listedBy; index++) unmatched.push({ upstreamId: `p${index}`, upstreamName: `P ${index}`, group: 'default', model: `House-${model}`, vendor: 'unknown' });
    }
    // The same name in another case is the same model.
    unmatched.push({ upstreamId: 'x', upstreamName: 'X', group: 'default', model: 'house-7', vendor: 'unknown' });
    const view = compareView(report([], unmatched));
    expect(view.unmatchedTotal).toBe(UNMATCHED_SHOWN + 30);
    expect(view.unmatched).toHaveLength(UNMATCHED_SHOWN);
    expect(view.unmatched[0]).toMatchObject({ model: 'House-7', offeredByTotal: 41 });
    expect(view.unmatched[0]!.offeredBy).toHaveLength(UNMATCHED_OFFERS_SHOWN);
  });

  it('still lists every price the logs disagree with, and every marketplace, whatever it shows', () => {
    const sources = many(300);
    sources[200] = { ...sources[200]!, logCheckPct: 12 };
    sources[201] = { ...sources[201]!, logCheckPct: null };
    sources[202] = { ...sources[202]!, upstreamId: 'market', marketplace: true };
    const offList: UnmatchedModel = { upstreamId: 'p9', upstreamName: 'P p9', group: 'default', model: 'house-1', vendor: 'unknown', logCheckPct: -6 };
    const view = compareView(report(sources, [offList]));
    expect(view.rows[0]!.sources).toHaveLength(COMPARE_SHOWN);
    expect(view.charged).toEqual([
      { upstreamId: 'p200', upstreamName: 'P p200', group: sources[200]!.group, model: 'claude-sonnet-5-5', logCheckPct: 12 },
      { upstreamId: 'p201', upstreamName: 'P p201', group: sources[201]!.group, model: 'claude-sonnet-5-5', logCheckPct: null },
      { upstreamId: 'p9', upstreamName: 'P p9', group: 'default', model: 'house-1', logCheckPct: -6 },
    ]);
    expect(view.marketplaces).toEqual(['market']);
  });

  it('stays small: a few kilobytes at 300 provider groups per model, where the full comparison is far larger', () => {
    const full = report(many(300));
    const size = JSON.stringify(compareView(full)).length;
    expect(size).toBeLessThan(JSON.stringify(full).length / 20);
    expect(size).toBeLessThan(5 * 1024);
  });
});
