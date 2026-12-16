// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompareReport, CompareSource, OwnPlatform, UnmatchedModel } from '@kineticrouter/portal-contract/upstreams';
import { compareKey, compareView } from '@kineticrouter/upstream-client';
import { portalApi } from '../lib/api';
import { Compare } from './pages/PricesPage';
import { demoMeta, sampleUpstream } from './test-fixtures';

/**
 * Compare prices with hundreds of providers: each model shows its cheapest
 * few provider groups and what serves it now, “Show all” reads every one of
 * one model, the provider filter reads one provider's groups, and nothing
 * scrolls sideways. Nothing here reaches the network: portalApi answers from
 * the comparison below, cut down by the same engine the server uses.
 */

vi.mock('../lib/api', async importOriginal => ({ ...await importOriginal<object>(), portalApi: vi.fn() }));

const now = new Date().toISOString();
const SONNET = 'anthropic/claude-sonnet-5-5';
const source = (index: number, extra: Partial<CompareSource> = {}): CompareSource => ({
  upstreamId: `p${index}`, upstreamName: `Provider ${index}`, platform: 'newapi', group: 'default', multiplier: 1, model: 'claude-sonnet-5-5', source: 'pricing_api', billing: 'token',
  real: { input: 1 + index / 10, output: 5 + index / 2 }, realBlended: 2 + index / 5, marginPct: null, ...extra,
});
const sources = Array.from({ length: 300 }, (_, index) => source(index));
const unmatched: UnmatchedModel[] = Array.from({ length: 70 }, (_, index) => ({ upstreamId: `p${index % 9}`, upstreamName: `Provider ${index % 9}`, group: 'default', model: `house-${Math.floor(index / 9)}`, vendor: 'unknown' }));
const full: CompareReport = {
  generatedAt: now, readAt: now, blend: { input: 3, output: 1 }, usdPerCny: 7.1, sellingGroup: { id: '11', name: 'claude', multiplier: 1.5 },
  rows: [
    { catalogModelId: SONNET, name: 'Claude Sonnet 5.5', vendor: 'anthropic', lifecycle: 'active', sell: { input: 4.5, output: 22.5 }, sellBlended: 9, sources, cheapest: 0 },
    { catalogModelId: 'anthropic/claude-haiku-5', name: 'Claude Haiku 5', vendor: 'anthropic', lifecycle: 'active', sell: { input: 1.5, output: 7.5 }, sellBlended: 3, sources: sources.slice(0, 3).map(item => ({ ...item, model: 'claude-haiku-5' })), cheapest: 0 },
    // Sold by the selling group, not in the catalog: matched to providers by name (9 Dec 2026).
    { catalogModelId: 'raw:house-sold', name: 'house-sold', vendor: 'unknown', lifecycle: 'active', notInCatalog: true, sell: { input: 1, output: 4 }, sellBlended: 1.75, sources: sources.slice(10, 17).map(item => ({ ...item, model: 'House-Sold' })), cheapest: 0 },
  ],
  unmatched,
};
/** Provider 250 serves Sonnet in claude now, though far from the cheapest. */
const serving = new Map([[SONNET, new Set([compareKey(sources[250]!)])]]);
const own: OwnPlatform = { name: 'kineticRouter', baseUrl: 'https://sub2api.example.test', version: null, syncedAt: now, revenuePerCredit: 0.075, groups: [], accounts: [], providers: [] };

function api(path: string): Promise<unknown> {
  const [route, query = ''] = path.split('?');
  const params = new URLSearchParams(query);
  if (route === '/admin/upstreams/compare') return Promise.resolve(compareView(full, { serving, model: params.get('model'), upstreamId: params.get('provider') }));
  if (route === '/admin/upstreams') return Promise.resolve([sampleUpstream('p250', 'Provider 250'), sampleUpstream('p7', 'Provider 7')]);
  if (route === '/admin/upstreams/meta') return Promise.resolve(demoMeta);
  if (route === '/admin/upstreams/own') return Promise.resolve(own);
  return new Promise(() => undefined);
}

let client: QueryClient, root: Root, host: HTMLDivElement;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
async function show(element: ReactNode, path = '/admin/providers/compare') {
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}>{element}</MemoryRouter></QueryClientProvider>));
  await flush(); await flush();
}
const click = (element: Element) => act(async () => { (element as HTMLElement).click(); });
const button = (text: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === text);
  if (!found) throw new Error(`No button "${text}"`);
  return found;
};
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush(); await flush();
}
const rowOf = (name: string) => [...host.querySelectorAll<HTMLTableRowElement>('.pd-compare tbody tr')].find(row => row.textContent?.includes(name))!;
const offers = (row: Element) => [...row.querySelectorAll<HTMLElement>('.pd-offer')].map(item => item.querySelector('.pd-pg-name')?.textContent);
const reads = () => vi.mocked(portalApi).mock.calls.map(call => call[0]).filter(path => path.startsWith('/admin/upstreams/compare'));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  vi.mocked(portalApi).mockReset().mockImplementation(api as typeof portalApi);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); client.clear(); vi.unstubAllGlobals(); });

