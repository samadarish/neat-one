// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChannelShare, CompareSource, CompareView, GroupModelPrice, KeyPrice, LogPage, MarginReport, OwnAccount, OwnPlatform, PriceChange, PriceMove, Realised, Upstream, UpstreamDetail,
} from '@kineticrouter/portal-contract/upstreams';
import { compareView } from '@kineticrouter/upstream-client';
import { portalApi } from '../lib/api';
import { ProvidersLayout } from './pages/ProvidersLayout';
import { ProvidersPage } from './pages/ProvidersPage';
import { ProviderDetailPage } from './pages/ProviderDetailPage';
import { SourceBadge } from './components/ProviderUi';
import { ChangesTable } from './components/ChangesTable';
import { PaidLine } from './components/PaidPrices';
import { changeItems, chargedItems, marketplaceIds, moveItems, priceSuspects, pricedPairs } from './lib/attention';
import { dateTime } from './lib/format';
import { sellerTitle, shower } from './lib/paid';
import { demoMeta, sampleUpstream } from './test-fixtures';

/**
 * Marketplace providers (a6api) and real 4-hour costs on the console: the
 * price cell's "paid ×" line and its hover, the window badge, the channels
 * dialog, "Listed only" marking, each upstream account's key, and the
 * 4-hour moves on Needs attention. Nothing here reaches the network:
 * portalApi answers from the data below.
 */

const mocks = vi.hoisted(() => ({ auth: { user: { id: '7', role: 'admin', status: 'active' }, upstreamsEnabled: true } }));
vi.mock('../lib/api', async importOriginal => ({ ...await importOriginal<object>(), portalApi: vi.fn() }));
vi.mock('../lib/auth', () => ({ useAuth: () => mocks.auth }));

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const now = minutesAgo(0);
const id = 'a6api';

// a6api: $1 of balance costs $1, so raw panel prices are the real cost.
const upstream: Upstream = { ...sampleUpstream(id, 'a6api'), usdPerUnit: 1, usdPerRawUnit: 1, funding: { unit: 'USD', unitsPerRawUnit: 1, purchases: [{ paid: { amount: 50, currency: 'USD' }, received: 50 }], basis: 'average' } };

const channel = (channelId: string, multiplier: number, requests: number, requestShare: number, spendShare: number): ChannelShare => ({
  id: channelId, name: null, multiplier, prices: { input: 3 * multiplier, output: 15 * multiplier, cacheRead: 0.3 * multiplier }, requests, requestShare, spendShare, lastAt: minutesAgo(5),
});
const keyPrice = (key: string, name: string, multiplier: number, move?: PriceMove): KeyPrice => ({
  key, name, prices: { input: 3 * multiplier, output: 15 * multiplier }, real: { input: 3 * multiplier, output: 15 * multiplier }, requests: 60, lastAt: minutesAgo(5), stale: false,
  seller: { average: multiplier, min: multiplier / 2, max: multiplier * 1.5 }, ...(move ? { move } : {}),
});
const move: PriceMove = { at: minutesAgo(240), from: { input: 0.048, output: 0.24 }, to: { input: 0.0552, output: 0.276 }, changePct: 15, multiplier: { from: 0.016, to: 0.0184, changePct: 15 }, requests: { before: 40, after: 127 } };

/** kimi-k3 on channel 5760 and three others: ×0.016 of the official $3 / $15, paid by two keys. */
const kimi: GroupModelPrice = {
  upstreamId: id, group: 'default', model: 'kimi-k3', vendor: 'moonshot', catalogModelId: null, billing: 'token',
  listed: { input: 1, output: 2 }, real: { input: 0.048, output: 0.24, cacheRead: 0.0048 }, source: 'pricing_api', observedAt: now,
  logCheck: { samples: 127, diffPct: -95.2 },
  charged: { prices: { input: 0.048, output: 0.24, cacheRead: 0.0048 }, diffPct: -95.2, method: 'log_ratios', scaled: [], samples: 127, maxErrorPct: 0, logIds: [] },
  window: { from: minutesAgo(230), to: minutesAgo(5), requests: 127, stale: false, method: 'average' },
  seller: {
    average: 0.016, min: 0.004, max: 0.024, official: { input: 3, output: 15 }, officialFrom: 'logs', requests: 127,
    channels: [channel('5760', 0.016, 80, 63, 55.2), channel('7405', 0.024, 30, 23.6, 34.1), channel('7710', 0.004, 12, 9.4, 3.1), channel('8001', 0.02, 5, 3.9, 7.6)],
  },
  byKey: [keyPrice('41', 'key-A', 0.016), keyPrice('42', 'key-B', 0.02)],
};
/** A model nobody has requested yet: the marketplace's list is a placeholder, so no cost. */
const unpaid: GroupModelPrice = {
  upstreamId: id, group: 'default', model: 'glm-6', vendor: 'zhipu', catalogModelId: null, billing: 'token',
  listed: { input: 1, output: 2 }, real: null, source: 'pricing_api', observedAt: now, listedOnly: true,
};
const detail: UpstreamDetail = {
  upstream, platformVersion: 'v0.9.2', endpoints: [],
  groups: [{ upstreamId: id, name: 'default', description: 'Marketplace', multiplier: 1, source: 'api', modelCount: 2 }],
  prices: [unpaid, kimi],
};

