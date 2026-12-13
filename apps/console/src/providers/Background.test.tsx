// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorReport, OwnBackground, OwnPlatform, Upstream, UpstreamDetail, UpstreamsMeta } from '@kineticrouter/portal-contract/upstreams';
import { portalApi } from '../lib/api';
import { ProvidersLayout } from './pages/ProvidersLayout';
import { ProviderDetailPage } from './pages/ProviderDetailPage';
import { ProviderList } from './pages/ProviderListPage';
import { ErrorsSection } from './pages/ErrorsPage';
import { OwnFact } from './pages/MarginsPage';
import { backgroundItems } from './lib/attention';
import { BACKGROUND_NO_KEY, BACKGROUND_OFF, BACKGROUND_ON, WRITES_OFF, asClause, asSentence, clockText, nextSyncText } from './lib/upstreams';
import { demoMeta, sampleUpstream } from './test-fixtures';

/**
 * Stage 4, background work, as the console shows it: the live pill's
 * sentence, the "Your Sub2API" fact (the home of background reading), one
 * Needs attention item when it fails or stalls, the next sync under Last sync
 * (and as the list's hover, never a column), the next quick address test, and
 * how often the providers' error logs are read. The new fields are optional,
 * so a server without them shows what it showed before. Nothing here reaches
 * the network: portalApi answers from the data below.
 */

const mocks = vi.hoisted(() => ({ auth: { user: { id: '7', role: 'admin', status: 'active' }, upstreamsEnabled: true } }));
vi.mock('../lib/api', async importOriginal => ({ ...await importOriginal<object>(), portalApi: vi.fn() }));
vi.mock('../lib/auth', () => ({ useAuth: () => mocks.auth }));

const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const id = 'alpha-1a2b3c';
const base = sampleUpstream(id, 'Alpha Relay');
const live = (extra: Partial<UpstreamsMeta> = {}): UpstreamsMeta => ({ enabled: true, mode: 'live', writes: false, background: false, ...extra });

const own: OwnPlatform = {
  name: 'kineticRouter', baseUrl: 'https://sub2api.example.test', version: '0.2.26', runMode: 'standard', sessionBinding: false,
  syncedAt: minutesFromNow(-3), revenuePerCredit: 0.075, groups: [], accounts: [], providers: [],
};
const fine: OwnBackground = { stalled: false, runnerAt: minutesFromNow(-1), own: 'ok', lastReadAt: minutesFromNow(-1), failingSince: null, message: null, opsMessage: null };
const failing: OwnBackground = { ...fine, own: 'failing', lastReadAt: minutesFromNow(-40), failingSince: minutesFromNow(-30), message: 'your Sub2API refused the key (401)' };

type Answer = unknown;
function api(answers: Record<string, Answer>) {
  return async (path: string): Promise<unknown> => {
    if (!(path in answers)) return new Promise(() => undefined);
    return answers[path];
  };
}

let client: QueryClient, root: Root, host: HTMLDivElement;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });

