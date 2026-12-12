import { describe, expect, it } from 'vitest';
import type { DashboardSettings, GroupModelPrice, Upstream } from '@kineticrouter/portal-contract/upstreams';
import { compareKey, compareReport, compareView, notInCatalogId } from '@kineticrouter/upstream-client';

/*
 * Compare prices lists the models your selling group sells that are not in
 * your catalog (9 Dec 2026): a row each, after the catalog's, matched to the
 * providers' prices by name as My groups matches them. Pure engine, no network.
 */

const settings: DashboardSettings = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
const price = (upstreamId: string, group: string, model: string, input: number, catalogModelId: string | null = null): GroupModelPrice => ({
  upstreamId, group, model, vendor: 'openai', catalogModelId, billing: 'token',
  listed: { input, output: input * 4 }, real: { input, output: input * 4 }, source: 'pricing_api', observedAt: '2026-12-09T00:00:00.000Z',
});
const upstream = (id: string, name: string) => ({ id, name, platform: 'sub2api' } as Upstream);
const report = (notInCatalog?: Map<string, { name: string; sell: { input: number; output: number } }>) => compareReport({
  upstreams: [
    { upstream: upstream('apikl', 'apikl'), prices: [price('apikl', 'GPT-Pro', 'GPT-6.2-Sol', 0.5), price('apikl', 'GPT-Pro', 'gpt-6-luna', 0.1, 'openai/gpt-6-luna'), price('apikl', 'GPT-Pro', 'mystery-model', 1)], multipliers: new Map([['GPT-Pro', 0.1]]) },
    { upstream: upstream('a6api', 'a6api'), prices: [price('a6api', 'default', 'openai/gpt-6.2-sol', 0.2)], multipliers: new Map([['default', 1]]) },
  ],
  settings, now: new Date('2026-12-09T00:00:00.000Z'),
  selling: { id: '2', name: 'OpenAI', multiplier: 1.35, revenue: new Map([['openai/gpt-6-luna', { input: 1, output: 4 }]]), ...(notInCatalog ? { notInCatalog } : {}) },
});
const sold = () => new Map([['gpt-6-2-sol', { name: 'gpt-6.2-sol', sell: { input: 2, output: 8 } }]]);

describe('Compare prices: models the selling group sells that are not in the catalog', () => {
  it('gives each a row after the catalog’s, with the providers’ prices of the same name, cheapest first, and a margin', () => {
    const full = report(sold());
    const row = full.rows.at(-1)!;
    expect(row).toMatchObject({ catalogModelId: 'raw:gpt-6-2-sol', name: 'gpt-6.2-sol', vendor: 'openai', lifecycle: 'active', notInCatalog: true, sell: { input: 2, output: 8 }, sellBlended: 3.5, cheapest: 0 });
    // Named with a vendor prefix or in other letters, it is the same model.
    expect(row.sources.map(source => [source.upstreamId, source.model])).toEqual([['a6api', 'openai/gpt-6.2-sol'], ['apikl', 'GPT-6.2-Sol']]);
    expect(row.sources[0]!.realBlended).toBeCloseTo(0.35, 9);
    expect(row.sources[0]!.marginPct).toBeCloseTo(90, 6);
    expect(row.sources[1]!.marginPct).toBeCloseTo(75, 6);
    // Catalog models keep their rows; only a name nobody sells stays among the names not in the catalog.
    expect(full.rows.find(item => item.catalogModelId === 'openai/gpt-6-luna')!.sources).toHaveLength(1);
    expect(full.rows.filter(item => item.notInCatalog)).toHaveLength(1);
    expect(full.unmatched.map(item => item.model)).toEqual(['mystery-model']);
    expect(notInCatalogId('GPT-6.2-Sol')).toBe(row.catalogModelId);
  });

  it('without such models, or with no selling group, every name not in the catalog is listed by name as before', () => {
    const none = report();
    expect(none.rows.some(item => item.notInCatalog)).toBe(false);
    expect(none.unmatched.map(item => item.model).sort()).toEqual(['GPT-6.2-Sol', 'mystery-model', 'openai/gpt-6.2-sol']);
    const unsold = compareReport({ upstreams: [{ upstream: upstream('apikl', 'apikl'), prices: [price('apikl', 'GPT-Pro', 'gpt-6.2-sol', 0.5)], multipliers: new Map() }], settings, selling: null });
    expect(unsold.rows.some(item => item.notInCatalog)).toBe(false);
    expect(unsold.unmatched.map(item => item.model)).toEqual(['gpt-6.2-sol']);
  });

  it('Show all and what serves it now work on its row as on a catalog model’s', () => {
    const full = report(sold());
    const id = notInCatalogId('gpt-6.2-sol');
    const one = compareView(full, { model: id });
    expect(one.rows.map(row => [row.catalogModelId, row.total, row.priced, row.notInCatalog])).toEqual([[id, 2, 2, true]]);
    const serving = compareView(full, { serving: new Map([[id, new Set([compareKey({ upstreamId: 'apikl', group: 'GPT-Pro' })])]]) });
    expect(serving.rows.find(row => row.catalogModelId === id)!.sources.filter(source => source.serving).map(source => source.upstreamId)).toEqual(['apikl']);
  });
});