const realised: Realised = { requests: 0, revenue: 0, cost: 0, profit: 0, marginPct: null, unknownCostRequests: 0, unknownCostRevenue: 0 };
const margins: MarginReport = { generatedAt: now, readAt: now, days: 7, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, revenuePerCredit: 0.075, blend: { input: 3, output: 1 }, total: realised, groups: [], unmatchedAccounts: [] };
const account: OwnAccount = {
  id: '101', name: 'a6-main', platform: 'anthropic', type: 'apikey', baseUrl: 'https://a6api.example.test', groupIds: [], status: 'active', costMultiplier: null, requests: 90,
  match: { upstreamId: id, upstreamName: 'a6api', group: 'default', groupSource: 'single_group', reason: 'Only group', via: 'address', route: null },
  key: { key: '41', name: 'key-A', source: 'auto', matched: 9, total: 10, at: minutesAgo(3) },
};
const own: OwnPlatform = {
  name: 'kineticRouter', baseUrl: 'https://sub2api.example.test', version: null, syncedAt: now, revenuePerCredit: 0.075, groups: [], accounts: [account],
  providers: [{ upstreamId: id, upstreamName: 'a6api', groups: [{ name: 'default', multiplier: 1 }], keys: [
    { key: '41', name: 'key-A', requests: 60, lastAt: minutesAgo(5), models: ['kimi-k3'] },
    { key: '42', name: 'key-B', requests: 67, lastAt: minutesAgo(9), models: ['kimi-k3'] },
  ] }],
};
const source = (upstreamId: string, logCheckPct: number): CompareSource => ({
  upstreamId, upstreamName: upstreamId === id ? 'a6api' : 'Cobalt Hub', platform: 'newapi', group: 'default', multiplier: 1, model: 'kimi-k3', source: 'pricing_api', billing: 'token',
  real: { input: 0.048, output: 0.24 }, realBlended: 0.096, marginPct: 90, logCheckPct,
});
/** Compare prices' reply (CompareView), made from the full comparison as the server makes it. */
const compare = (sources: CompareSource[]): CompareView => compareView({
  generatedAt: now, readAt: now, blend: { input: 3, output: 1 }, usdPerCny: 7.1, sellingGroup: null, unmatched: [],
  rows: [{ catalogModelId: 'moonshot/kimi-k3', name: 'Kimi K3', vendor: 'moonshot', lifecycle: 'active', sell: null, sellBlended: null, cheapest: 0, sources }],
});
/** A marketplace change: the 4-hour average of kimi-k3 moved by 15%. */
const averageChange = (at: string, upstreamId = id): PriceChange => ({
  id: `avg-${upstreamId}-${at}`, upstreamId, upstreamName: upstreamId === id ? 'a6api' : 'Lumen Market', at, group: 'default', model: 'kimi-k3',
  change: { kind: 'price', from: { input: 0.048, output: 0.24 }, to: { input: 0.0552, output: 0.276 }, unit: 'USD' }, changePct: 15,
  evidence: ['logs'], silent: false, affects: [{ groupId: '11', groupName: 'claude', share: 100 }],
  note: 'Average of what requests paid: 40 from 08:00, 127 from 12:00 (UTC, 4 hours each).',
  average: { requests: { before: 40, after: 127 }, multiplier: { from: 0.016, to: 0.0184, changePct: 15 } },
});

type Answer = unknown | ((init?: RequestInit) => unknown);
/**
 * portalApi from the answers given; anything else stays loading, or with
 * `otherwise: 'fail'` fails, so that a change, which reads every dashboard
 * query again before it says it is done, can finish.
 */
function api(answers: Record<string, Answer>, otherwise: 'wait' | 'fail' = 'wait') {
  return async (path: string, init?: RequestInit): Promise<unknown> => {
    if (!(path in answers)) return otherwise === 'fail' ? Promise.reject(new Error('Not read in this test.')) : new Promise(() => undefined);
    const answer = answers[path];
    return typeof answer === 'function' ? (answer as (init?: RequestInit) => unknown)(init) : answer;
  };
}
const base = { '/admin/upstreams/own?view=overview': own, '/admin/upstreams/margins?view=overview': margins, '/admin/upstreams/own/log?view=overview': [], '/admin/upstreams/meta': demoMeta, '/admin/upstreams': [upstream], [`/admin/upstreams/${id}`]: detail, '/admin/upstreams/own': own, '/admin/upstreams/margins': margins };