async function show(element: ReactNode, path = '/') {
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}>{element}</MemoryRouter></QueryClientProvider>));
  await flush(); await flush();
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.auth.upstreamsEnabled = true;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); client.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the live pill says what runs by itself', () => {
  const layout = () => show(<Routes><Route path="/admin/providers" element={<ProvidersLayout />}><Route path="x" element={<div />} /></Route></Routes>, '/admin/providers/x');

  it.each([
    ['background on with the key', live({ background: true, backgroundOwn: true }), BACKGROUND_ON],
    ['background on without the key', live({ background: true, backgroundOwn: false }), BACKGROUND_NO_KEY],
    ['background off', live(), BACKGROUND_OFF],
  ])('%s', async (_, meta, sentence) => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({ '/admin/upstreams/meta': meta }));
    await layout();
    const pill = host.querySelector<HTMLElement>('.pd-live-pill');
    // In full on hover and for screen readers: the changes sentence first and word for word, the background one after it.
    expect(pill?.querySelector('.sr-only')?.textContent).toBe(`Live · real data. ${WRITES_OFF} ${sentence}`);
    expect(pill?.title).toBe(`Live · real data. ${WRITES_OFF} ${sentence}`);
    // On screen, a few words.
    expect(pill?.querySelector('[aria-hidden="true"]')?.textContent).toBe(`Live · real data · read only · ${sentence === BACKGROUND_ON ? 'runs by itself' : sentence === BACKGROUND_NO_KEY ? 'syncs every 30 minutes' : 'syncs when you press Sync'}`);
  });

  it('a server without the Stage 4 field says background work is off, and demo mode is unchanged', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({ '/admin/upstreams/meta': { ...live({ background: true }), backgroundOwn: undefined } }));
    await layout();
    expect(host.querySelector('.pd-live-pill')?.textContent).toContain(BACKGROUND_NO_KEY);

    await act(async () => root.unmount()); client.clear(); root = createRoot(host);
    vi.mocked(portalApi).mockReset().mockImplementation(api({ '/admin/upstreams/meta': demoMeta }));
    await layout();
    expect(host.querySelector('.pd-demo-pill')?.textContent?.trim()).toBe('Demo · sample data, no real panels are contacted');
    expect(host.textContent).not.toContain('Background');
  });
});

describe('"Your Sub2API" fact: background reading', () => {
  const lines = () => ({
    status: host.querySelector('[data-background="status"]')?.textContent ?? null,
    ops: host.querySelector('[data-background="ops"]')?.textContent ?? null,
  });

  it('says when it last read while it works', async () => {
    await show(<OwnFact platform={{ ...own, background: fine }} />);
    expect(lines()).toEqual({ status: `Read in the background every minute, last at ${clockText(fine.lastReadAt!)}.`, ops: null });
    expect(host.querySelector('[data-background="status"]')?.className).not.toContain('pd-text-danger');
  });

  it('says since when and why it fails, and that pages still read with your session', async () => {
    await show(<OwnFact platform={{ ...own, background: failing }} />);
    expect(lines().status).toBe(`Background reading has failed since ${clockText(failing.failingSince!)}: your Sub2API refused the key (401). Pages still read it with your own session.`);
    expect(host.querySelector('[data-background="status"]')?.className).toContain('pd-text-danger');
  });

  it('takes the server’s wording as a sentence too', async () => {
    await show(<OwnFact platform={{ ...own, background: { ...failing, failingSince: null, message: 'Sub2API wants the key’s admin to accept its compliance notice.' } }} />);
    expect(lines().status).toBe('Background reading is failing: Sub2API wants the key’s admin to accept its compliance notice. Pages still read it with your own session.');
  });

  it('names an ops list the key could not read', async () => {
    const opsMessage = 'The key could not read failed requests (403): ops monitoring may be off, or the key is not allowed to read them.';
    await show(<OwnFact platform={{ ...own, background: { ...fine, opsMessage } }} />);
    expect(lines()).toEqual({ status: `Read in the background every minute, last at ${clockText(fine.lastReadAt!)}.`, ops: opsMessage });
  });

  it('says when background work stopped', async () => {
    await show(<OwnFact platform={{ ...own, background: { ...fine, stalled: true, runnerAt: minutesFromNow(-20) } }} />);
    expect(lines().status).toBe(`Background work has not run since ${clockText(minutesFromNow(-20))}.`);
  });

  it('adds nothing without a key, with background work off, or from an older server', async () => {
    for (const background of [{ ...fine, own: 'off' as const, lastReadAt: null }, undefined]) {
      await show(<OwnFact platform={{ ...own, background }} />);
      expect(lines()).toEqual({ status: null, ops: null });
      expect(host.textContent).toBe('Your Sub2API0.2.26Standard mode · session binding off');
    }
  });
});