describe('Compare prices with hundreds of providers', () => {
  it('shows each model’s 5 cheapest and what serves it now, in one column, with Show all', async () => {
    await show(<Compare onNotice={() => undefined} />);
    expect([...host.querySelectorAll('.pd-compare thead th')].map(cell => cell.textContent)).toEqual(['Model', 'claude earns', 'Lowest 5 + in use', 'Providers']);
    const sonnet = rowOf('Claude Sonnet 5.5');
    expect(offers(sonnet)).toEqual(['Provider 0', 'Provider 1', 'Provider 2', 'Provider 3', 'Provider 4', 'Provider 250']);
    // The cheapest is outlined; what serves it now is marked.
    expect(sonnet.querySelectorAll('.pd-offer')[0]!.className).toContain('pd-cheapest');
    const inUse = sonnet.querySelectorAll('.pd-offer')[5]!;
    expect(inUse.className).toContain('serving');
    expect(inUse.textContent).toContain('In use');
    expect(button('Show all 300')).toBeTruthy();
    // A model with only a few has nothing more to show.
    expect(offers(rowOf('Claude Haiku 5'))).toHaveLength(3);
    expect(rowOf('Claude Haiku 5').querySelector('.pd-show-all')).toBeNull();
    expect(reads()).toEqual(['/admin/upstreams/compare']);
  });

  it('reads every provider group of one model for Show all, as a list with its own search', async () => {
    await show(<Compare onNotice={() => undefined} />);
    await click(button('Show all 300'));
    await flush(); await flush();
    // Sold at the group the page shows.
    expect(reads()).toContain(`/admin/upstreams/compare?group=11&model=${encodeURIComponent(SONNET)}`);
    const list = () => [...document.querySelectorAll('.pd-show-all-table tbody tr')];
    expect(list()).toHaveLength(300);
    expect(list()[0]!.textContent).toContain('Provider 0');
    expect(document.querySelector('.pd-show-all-now')?.textContent).toContain('Provider 250');
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search providers"]')!;
    await type(search, 'provider 25');
    expect(list().map(row => row.querySelector('.pd-pg-name')?.textContent)).toEqual(['Provider 25', 'Provider 250', 'Provider 251', 'Provider 252', 'Provider 253', 'Provider 254', 'Provider 255', 'Provider 256', 'Provider 257', 'Provider 258', 'Provider 259']);
    await act(async () => { search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(search.value).toBe('');
    expect(list()).toHaveLength(300);
    await act(async () => { search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(document.querySelector('.pd-show-all-table')).toBeNull();
  });

  it('shows one provider’s groups when one is chosen, and finds models by name', async () => {
    await show(<Compare onNotice={() => undefined} />);
    await choose(host.querySelector<HTMLSelectElement>('select[aria-label="Provider"]')!, 'p7');
    expect(reads()).toContain('/admin/upstreams/compare?provider=p7');
    expect(host.querySelector('.pd-compare thead')?.textContent).toContain('Provider 7 + in use');
    // Sonnet: Provider 7's group, and what serves it now. Haiku: Provider 7 does not list it.
    expect(offers(rowOf('Claude Sonnet 5.5'))).toEqual(['Provider 7', 'Provider 250']);
    expect(rowOf('Claude Haiku 5')).toBeUndefined();

    await choose(host.querySelector<HTMLSelectElement>('select[aria-label="Provider"]')!, 'all');
    await type(host.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!, 'haiku');
    expect([...host.querySelectorAll('.pd-compare tbody tr')].map(row => row.querySelector('.pd-model')?.textContent)).toEqual(['Claude Haiku 5']);
  });

  it('lists a model the group sells that is not in the catalog, marked so, with Show all by its name key', async () => {
    await show(<Compare onNotice={() => undefined} />);
    const sold = rowOf('house-sold');
    expect(sold.textContent).toContain('Not in your catalog');
    expect(rowOf('Claude Sonnet 5.5').textContent).not.toContain('Not in your catalog');
    expect(offers(sold)).toEqual(['Provider 10', 'Provider 11', 'Provider 12', 'Provider 13', 'Provider 14']);
    expect(host.textContent).toContain('Models outside the catalog appear last, matched by name.');
    await click(sold.querySelector('.pd-show-all')!);
    await flush(); await flush();
    expect(reads()).toContain(`/admin/upstreams/compare?group=11&model=${encodeURIComponent('raw:house-sold')}`);
    expect(document.querySelectorAll('.pd-show-all-table tbody tr')).toHaveLength(7);
  });

  it('lists the models to match that the most providers list, and counts the rest', async () => {
    await show(<Compare onNotice={() => undefined} />);
    const card = host.querySelector('#unmatched')!;
    expect(card.querySelector('h2')?.textContent).toContain('Models to match (8)');
    const first = card.querySelector('tbody tr')!;
    expect(first.textContent).toContain('house-0');
    expect(first.textContent).toContain('Provider 0 · default, Provider 1 · default, Provider 2 · default, Provider 3 · default, Provider 4 · default and 4 more');
  });
});