let client: QueryClient, root: Root, host: HTMLDivElement;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
async function show(element: ReactNode, path = '/') {
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}>{element}</MemoryRouter></QueryClientProvider>));
  await flush(); await flush();
}
async function page(path: string) {
  await show(<Routes>
    <Route path="/admin/providers" element={<ProvidersLayout />}>
      <Route index element={<ProvidersPage view="overview" />} />
      <Route path="accounts" element={<ProvidersPage view="accounts" />} />
      <Route path=":id" element={<ProviderDetailPage />} />
    </Route>
  </Routes>, path);
}
const click = (element: Element) => act(async () => { (element as HTMLElement).click(); });
const button = (text: string, scope: ParentNode = host) => {
  const found = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === text);
  if (!found) throw new Error(`No button "${text}"`);
  return found;
};
async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  vi.mocked(portalApi).mockReset().mockImplementation(api(base));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); client.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('a marketplace price on Groups & prices', () => {
  it('shows what requests paid, with the seller multiplier under it and the group multiplier unchanged', async () => {
    await page(`/admin/providers/${id}`);
    const summary = host.querySelector('.pd-group-summary')!;
    expect(summary.querySelector('.pd-group')?.textContent).toBe('default');
    expect(summary.querySelector('.pd-group-mult')?.textContent).toBe('×1');

    const row = [...host.querySelectorAll<HTMLTableRowElement>('.pd-group-models tbody tr')].find(item => item.textContent?.includes('kimi-k3'))!;
    expect(row.className).toContain('pd-has-paid');
    // One small cell: input and output, then the cache's read and write.
    const price = row.querySelectorAll('td')[1]!;
    expect([...price.querySelectorAll('.mono')].map(cell => cell.textContent).slice(0, 3)).toEqual(['$0.048', '$0.24', '$0.0048']);
    // The placeholder list is not offered on hover: it is not what anyone pays.
    expect(price.getAttribute('title')).toBeNull();
    expect(price.querySelectorAll('[title]')).toHaveLength(0);
    expect(row.querySelector('.pd-source')?.textContent).toBe(' From your logs · last 4h');

    const line = row.nextElementSibling!;
    expect(line.className).toContain('pd-paid-row');
    const paid = line.querySelector<HTMLButtonElement>('.pd-paid-button')!;
    expect(paid.textContent).toBe('paid ×0.016 (×0.004 – ×0.024)');
    expect(paid.title).toBe('Average of the last 4 hours, 127 requests on 4 channels. Official price $3.00 / $15.00. Group multiplier ×1.');
    expect(line.querySelector('.pd-paid-keys')?.textContent).toBe('2 keys');
    expect(host.querySelector('.pd-table-hint')?.textContent).toContain('Select “paid ×” to see each channel’s multiplier against the official price');
  });

  it('opens the channels that served it, and what each key paid', async () => {
    await page(`/admin/providers/${id}`);
    await click(host.querySelector('.pd-paid-button')!);
    const dialog = host.ownerDocument.querySelector<HTMLElement>('.pd-paid-detail')!;
    expect(dialog).not.toBeNull();
    expect([...dialog.querySelectorAll('.pd-channels thead th')].map(cell => cell.textContent)).toEqual(['Channel', 'Price in / out', 'Multiplier', 'Share of requests', 'Share of spend', 'Last request']);
    const rows = [...dialog.querySelectorAll('.pd-channels tbody tr')].map(line => [...line.querySelectorAll('td')].slice(0, 5).map(cell => cell.textContent));
    expect(rows).toEqual([
      ['Channel 5760', '$0.048 / $0.24', '×0.016', '63%', '55.2%'],
      ['Channel 7405', '$0.072 / $0.36', '×0.024', '23.6%', '34.1%'],
      ['Channel 7710', '$0.012 / $0.06', '×0.004', '9.4%', '3.1%'],
      ['Channel 8001', '$0.06 / $0.30', '×0.02', '3.9%', '7.6%'],
    ]);
    const facts = dialog.querySelector('.pd-derivation-facts')!.textContent;
    expect(facts).toContain('Average multiplier×0.016');
    expect(facts).toContain('Official price (per 1M)$3.00 / $15.00');
    expect(facts).toContain('Group multiplier×1');
    const keys = [...dialog.querySelectorAll('.pd-keys tbody tr')].map(line => line.querySelector('td')?.textContent);
    expect(keys).toEqual(['key-A', 'key-B']);
  });

  it('says “as of” the newest request when it is more than 4 hours old', async () => {
    const window = { from: minutesAgo(600), to: minutesAgo(400), requests: 9, stale: true, method: 'average' as const };
    await show(<SourceBadge price={{ ...kimi, window }} />);
    expect(host.querySelector('.pd-source')?.textContent).toBe(` From your logs · as of ${dateTime(window.to)}`);
    expect(host.querySelector<HTMLElement>('.pd-source')!.title).toContain(`Average of the 4 hours to ${dateTime(window.to)}, 9 requests`);
    // A charged price on any other panel keeps its own words, and gets the date under them.
    await show(<SourceBadge price={{ ...kimi, seller: undefined, charged: { ...kimi.charged!, diffPct: 6 }, window }} />);
    expect(host.querySelector('.pd-source')?.textContent).toBe(' Charged +6.0% vs list');
    expect(host.querySelector('.pd-source-asof')?.textContent).toBe(`as of ${dateTime(window.to)}`);
  });

  it('says “since” the oldest request when the 4 hours held too few and the average reached further back', async () => {
    const window = { from: minutesAgo(8 * 60), to: minutesAgo(10), requests: 7, stale: false, method: 'average' as const };
    await show(<SourceBadge price={{ ...kimi, window }} />);
    expect(host.querySelector('.pd-source')?.textContent).toBe(` From your logs · since ${dateTime(window.from)}`);
    // The hover's channel count is a sentence of its own after the window's clause.
    expect(sellerTitle({ ...kimi, window }, 1, shower('USD', 1))).toBe(`Average of 7 requests from ${dateTime(window.from)} to ${dateTime(window.to)}, since the last 4 hours held too few. Served by 4 channels. Official price $3.00 / $15.00. Group multiplier ×1.`);
    expect(sellerTitle({ ...kimi, window: { ...kimi.window!, leftOut: 1 } }, 1, shower('USD', 1))).toBe('Average of the last 4 hours, 127 requests (1 left out: their own price did not explain their charge). Served by 4 channels. Official price $3.00 / $15.00. Group multiplier ×1.');
  });

  it('shows no seller multiplier beside “No requests yet”', async () => {
    await show(<PaidLine price={{ ...unpaid, seller: kimi.seller }} groupMultiplier={1} showListed={shower('USD', 1)} onOpen={() => undefined} />);
    expect(host.textContent).toBe('');
  });

  it('marks a key’s move under the model’s name when the whole price has none', async () => {
    const cut: PriceMove = { ...move, to: { input: 0.04, output: 0.2 }, changePct: -16.7, multiplier: { from: 0.016, to: 0.0133, changePct: -16.7 } };
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...base, [`/admin/upstreams/${id}`]: { ...detail, prices: [unpaid, { ...kimi, byKey: [keyPrice('41', 'key-A', 0.016), keyPrice('42', 'key-B', 0.02, cut)] }] } }));
    await page(`/admin/providers/${id}`);
    const mark = host.querySelector<HTMLElement>('.pd-group-models .pd-was.down')!;
    expect(mark.textContent).toBe('4h average −16.7% · key-B');
    expect(mark.title).toMatch(/^key-B: The 4 hours from /);
  });
});