describe('Needs attention: one item for background work', () => {
  it('one item when reading fails, with the server’s reason as the detail', () => {
    const items = backgroundItems(failing);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ key: 'background', kind: 'setup', tone: 'danger', to: '/admin/providers/margins', action: 'See why', title: 'Background reading of your Sub2API is failing', detail: 'Your Sub2API refused the key (401).' });
  });

  it('one item when it stalled, even while reading also fails', () => {
    const runnerAt = minutesFromNow(-20);
    for (const background of [{ ...fine, stalled: true, runnerAt }, { ...failing, stalled: true, runnerAt }]) {
      const items = backgroundItems(background);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ key: 'background', tone: 'danger', title: `Background work has not run since ${clockText(runnerAt)}` });
    }
    expect(backgroundItems({ ...fine, stalled: true, runnerAt: null })[0]?.title).toBe('Background work has not run yet');
  });

  it('none while it works, without a key, or with background work off', () => {
    expect(backgroundItems(fine)).toEqual([]);
    expect(backgroundItems({ ...fine, own: 'off' })).toEqual([]);
    expect(backgroundItems(undefined)).toEqual([]);
  });
});

describe('the next background sync and address test of a provider', () => {
  const detailOf = (upstream: Upstream): UpstreamDetail => ({ upstream, platformVersion: 'v0.9.0', endpoints: [], groups: [], prices: [] });
  const page = async (upstream: Upstream, meta = live({ background: true, backgroundOwn: true })) => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({ '/admin/upstreams/meta': meta, '/admin/upstreams': [upstream], [`/admin/upstreams/${id}`]: detailOf(upstream) }));
    await show(<Routes><Route path="/admin/providers/:id" element={<ProviderDetailPage />} /></Routes>, `/admin/providers/${id}?tab=routes`);
  };
  const lastSync = () => [...host.querySelectorAll('.pd-fact')].find(fact => fact.querySelector('.pd-fact-label')?.textContent === 'Last sync')?.querySelector('small')?.textContent;
  const routesNote = () => host.querySelector('.pd-routes-head p')?.textContent ?? '';
  const synced = { ...base.lastSync, durationMs: 1_200 };

  it('Last sync says when the next one comes, or that it is due', async () => {
    const at = minutesFromNow(25);
    await page({ ...base, lastSync: synced, nextSyncAt: at });
    expect(lastSync()).toBe(`Took 1.2 s · next about ${clockText(at)}`);

    await act(async () => root.unmount()); client.clear(); root = createRoot(host);
    await page({ ...base, lastSync: synced, nextSyncAt: minutesFromNow(-1) });
    expect(lastSync()).toBe('Took 1.2 s · next: due now');
  });

  it('Last sync says why a provider is not synced in the background', async () => {
    await page({ ...base, lastSync: synced, nextSyncAt: null });
    expect(lastSync()).toBe('Not synced in the background: fix the sign-in first');

    await act(async () => root.unmount()); client.clear(); root = createRoot(host);
    await page({ ...base, lastSync: synced, nextSyncAt: null, auth: { method: 'browser_session', account: null, connectedAt: null, state: 'needs_connect', reason: null } });
    expect(lastSync()).toBe('Not synced in the background: connect it first');
  });

  it('with background work off, Last sync and the addresses say what they said before', async () => {
    await page({ ...base, lastSync: synced, route: { ...base.route, testedAt: minutesFromNow(-60), mode: 'quick' } }, live());
    expect(lastSync()).toBe('Took 1.2 s');
    expect(routesNote()).toMatch(/with the free quick test \(server reply time\)\.$/);
  });

  it('API addresses: the next quick test, every 6 hours', async () => {
    const at = minutesFromNow(300);
    await page({ ...base, route: { ...base.route, testedAt: minutesFromNow(-60), mode: 'quick', nextTestAt: at } });
    expect(routesNote()).toContain(`with the free quick test (server reply time). Tested again every 6 hours, next about ${clockText(at)}.`);

    await act(async () => root.unmount()); client.clear(); root = createRoot(host);
    await page({ ...base, route: { ...base.route, nextTestAt: minutesFromNow(-1) } });
    expect(routesNote()).toContain('Not tested yet. Tested every 6 hours, next: due now.');
  });

  it('API addresses: a recent model test is kept for 7 days', async () => {
    const kept = new Date(Date.now() + 6 * 86_400_000).toISOString();
    await page({ ...base, route: { ...base.route, testedAt: minutesFromNow(-1440), mode: 'model', nextTestAt: kept } });
    const day = new Date(kept).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    expect(routesNote()).toContain(`(time to first token). Kept until ${day}: the free quick test does not replace a model test for 7 days.`);
  });

  it('the provider list shows the next sync only as the Last sync hover: on each card, and in the table with no new column', async () => {
    const at = minutesFromNow(25);
    const upstreams = [{ ...base, nextSyncAt: at }, { ...sampleUpstream('beta-4d5e6f', 'Beta Cloud', 'sub2api'), nextSyncAt: null }, sampleUpstream('gamma-7a8b9c', 'Gamma')];
    vi.mocked(portalApi).mockReset().mockImplementation(api({ '/admin/upstreams/meta': live({ background: true }), '/admin/upstreams': upstreams }));
    const noop = () => undefined;
    const titles = [`Next about ${clockText(at)}`, 'Not synced in the background: fix the sign-in first', null];
    await show(<ProviderList onAdd={noop} onEdit={noop} onConnect={noop} onNotice={noop} />);
    expect([...host.querySelectorAll('.pd-pcard-sync')].map(cell => cell.getAttribute('title'))).toEqual(titles);
    // A new router, so it starts at the table’s address.
    await act(async () => root.unmount()); root = createRoot(host);
    await show(<ProviderList onAdd={noop} onEdit={noop} onConnect={noop} onNotice={noop} />, '/?view=table');
    expect(host.querySelectorAll('.pd-providers-table thead th')).toHaveLength(9);
    const cells = [...host.querySelectorAll('.pd-providers-table tbody tr')].map(row => row.children[7]?.getAttribute('title'));
    expect(cells).toEqual(titles);
  });
});

describe('how often the providers’ error logs are read', () => {
  const report: ErrorReport = {
    window: '24h', generatedAt: new Date().toISOString(), readAt: new Date().toISOString(), notes: [], issues: [],
    totals: { own: 0, panel: 0, byCause: { provider: 0, vendor: 0, network: 0, customer: 0 }, urgent: 0, ongoing: 0 },
    logs: [{ upstreamId: id, upstreamName: 'Alpha Relay', state: 'read', note: '', count: 0 }], unattributed: 0,
  };
  it.each([
    [live({ background: true }), 'The providers’ own error logs are read with each sync, every 30 minutes.'],
    [live(), 'The providers’ own error logs are read with each sync.'],
  ])('%#', async (meta, sentence) => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({ '/admin/upstreams/meta': meta, '/admin/upstreams/errors?window=24h': report }));
    await show(<ErrorsSection upstreamId={id} />);
    const line = host.querySelector('.pd-source-line')?.textContent ?? '';
    expect(line.endsWith(sentence), line).toBe(true);
  });
});

describe('wording helpers', () => {
  it('clock times in the viewer’s clock, with the day when it is not today', () => {
    const at = new Date(2026, 11, 8, 14, 2);
    expect(clockText(at.toISOString(), at.getTime())).toBe('14:02');
    expect(clockText(new Date(2026, 11, 9, 18, 0).toISOString(), at.getTime())).toBe('9 Dec, 18:00');
  });

  it('server wording as a clause or a sentence', () => {
    expect(asClause('Your Sub2API refused the key (401).')).toBe('your Sub2API refused the key (401)');
    expect(asClause('Sub2API wants the key’s admin to accept its compliance notice')).toBe('Sub2API wants the key’s admin to accept its compliance notice');
    expect(asSentence('your Sub2API did not answer')).toBe('Your Sub2API did not answer.');
  });

  it('no next sync text while background work is off', () => {
    expect(nextSyncText(base)).toBeUndefined();
  });
});