describe('a price no request has confirmed', () => {
  it('is “Listed only, not confirmed” where it is used, and “No requests yet” on a marketplace, where it is not', async () => {
    await show(<SourceBadge price={{ source: 'pricing_api', listedOnly: true, real: { input: 3, output: 15 } }} />);
    const listed = host.querySelector<HTMLElement>('.pd-source')!;
    expect(listed.textContent).toBe(' Listed only, not confirmed');
    expect(listed.className).toContain('pd-source-neutral');
    expect(listed.title).toContain('Costs use it as listed.');

    await show(<SourceBadge price={{ source: 'pricing_api', listedOnly: true, real: null }} />);
    const none = host.querySelector<HTMLElement>('.pd-source')!;
    expect(none.textContent).toBe(' No requests yet');
    expect(none.className).toContain('pd-source-warning');
    expect(none.title).toContain('its price list is a placeholder');
  });

  it('shows no cost for a marketplace model nobody has requested, and can list only those', async () => {
    await page(`/admin/providers/${id}`);
    const row = [...host.querySelectorAll<HTMLTableRowElement>('.pd-group-models tbody tr')].find(item => item.textContent?.includes('glm-6'))!;
    expect([...row.querySelectorAll('td')].slice(1, 5).map(cell => cell.textContent)).toEqual(['—', '—', '—', '—']);
    expect(row.querySelectorAll('td')[1]!.getAttribute('title')).toBe('No requests yet: the price list here is a placeholder');
    expect(row.querySelector('.pd-source')?.textContent).toBe(' No requests yet');
    expect(row.className).not.toContain('pd-has-paid');
    const filter = host.querySelector<HTMLSelectElement>('select[aria-label="Show"]')!;
    expect([...filter.options].map(option => option.textContent)).toContain('Listed only, not confirmed (1)');
    await choose(filter, 'unconfirmed');
    expect([...host.querySelectorAll('.pd-by-model tbody tr, .pd-group-models tbody tr')].map(line => line.querySelector('.mono')?.textContent).filter(Boolean)).toEqual(['glm-6']);
  });
});

describe('Sync & logs on a marketplace', () => {
  it('shows each request’s channel, key and seller multiplier in the cells it already has', async () => {
    const logs: LogPage = { total: 1, items: [{
      id: 'l1', upstreamId: id, at: minutesAgo(5), group: 'default', model: 'kimi-k3', inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0.000096,
      channel: { id: '5760', name: 'Channel ID 5760' }, key: { id: '41', name: 'key-A' }, marketplace: { multiplier: 0.016, officialInput: 3, prices: { input: 0.048, output: 0.24 } },
    }] };
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...base, [`/admin/upstreams/${id}/logs`]: logs }));
    await page(`/admin/providers/${id}?tab=logs`);
    const cells = [...host.querySelectorAll('.pd-stack .data-table tbody tr td')];
    expect(cells[1]?.textContent).toBe('defaultChannel ID 5760');
    expect(cells[2]?.textContent).toBe('kimi-k3key-A');
    expect(cells[7]?.textContent).toContain('seller ×0.016');
    expect(host.querySelectorAll('.pd-stack .data-table thead th')).toHaveLength(10);
  });
});

describe('the key each upstream account uses', () => {
  const putKey = vi.fn((init?: RequestInit) => { void init; return own; });

  it('says which key was matched automatically, and saves a key chosen by hand', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...base, '/admin/upstreams/own/accounts/101/key': putKey }, 'fail'));
    await page('/admin/providers/accounts');
    const line = host.querySelector<HTMLElement>('.pd-account-key')!;
    expect(line.textContent).toBe('key-A · matched automaticallyChange');
    expect(line.querySelector('b')?.title).toContain('9 of this account’s 10 requests found in both logs used this key');
    expect(host.querySelector('.pd-accounts thead')?.textContent).toContain('Provider groupand the key it uses');

    await click(button('Change', line));
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Provider key for a6-main"]')!;
    expect([...select.options].map(option => option.textContent)).toEqual(['Match automatically', 'key-A · 60 requests, 5 min ago', 'key-B · 67 requests, 9 min ago']);
    expect(button('Save', select.parentElement!).disabled).toBe(true);
    await choose(select, '42');
    await click(button('Save', select.parentElement!));
    await flush();
    expect(putKey).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(putKey.mock.calls[0]![0]!.body))).toEqual({ upstreamId: id, key: '42' });
    expect(vi.mocked(portalApi)).toHaveBeenCalledWith('/admin/upstreams/own/accounts/101/key', expect.objectContaining({ method: 'PUT' }));
    expect(host.textContent).toContain('a6-main uses key-B. Its costs use that key’s prices.');
    expect(host.querySelector('select[aria-label="Provider key for a6-main"]')).toBeNull();
  });

  it('says a key was set by you, and hands the choice back to the automatic match', async () => {
    putKey.mockClear();
    const manual = { ...own, accounts: [{ ...account, key: { key: '42', name: 'key-B', source: 'manual' as const, matched: 0, total: 0, at: minutesAgo(60) } }] };
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...base, '/admin/upstreams/own': manual, '/admin/upstreams/own/accounts/101/key': putKey }, 'fail'));
    await page('/admin/providers/accounts');
    const line = host.querySelector<HTMLElement>('.pd-account-key')!;
    expect(line.textContent).toBe('key-B · set by youChange');
    await click(button('Change', line));
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Provider key for a6-main"]')!;
    expect(select.value).toBe('42');
    await choose(select, '');
    await click(button('Save', select.parentElement!));
    await flush();
    expect(JSON.parse(String(putKey.mock.calls[0]![0]!.body))).toEqual({ upstreamId: id, key: null });
  });

  it('offers a choice when no key is matched yet, and shows nothing for a provider whose logs name no keys', async () => {
    const unknown = { ...account, key: null };
    const silent = { ...account, id: '102', name: 'other', match: { ...account.match, upstreamId: 'cobalt', upstreamName: 'Cobalt Hub' }, key: null };
    const platform = { ...own, accounts: [unknown, silent], providers: [...own.providers, { upstreamId: 'cobalt', upstreamName: 'Cobalt Hub', groups: [{ name: 'default', multiplier: 1 }], keys: [] }] };
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...base, '/admin/upstreams/own': platform }));
    await page('/admin/providers/accounts');
    const lines = [...host.querySelectorAll<HTMLElement>('.pd-account-key')];
    expect(lines.map(line => line.textContent)).toEqual(['Key not known yetChoose']);
    expect(lines[0]!.querySelector('span')?.title).toContain('Until then its costs use the group’s prices.');
  });
});

describe('Needs attention for 4-hour moves', () => {
  it('lists a model whose 4-hour average moved, linking to its provider page, and a key’s move when the whole price did not move', () => {
    const [item, ...rest] = moveItems([], [{ ...detail, prices: [{ ...kimi, move }] }]);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ kind: 'prices', tone: 'warning', title: 'a6api · default: kimi-k3 costs 15.0% more than the 4 hours before', to: `/admin/providers/${id}`, action: 'See prices' });
    expect(item!.detail).toContain('input $0.048 → $0.0552 per 1M, 40 requests before, 127 after.');
    expect(item!.detail).toContain('Seller multiplier ×0.016 → ×0.0184 (+15.0%).');

    const cut: PriceMove = { ...move, to: { input: 0.04, output: 0.2 }, changePct: -16.7, multiplier: { from: 0.016, to: 0.0133, changePct: -16.7 } };
    const keyed = moveItems([], [{ ...detail, prices: [{ ...kimi, byKey: [keyPrice('41', 'key-A', 0.016), keyPrice('42', 'key-B', 0.02, cut)] }] }]);
    expect(keyed.map(entry => [entry.tone, entry.title])).toEqual([['info', 'a6api · default: kimi-k3 on key-B costs 16.7% less than the 4 hours before']]);
  });

  it('folds more than three moves at one provider into one item that names them', () => {
    const models = ['kimi-k3', 'glm-6', 'qwen-4', 'deepseek-v5'];
    const prices = models.map((model, index) => ({ ...kimi, model, move: { ...move, changePct: index === 1 ? -12 : 15, multiplier: undefined } }));
    const items = moveItems([], [{ ...detail, prices }]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ key: `moves-${id}`, tone: 'warning', title: 'a6api: 4 prices moved 10% or more against the 4 hours before', to: `/admin/providers/${id}` });
    expect(items[0]!.detail).toBe('default: kimi-k3 +15.0%, default: glm-6 −12.0%, default: qwen-4 +15.0%, default: deepseek-v5 +15.0%. Costs and margins use the new averages.');
    expect(moveItems([], [{ ...detail, prices: prices.slice(0, 3) }])).toHaveLength(3);
  });

  it('falls back to the recorded change, from the last day only, for a provider whose page is not read or shows no move now', () => {
    const newest = minutesAgo(60);
    const changes = [averageChange(minutesAgo(300), 'lumen'), averageChange(newest, 'lumen'), averageChange(minutesAgo(3000), 'old'), averageChange(minutesAgo(30))];
    const items = moveItems(changes, [detail]);
    expect(items.map(entry => entry.title)).toEqual(['Lumen Market · default: kimi-k3 costs 15.0% more than the 4 hours before', 'a6api · default: kimi-k3 costs 15.0% more than the 4 hours before']);
    expect(items[0]!.detail).toContain(`In the 4 hours from ${dateTime(newest)}.`);
    // A page that shows the move itself: the recorded one is the same move, not counted again.
    expect(moveItems([averageChange(minutesAgo(30))], [{ ...detail, prices: [{ ...kimi, move }] }])).toHaveLength(1);
    // A recorded move of one key names it, and each key's is its own.
    const onKey = (key: string, name: string): PriceChange => ({ ...averageChange(minutesAgo(30), 'lumen'), id: `avg-${key}`, average: { ...averageChange(minutesAgo(30)).average!, key: { key, name } } });
    expect(moveItems([onKey('41', 'key-A'), onKey('42', 'key-B')], []).map(entry => entry.title)).toEqual([
      'Lumen Market · default: kimi-k3 on key-A costs 15.0% more than the 4 hours before', 'Lumen Market · default: kimi-k3 on key-B costs 15.0% more than the 4 hours before',
    ]);
  });

  it('drops a move whose newer 4 hours began more than a day ago, as an idle model’s last move', () => {
    expect(moveItems([], [{ ...detail, prices: [{ ...kimi, move: { ...move, at: minutesAgo(26 * 60) } }] }])).toEqual([]);
    const old: PriceMove = { ...move, at: minutesAgo(26 * 60) };
    expect(moveItems([], [{ ...detail, prices: [{ ...kimi, byKey: [keyPrice('41', 'key-A', 0.016, old)] }] }])).toEqual([]);
  });

  it('leaves a move to the item its price already has: a charged price, or a change around the same time', () => {
    const cobalt: UpstreamDetail = { ...detail, upstream: { ...upstream, id: 'cobalt', name: 'Cobalt Hub' }, prices: [{ ...kimi, upstreamId: 'cobalt', seller: undefined, byKey: undefined, move }] };
    expect(moveItems([], [cobalt])).toHaveLength(1);
    expect(moveItems([], [cobalt], Date.now(), pricedPairs([], compare([source('cobalt', 6)])))).toEqual([]);
    // A rise of the same model in the same hours is the same event; one more than 8 hours from the move is another.
    const { average: _average, ...rise } = { ...averageChange(minutesAgo(30), 'cobalt'), upstreamName: 'Cobalt Hub' };
    expect(moveItems([], [cobalt], Date.now(), pricedPairs([rise], compare([])))).toEqual([]);
    expect(moveItems([], [cobalt], Date.now(), pricedPairs([{ ...rise, at: minutesAgo(20 * 60) }], compare([])))).toHaveLength(1);
  });

  it('keeps a marketplace’s placeholder list out of the charged items, and its recorded moves out of the change items', () => {
    const report = compare([source(id, -95.2), source('cobalt', 6)]);
    const changes = [averageChange(minutesAgo(30))];
    expect(priceSuspects(changes, report)).toEqual(['a6api', 'cobalt']);
    // Compare prices names a marketplace by its flag (its placeholder list gets no mark), so its page is read before any move is recorded.
    const lumen: CompareSource = { ...source('lumen', 0), marketplace: true };
    delete lumen.logCheckPct;
    expect(priceSuspects([], compare([lumen, source('cobalt', 6)]))).toEqual(['cobalt', 'lumen']);
    expect(marketplaceIds([], [detail])).toEqual(new Set([id]));
    expect(chargedItems(report, marketplaceIds(changes, [])).map(entry => entry.title)).toEqual(['Cobalt Hub · default: kimi-k3 is charged 6.0% more than its listed price']);
    expect(changeItems(changes, report)).toEqual([]);
  });

  it('shows an inline price move without fetching the provider page', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({
      ...base, '/admin/upstreams/changes': [],
      '/admin/upstreams/compare?view=overview': {
        ...compare([source(id, -95.2)]), marketplaces: [id],
        moves: [{ upstream, prices: [{ group: kimi.group, model: kimi.model, move }] }],
      },
    }));
    await page('/admin/providers');
    expect(host.querySelector('.pd-attn-item strong')?.textContent).toBe('a6api · default: kimi-k3 costs 15.0% more than the 4 hours before');
    expect(vi.mocked(portalApi)).not.toHaveBeenCalledWith(`/admin/upstreams/${id}`, expect.anything());
  });

  it('can read the move from the marketplace page when an older server answers', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({
      ...base, [`/admin/upstreams/${id}`]: { ...detail, prices: [{ ...kimi, move }] }, '/admin/upstreams/compare?view=overview': compare([source(id, -95.2)]), '/admin/upstreams/changes': [],
    }));
    await page('/admin/providers');
    const items = [...host.querySelectorAll<HTMLElement>('.pd-attn-item')];
    expect(items.map(item => item.querySelector('strong')?.textContent)).toEqual(['a6api · default: kimi-k3 costs 15.0% more than the 4 hours before']);
    expect(items[0]!.querySelector('a')?.getAttribute('href')).toBe(`/admin/providers/${id}`);
    expect(vi.mocked(portalApi)).toHaveBeenCalledWith(`/admin/upstreams/${id}`, expect.anything());
  });

  it('marks the move under the model’s name on its page', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...base, [`/admin/upstreams/${id}`]: { ...detail, prices: [{ ...kimi, move }] } }));
    await page(`/admin/providers/${id}`);
    const mark = host.querySelector<HTMLElement>('.pd-group-models .pd-was.up')!;
    expect(mark.textContent).toBe('4h average +15.0%');
    expect(mark.title).toContain('input $0.048 → $0.0552 per 1M');
  });
});

describe('Price changes on a marketplace', () => {
  it('records a move of the 4-hour average, with the seller multiplier’s move', async () => {
    await show(<ChangesTable changes={[averageChange(minutesAgo(30))]} />);
    const row = host.querySelector('tbody tr')!;
    expect(row.textContent).toContain('4-hour average');
    expect(row.textContent).not.toContain('Logs');
    expect(row.textContent).toContain('seller ×0.016 → ×0.0184');
    expect(row.querySelector('.pd-evidence span[title]')?.getAttribute('title')).toContain('40 requests before, 127 after');
  });

  it('names the key whose requests moved', async () => {
    const change = averageChange(minutesAgo(30));
    await show(<ChangesTable changes={[{ ...change, average: { ...change.average!, key: { key: '41', name: 'key-A' } } }]} />);
    expect(host.querySelector('tbody tr td:nth-child(4)')?.textContent).toBe('kimi-k3key-A');
  });
});

describe('where each upstream account’s provider group comes from', () => {
  const harbor = { upstreamId: 'harbor', upstreamName: 'Harbor Relay', groups: [{ name: 'default', multiplier: 1 }, { name: 'codex', multiplier: 0.25 }], keys: [] };
  const checked: OwnAccount = {
    ...account, id: '103', name: 'harbor-codex', baseUrl: 'https://edge.harbor-relay.example', key: null,
    match: { upstreamId: 'harbor', upstreamName: 'Harbor Relay', group: 'codex', groupSource: 'group_check', reason: 'Sub2API asked Harbor Relay with this account’s key: it is in codex', via: 'domain', route: null, check: { outcome: 'found', group: 'codex', at: minutesAgo(10) }, conflict: { chosen: 'default' } },
  };
  const failed: OwnAccount = {
    ...account, id: '111', name: 'harbor-claude-spare', baseUrl: 'https://api.harbor-relay.example', key: null,
    match: { upstreamId: 'harbor', upstreamName: 'Harbor Relay', group: null, groupSource: null, reason: 'Sub2API couldn’t get an answer from Harbor Relay with this account’s key (the key may be refused, or the panel down or slow). It tries again later; meanwhile choose which group this account’s key is in', via: 'address', route: null, check: { outcome: 'failed', group: null, at: minutesAgo(10) } },
  };
  const fromLogs: OwnAccount = { ...account, match: { ...account.match, groupSource: 'key_logs', reason: 'Its key key-A is in default in a6api’s logs' } };
  const noted: OwnAccount = { ...account, id: '102', name: 'a6-chosen', key: null, match: { ...account.match, groupSource: 'manual', reason: 'Group chosen by you', note: 'Its key key-A is in vip in a6api’s logs, not default. Check which is right.' } };
  const platform: OwnPlatform = {
    ...own, accounts: [checked, failed, fromLogs, noted],
    providers: [{ ...own.providers[0]!, keys: own.providers[0]!.keys!.map(key => ({ ...key, groups: key.key === '41' ? ['default', 'vip'] : ['default'] })) }, harbor],
  };
  const rowOf = (name: string) => [...host.querySelectorAll<HTMLTableRowElement>('.pd-accounts tbody tr')].find(row => row.textContent?.includes(name))!;
  const groupCell = (name: string) => rowOf(name).querySelectorAll('td')[4]!;

  it('shows the group and where it comes from, with the reason on hover and the conflict or note under it, without a new column', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...base, '/admin/upstreams/own': platform }));
    await page('/admin/providers/accounts');
    expect(host.querySelectorAll('.pd-accounts thead th')).toHaveLength(6);
    const codex = groupCell('harbor-codex');
    expect(codex.querySelector('.pd-group')?.textContent).toBe('codex');
    expect(codex.querySelector('.pd-group')?.getAttribute('title')).toBe('Sub2API asked Harbor Relay with this account’s key: it is in codex');
    expect(codex.textContent).toContain('checked with its key');
    expect(codex.querySelector('small.pd-muted')?.getAttribute('title')).toBe('Sub2API asked Harbor Relay with this account’s key: it is in codex (checked 10 min ago)');
    expect(codex.textContent).toContain('You chose default, but Sub2API’s check of its key says codex, so that is used.');
    expect(groupCell('a6-main').textContent).toContain('from its key’s logs');
    const chosen = groupCell('a6-chosen');
    expect(chosen.textContent).toContain('chosen by you');
    expect(chosen.querySelector('.pd-text-warning')?.textContent).toBe('Its key key-A is in vip in a6api’s logs, not default. Check which is right.');
    // Still to choose: the picker stays, and the check's answer says why.
    const spare = groupCell('harbor-claude-spare');
    expect(spare.querySelector('select[aria-label="Provider group for harbor-claude-spare"]')).not.toBeNull();
    expect(spare.textContent).toContain('Sub2API couldn’t get an answer from Harbor Relay with this account’s key');
  });

  it('lets you choose over a group from the key’s logs or your own choice, never over the key’s own answer', async () => {
    const saved: unknown[] = [];
    const unlisted: OwnAccount = {
      ...account, id: '120', name: 'a6-unlisted', match: { ...account.match, group: null, groupSource: null, reason: 'Matched a6api by address. Sub2API never shows account keys, so choose which group this account’s key is in', note: 'Its key key-A’s newest requests are in “svip-new”, which a6api’s last sync doesn’t list (it may be new, renamed or named differently there). Sync a6api, or choose the group.' },
    };
    const twoGroups: OwnPlatform = {
      ...platform, accounts: [...platform.accounts, unlisted],
      providers: platform.providers.map(provider => provider.upstreamId === id ? { ...provider, groups: [{ name: 'default', multiplier: 1 }, { name: 'vip', multiplier: 0.7 }] } : provider),
    };
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...base, '/admin/upstreams/own': twoGroups, '/admin/upstreams/own/accounts/101': (init?: RequestInit) => { saved.push(JSON.parse(String(init?.body))); return twoGroups; } }, 'fail'));
    await page('/admin/providers/accounts');
    // The key's own answer wins over a choice, so it offers none; your own choice and the key's logs can be changed.
    expect(() => button('Change group', groupCell('harbor-codex'))).toThrow();
    expect(() => button('Change group', groupCell('a6-chosen'))).not.toThrow();
    await click(button('Change group', groupCell('a6-main')));
    const select = groupCell('a6-main').querySelector<HTMLSelectElement>('select[aria-label="Provider group for a6-main"]')!;
    expect(select.value).toBe('default');
    await choose(select, 'vip');
    await click(button('Save', groupCell('a6-main')));
    expect(saved).toEqual([{ upstreamId: id, group: 'vip' }]);
    await flush();
    expect(groupCell('a6-main').querySelector('select')).toBeNull();
    // Cancel closes it without saving.
    await click(button('Change group', groupCell('a6-chosen')));
    await click(button('Cancel', groupCell('a6-chosen')));
    expect(groupCell('a6-chosen').querySelector('select')).toBeNull();
    // A key whose newest requests are in a group the sync doesn't list: still to choose, and the note says why.
    const open = groupCell('a6-unlisted');
    expect(open.querySelector('select[aria-label="Provider group for a6-unlisted"]')).not.toBeNull();
    expect(open.querySelector('.pd-text-warning')?.textContent).toBe(unlisted.match.note);
  });

  it('shows each key’s groups in the key chooser, so picking a key by name is enough', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...base, '/admin/upstreams/own': platform }));
    await page('/admin/providers/accounts');
    await click(button('Change', rowOf('a6-main')));
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Provider key for a6-main"]')!;
    expect([...select.options].map(option => option.textContent)).toEqual(['Match automatically', 'key-A (default, vip) · 60 requests, 5 min ago', 'key-B (default) · 67 requests, 9 min ago']);
  });
});
