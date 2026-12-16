// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppliedChange, ChangePlan, ChangeStep, DashboardSettings, ErrorReport, HealthReport, MarginGroup, MarginReport, MarginRow, OwnPlatform,
  ProbePlan, ProbeRunPlan, ProviderVerdict, Realised, RouteTestResult, Upstream, UpstreamDetail, UpstreamsMeta,
} from '@kineticrouter/portal-contract/upstreams';
import { PortalApiError, portalApi } from '../lib/api';
import { ProvidersLayout } from './pages/ProvidersLayout';
import { ProvidersPage } from './pages/ProvidersPage';
import { ProviderDetailPage } from './pages/ProviderDetailPage';
import { ModelRoutingModal } from './components/ModelRoutingModal';
import { ProbeModal } from './components/ProbeModal';
import { ProviderForm } from './components/ProviderForm';
import { SettingsModal } from './components/SettingsModal';
import { SetupModal } from './components/SetupModal';
import { Toast } from './components/Toast';
import { WRITES_OFF } from './lib/upstreams';
import { demoMeta, sampleUpstream } from './test-fixtures';

/**
 * Live mode with changes switched off (ENABLE_UPSTREAM_WRITES unset) reads
 * real data and changes nothing: every control that would change your
 * Sub2API or spend a provider's balance is switched off with its reason,
 * while demo mode keeps them all working. Live mode with changes on, and the
 * per-kind and per-panel-type switches, are in Changes.test.tsx. Nothing here
 * reaches the network: portalApi answers from the data below.
 */

const mocks = vi.hoisted(() => ({ auth: { user: { id: '7', role: 'admin', status: 'active' }, upstreamsEnabled: true } }));
vi.mock('../lib/api', async importOriginal => ({ ...await importOriginal<object>(), portalApi: vi.fn() }));
vi.mock('../lib/auth', () => ({ useAuth: () => mocks.auth }));

const liveMeta: UpstreamsMeta = { enabled: true, mode: 'live', writes: false, background: false };
const modes: Array<['live' | 'demo', UpstreamsMeta]> = [['live', liveMeta], ['demo', demoMeta]];

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const now = minutesAgo(0);
const id = 'alpha-1a2b3c';
const panel = `https://${id}.example.test`;
const cdn = `https://cf.${id}.example.test`;
const timed = (url: string, ms: number): RouteTestResult => ({ url, testedAt: now, mode: 'quick', samples: 5, ok: 5, medianMs: ms, minMs: ms, maxMs: ms, status: 'ok', error: null });

const base = sampleUpstream(id, 'Alpha Relay');
const upstream: Upstream = {
  ...base,
  routes: [{ url: panel, label: 'Panel', panel: true, test: timed(panel, 300) }, { url: cdn, label: 'CDN', panel: false, test: timed(cdn, 100) }],
  route: { fastest: cdn, preferred: cdn, pinned: false, testedAt: now, mode: 'quick' },
  counts: { ...base.counts, missing: 1 },
};
const detail: UpstreamDetail = {
  upstream, platformVersion: 'v0.9.0', endpoints: [],
  groups: [{ upstreamId: id, name: 'default', description: 'Everyday models', multiplier: 1, source: 'api', modelCount: 1 }],
  prices: [{ upstreamId: id, group: 'default', model: 'gpt-5.5', vendor: 'openai', catalogModelId: 'gpt-5.5', billing: 'token', listed: { input: 1, output: 4 }, real: { input: 0.5, output: 2 }, source: 'pricing_api', observedAt: now }],
};
const realised: Realised = { requests: 10, revenue: 1, cost: 0, profit: 1, marginPct: null, unknownCostRequests: 10, unknownCostRevenue: 1 };
const row: MarginRow = {
  groupId: '11', model: 'gpt-5.5', vendor: 'openai', catalogModelId: 'gpt-5.5', billing: 'token', priceSource: 'group',
  credits: { input: 1, output: 4 }, revenue: { input: 1.2, output: 4.8 }, cost: null, coverage: 'none', sources: [],
  revenueBlended: 2.1, costBlended: null, margin: { input: null, output: null, cacheRead: null, cacheWrite: null, blended: null },
  alternative: null, routingMode: 'auto', unknownShare: 0,
  options: [{ upstreamId: id, upstreamName: 'Alpha Relay', group: 'default', source: 'pricing_api', real: { input: 0.5, output: 2 }, realBlended: 0.875, marginPct: 40, account: 'no' }],
  traffic: { requests: 10, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
};
const group: MarginGroup = {
  group: { id: '11', name: 'codex', description: '', platform: 'openai', multiplier: 1.5, status: 'active', exclusive: false, subscription: false, modelCount: 1, routing: { mode: 'auto', sources: [], unknownShare: 0, detail: '' } },
  rows: [row], realised,
};
const margins: MarginReport = { generatedAt: now, readAt: minutesAgo(3), days: 7, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, revenuePerCredit: 0.075, blend: { input: 3, output: 1 }, total: realised, groups: [group], unmatchedAccounts: [] };
const own: OwnPlatform = {
  name: 'kineticRouter', baseUrl: 'https://sub2api.example.test', version: null, syncedAt: minutesAgo(3), revenuePerCredit: 0.075, groups: [group.group],
  accounts: [{ id: '101', name: 'alpha-main', platform: 'openai', type: 'apikey', baseUrl: panel, groupIds: ['11'], status: 'active', costMultiplier: null, requests: 10,
    match: { upstreamId: id, upstreamName: 'Alpha Relay', group: 'default', groupSource: 'single_group', reason: 'Only group', via: 'address', route: panel } }],
  providers: [{ upstreamId: id, upstreamName: 'Alpha Relay', groups: [{ name: 'default', multiplier: 1 }] }],
};
const verdict: ProviderVerdict = {
  upstreamId: id, upstreamName: 'Alpha Relay', verdict: 'worth_it', days: 7, cheaperFor: 0, fillsGaps: 1, servingFor: 0, gainUsd: 0, cautions: [],
  lines: [{ groupId: '11', groupName: 'codex', model: 'gpt-5.5', billing: 'token', providerGroup: 'default', kind: 'fills_gap', cost: 0.875, marginPct: 40, now: { cost: null, marginPct: null, servedBy: [] }, requests: 10, gainUsd: null, account: 'no' }],
};
const step: ChangeStep = { on: 'own', where: 'Your Sub2API', text: 'Point alpha-main at cf', call: 'PUT /api/v1/admin/accounts/101' };
const plan: ChangePlan = { title: 'Route gpt-5.5', detail: 'Alpha Relay', steps: [step], warnings: [], effects: [], blocked: null, hash: 'a'.repeat(64) };
const applied: AppliedChange = { id: 'c1', at: minutesAgo(60), kind: 'accounts_route', title: 'Switched alpha-main', detail: 'to cf', steps: [step], state: 'applied', undoneAt: null, undo: { possible: true, reason: null, steps: [step] }, upstreamIds: [id], groupIds: [] };
const probePlan: ProbePlan = { upstreamId: id, platform: 'newapi', candidates: [{ group: 'default', model: 'gpt-5.5', reason: 'missing', requests: 2, estimateUsd: 0.001 }], balanceUsd: 5 };
const probeRun: ProbeRunPlan = {
  upstreamId: id, steps: [step], warnings: [], items: [{ group: 'default', model: 'gpt-5.5' }], later: [], skipped: [], estimateUsd: 0.001, aboutSeconds: 5, capUsd: 0.5,
  budget: { providerLeftUsd: 2, globalLeftUsd: 10, limits: { perTestUsd: 0.5, perProviderDayUsd: 2, globalDayUsd: 10 } }, blocked: null, hash: 'a'.repeat(64),
};
const health = {
  window: '24h', generatedAt: now, readAt: minutesAgo(3), rows: [], providers: [], unattributed: { requests: 0, failed: 0 },
  totals: { requests: 0, failed: 0, successPct: null, ttftP50: null, cacheHitPct: null, statuses: { healthy: 0, degraded: 0, down: 0, idle: 0 } },
  // Not in the contract yet: the console reads it defensively.
  notes: [{ kind: 'ops_monitoring_off', text: 'Failures are not recorded, so success rates leave them out.' }],
} satisfies Omit<HealthReport, 'window'> & { window: string; notes: unknown };

type Answer = unknown | ((init?: RequestInit) => unknown);
/** portalApi from the data above, plus `extra`; anything else stays loading. */
function api(meta: UpstreamsMeta, extra: Record<string, Answer> = {}) {
  const answers: Record<string, Answer> = {
    '/admin/upstreams/meta': meta,
    '/admin/upstreams': [upstream],
    [`/admin/upstreams/${id}`]: detail,
    [`/admin/upstreams/${id}/probe`]: probePlan,
    [`/admin/upstreams/${id}/probe/plan`]: probeRun,
    '/admin/upstreams/verdicts': [verdict],
    '/admin/upstreams/verdicts?view=overview': [verdict],
    '/admin/upstreams/health?window=24h&view=overview': health,
    '/admin/upstreams/margins': margins,
    '/admin/upstreams/own': own,
    '/admin/upstreams/own/log': [applied],
    '/admin/upstreams/own/plan': plan,
    '/admin/upstreams/health?window=24h': health,
    ...extra,
  };
  return async (path: string, init?: RequestInit): Promise<unknown> => {
    if (!(path in answers)) return new Promise(() => undefined);
    const answer = answers[path];
    const value = typeof answer === 'function' ? (answer as (init?: RequestInit) => unknown)(init) : answer;
    if (value instanceof Error) throw value;
    return value;
  };
}

let client: QueryClient, root: Root, host: HTMLDivElement;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });

async function show(element: ReactNode, path = '/') {
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}>{element}</MemoryRouter></QueryClientProvider>));
  await flush(); await flush();
}

async function page(path: string) {
  await show(<Routes>
    <Route path="/admin/providers" element={<ProvidersLayout />}>
      <Route path="margins" element={<ProvidersPage view="margins" />} />
      <Route path="log" element={<ProvidersPage view="log" />} />
      <Route path="health" element={<ProvidersPage view="health" />} />
      <Route path=":id" element={<ProviderDetailPage />} />
    </Route>
  </Routes>, path);
}

const buttons = (scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('button')];
const button = (text: string, scope: ParentNode = host) => {
  const found = buttons(scope).find(item => item.textContent?.trim() === text);
  if (!found) throw new Error(`No button "${text}" in: ${buttons(scope).map(item => item.textContent?.trim()).join(' | ')}`);
  return found;
};
const click = (element: HTMLElement) => act(async () => { element.click(); });

/** Off with the reason on it in live mode; on in demo mode. */
function expectOffInLive(control: HTMLButtonElement, mode: 'live' | 'demo') {
  if (mode === 'live') {
    expect(control.disabled, control.textContent ?? '').toBe(true);
    expect(control.title).toBe(WRITES_OFF);
  } else {
    expect(control.disabled, control.textContent ?? '').toBe(false);
    expect(control.title).not.toBe(WRITES_OFF);
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.auth.upstreamsEnabled = true;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); client.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe.each(modes)('%s mode: change controls', (mode, meta) => {
  beforeEach(() => { vi.mocked(portalApi).mockReset().mockImplementation(api(meta)); });

  it('price tests and set-up on a provider page', async () => {
    await page(`/admin/providers/${id}?new=1`);
    expect(host.querySelector('h1')?.textContent).toBe('Alpha Relay');
    expectOffInLive(button('Test prices'), mode);
    expectOffInLive(button('Test now'), mode);
    const verdictCard = host.querySelector<HTMLElement>('.pd-verdict')!;
    // Set-up buttons open the dialog in both modes, so the preview can be seen; in live mode they say why Set up is off.
    for (const control of [button('Use in my groups', verdictCard), button('Set up', verdictCard), host.querySelector<HTMLButtonElement>('.pd-group-use')!]) {
      expect(control.disabled, control.textContent ?? '').toBe(false);
      if (mode === 'live') expect(control.title).toContain(WRITES_OFF);
      else expect(control.title).not.toContain(WRITES_OFF);
    }
    if (mode === 'live') {
      expect(host.querySelector('.pd-live-pill')?.textContent).toContain(WRITES_OFF);
      expect(verdictCard.querySelector('.pd-writes-off')?.textContent).toContain(WRITES_OFF);
      expect(host.querySelector('.pd-demo-pill')).toBeNull();
    } else {
      expect(host.querySelector('.pd-demo-pill')).not.toBeNull();
      expect(host.querySelector('.pd-live-pill')).toBeNull();
      expect(host.querySelector('.pd-writes-off')).toBeNull();
    }
  });

  it('the verdict card opens the set-up preview, and only its Set up is off', async () => {
    await page(`/admin/providers/${id}`);
    await click(button('Use in my groups', host.querySelector<HTMLElement>('.pd-verdict')!));
    await flush(); await flush();
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    // The models it would help start off, marked as suggested, until switched on (13 Dec 2026).
    expect(dialog.textContent).not.toContain('What Set up will do');
    expect(dialog.textContent).toContain('Suggested');
    await click(button('Switch on the suggested one', dialog));
    await flush();
    expect(dialog.textContent).toContain('What Set up will do');
    expectOffInLive(button('Set up', dialog), mode);
    expect(Boolean(dialog.querySelector('.pd-writes-off')), 'reason beside Set up').toBe(mode === 'live');
    // Opening the preview sends nothing: only reads and the plan.
    const sent = vi.mocked(portalApi).mock.calls.filter(call => (call[1] as RequestInit | undefined)?.method && (call[1] as RequestInit).method !== 'GET');
    expect(sent.map(call => call[0])).toEqual(sent.length ? sent.map(() => '/admin/upstreams/own/plan') : []);
  });

  it('says Health is being read until it is, rather than that no account uses the provider', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(meta, { '/admin/upstreams/health?window=24h': () => new Promise(() => undefined) }));
    await page(`/admin/providers/${id}`);
    const fact = [...host.querySelectorAll('.pd-fact')].find(item => item.textContent?.startsWith('Health · 24 h'))!;
    expect(fact.textContent).toContain('Reading your Sub2API…');
    expect(fact.textContent).not.toContain('None of your accounts use it yet');
    expect(fact.querySelector('.pd-health-badge')).toBeNull();

    await act(async () => root.unmount());
    root = createRoot(host); client.clear();
    vi.mocked(portalApi).mockReset().mockImplementation(api(meta));
    await page(`/admin/providers/${id}`);
    expect([...host.querySelectorAll('.pd-fact')].find(item => item.textContent?.startsWith('Health · 24 h'))!.textContent).toContain('None of your accounts use it yet');
  });

  it('address switches and the model-request speed test on the API addresses tab', async () => {
    await page(`/admin/providers/${id}?tab=routes`);
    const model = buttons().find(item => item.getAttribute('role') === 'radio' && item.textContent === 'Model request · ~$0.001')!;
    if (mode === 'live') {
      expect(model.disabled).toBe(true);
      expect(model.title).toBe(WRITES_OFF);
    } else expect(model.disabled).toBe(false);
    expectOffInLive(button('Switch it'), mode);
    expectOffInLive(button('Move 1 here'), mode);
    // Timed from the dashboard's server, which is not always your Sub2API's host.
    expect(host.textContent).toContain('Timed from this dashboard’s server. That matches what your Sub2API sees only when both run on the same host.');
    if (mode === 'live') expect(host.querySelector('.pd-routes')?.textContent).toContain(WRITES_OFF);
    else expect(host.textContent).toContain('In this demo the change stays in the demo.');
  });

  it('undo in the change log and in the toast', async () => {
    await page('/admin/providers/log');
    expectOffInLive(button('Undo', host.querySelector('.pd-log-table')!), mode);
    expect(host.querySelector('.pd-source-line')?.textContent).toContain(mode === 'live' ? WRITES_OFF : 'Demo requests are simulated.');

    await act(async () => root.unmount());
    root = createRoot(host);
    await show(<Toast notice={{ message: 'Switched alpha-main.', undoId: 'c1' }} notify={() => undefined} onClose={() => undefined} />);
    expectOffInLive(button('Undo'), mode);
  });

  it('Save in the provider chooser, with the preview still shown', async () => {
    await show(<ModelRoutingModal group={group} row={{ ...row, routingMode: 'model' }} onClose={() => undefined} onNotice={() => undefined} />);
    expect(host.textContent).toContain('What Save will do');
    expect(host.textContent).toContain('Point alpha-main at cf');
    expectOffInLive(button('Save'), mode);
    expect(Boolean(host.querySelector('.pd-writes-off')), 'reason beside Save').toBe(mode === 'live');
    expect(vi.mocked(portalApi)).toHaveBeenCalledWith('/admin/upstreams/own/plan', expect.objectContaining({ method: 'POST' }));
  });

  it('Set up in the set-up dialog', async () => {
    await show(<SetupModal preset={{ upstreamId: id, upstreamName: 'Alpha Relay', group: 'default', groupId: '11', turnOn: ['gpt-5.5'] }} onClose={() => undefined} onNotice={() => undefined} />);
    expect(host.textContent).toContain('What Set up will do');
    expectOffInLive(button('Set up'), mode);
    expect(Boolean(host.querySelector('.pd-writes-off')), 'reason beside Set up').toBe(mode === 'live');
  });

  it('Send in the price-test dialog', async () => {
    await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
    expectOffInLive(button('Send 2 test requests'), mode);
    expect(Boolean(host.querySelector('.pd-writes-off')), 'reason beside Send').toBe(mode === 'live');
  });
});

describe('what your Sub2API says about a read', () => {
  it('asks to accept the compliance notice, and reads again from the banner', async () => {
    const refused = new PortalApiError({ status: 423, code: 'SUB2API_COMPLIANCE_REQUIRED', message: 'Accept the compliance notice in your Sub2API first.' });
    const refresh = vi.fn(() => own);
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, { '/admin/upstreams/margins': refused, '/admin/upstreams/own/refresh': refresh }));
    await page('/admin/providers/margins');
    const banner = [...host.querySelectorAll<HTMLElement>('[role="alert"]')].find(item => item.textContent?.includes('Accept the compliance notice in your Sub2API, then read again'));
    expect(banner).toBeDefined();
    await click(button('Read again', banner!));
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it.each(modes)('in %s mode shows when it was read, and the notes a report carries', async (_mode, meta) => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(meta));
    await page('/admin/providers/health');
    expect(host.querySelector('.pd-source-line')?.textContent).toContain('Your Sub2API was read 3 min ago.');
    const note = host.querySelector('.pd-report-notes');
    expect(note?.textContent).toContain('Ops monitoring is off on your Sub2API');
    expect(note?.textContent).toContain('Failures are not recorded, so success rates leave them out.');
  });

  it('falls back to when a report was worked out on a server that does not say when it read', async () => {
    const { readAt: _readAt, notes: _notes, ...older } = health;
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, { '/admin/upstreams/health?window=24h': older }));
    await page('/admin/providers/health');
    expect(host.querySelector('.pd-source-line')?.textContent).toContain('Your Sub2API was read just now.');
    expect(host.querySelector('.pd-report-notes')).toBeNull();
  });
});

describe('the provider form', () => {
  it('asks for a public HTTPS address in live mode, and puts sign-in answers beside the secret', async () => {
    const unreadable = new PortalApiError({ status: 409, code: 'CREDENTIALS_UNREADABLE', message: 'Stored login unreadable: enter it again.' });
    const missing = new PortalApiError({ status: 400, code: 'SECRET_REQUIRED', message: 'Enter the password for this panel.' });
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, { [`/admin/upstreams/${id}`]: unreadable, '/admin/upstreams/test-connection': missing }));
    await show(<ProviderForm open upstream={upstream} onClose={() => undefined} onSaved={() => undefined} />);
    expect(host.textContent).toContain('A public HTTPS address. This server does not contact local or private network addresses.');
    expect(host.textContent).not.toContain('Demo: any address works');

    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await flush();
    const password = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(password.closest('label')?.querySelector('.pd-field-error')?.textContent).toBe('Stored login unreadable: enter it again.');
    expect(password.className).toContain('pd-invalid');
    expect(host.querySelector('.pd-form-error')).toBeNull();

    await click(button('Test connection'));
    await flush();
    expect(password.closest('label')?.querySelector('.pd-field-error')?.textContent).toBe('Enter the password for this panel.');
    expect(host.querySelector('.pd-test')).toBeNull();
  });

  it('keeps the demo hint in demo mode', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(demoMeta));
    await show(<ProviderForm open onClose={() => undefined} onSaved={() => undefined} />);
    expect(host.textContent).toContain('Demo: any address works');
    expect(host.textContent).not.toContain('A public HTTPS address.');
  });
});

describe('settings', () => {
  it('saves with the revision they were read at, and reloads them when they were saved elsewhere', async () => {
    const first: DashboardSettings = { revision: 4, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
    const second: DashboardSettings = { ...first, revision: 5, usdPerCny: 7.3 };
    let reads = 0;
    const sent: Array<{ revision: number }> = [];
    vi.mocked(portalApi).mockReset().mockImplementation(api(demoMeta, {
      '/admin/upstreams/settings': (init?: RequestInit) => {
        if (init?.method !== 'PUT') return reads++ === 0 ? first : second;
        const body = JSON.parse(String(init.body)) as DashboardSettings;
        sent.push(body);
        return body.revision === 4 ? new PortalApiError({ status: 409, code: 'SETTINGS_CHANGED', message: 'The settings were changed since you opened them. Reload them and try again.' }) : { ...body, revision: 6 };
      },
    }));
    const close = vi.fn();
    await show(<SettingsModal open onClose={close} />);
    await click(button('Save'));
    await flush();
    expect(sent.map(body => body.revision)).toEqual([4]);
    expect(host.querySelector('.pd-form-error')?.textContent).toContain('Settings changed in another session');
    expect(host.querySelector<HTMLInputElement>('input[inputmode="decimal"]:not([aria-label])')?.value).toBe('7.3');
    expect(close).not.toHaveBeenCalled();

    await click(button('Save'));
    await flush();
    expect(sent.map(body => body.revision)).toEqual([4, 5]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('saves from the revision the form was loaded at, even when the settings were read again while it was open', async () => {
    const first: DashboardSettings = { revision: 4, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
    const second: DashboardSettings = { ...first, revision: 5, usdPerCny: 7.3, mappings: { 'relay-model': 'claude-sonnet-5-5' } };
    let reads = 0;
    const sent: Array<{ revision: number }> = [];
    vi.mocked(portalApi).mockReset().mockImplementation(api(demoMeta, {
      '/admin/upstreams/settings': (init?: RequestInit) => {
        if (init?.method !== 'PUT') return reads++ === 0 ? first : second;
        const body = JSON.parse(String(init.body)) as DashboardSettings;
        sent.push(body);
        return body.revision === 5 ? { ...body, revision: 6 } : new PortalApiError({ status: 409, code: 'SETTINGS_CHANGED', message: 'The settings were changed since you opened them. Reload them and try again.' });
      },
    }));
    const close = vi.fn();
    const rate = () => host.querySelector<HTMLInputElement>('input[inputmode="decimal"]:not([aria-label])')?.value;
    await show(<SettingsModal open onClose={close} />);
    expect(rate()).toBe('7.1');
    // Saved in another tab, then a sync here finishes and reads every dashboard query again: the form keeps what it showed.
    // (Not awaited: queries this test leaves unanswered never finish.)
    await act(async () => { void client.invalidateQueries({ queryKey: ['upstreams'] }); });
    await flush();
    expect(reads).toBe(2);
    expect(rate()).toBe('7.1');

    await click(button('Save'));
    await flush();
    expect(sent.map(body => body.revision)).toEqual([4]);
    expect(host.querySelector('.pd-form-error')?.textContent).toContain('Settings changed in another session');
    expect(rate()).toBe('7.3');
    expect(close).not.toHaveBeenCalled();
  });
});

describe('what your Sub2API says about who serves a model, and what it retried', () => {
  async function section(view: 'accounts' | 'errors') {
    await show(<Routes>
      <Route path="/admin/providers" element={<ProvidersLayout />}>
        <Route path={view} element={<ProvidersPage view={view} />} />
      </Route>
    </Routes>, `/admin/providers/${view}`);
  }

  it('names a prefix rule or a composite route that covers a model', async () => {
    // A Claude group: Sub2API 0.2.26 routes by model there.
    const exact: MarginRow = { ...row, routingMode: 'model', routingRule: 'gpt-5.5', composite: null };
    const ruled: MarginRow = { ...row, model: 'gpt-5.5-mini', catalogModelId: 'gpt-5.5-mini', routingMode: 'model', routingRule: 'gpt-*', composite: null };
    const composed: MarginRow = { ...row, model: 'gpt-5.5-nano', catalogModelId: 'gpt-5.5-nano', routingRule: null, composite: 'gpt-* → openai' };
    const claude = { ...group, group: { ...group.group, platform: 'anthropic' } };
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, { '/admin/upstreams/margins': { ...margins, groups: [{ ...claude, rows: [exact, ruled, composed] }] } }));
    await page('/admin/providers/margins');
    const cells = [...host.querySelectorAll('.pd-served-by')].map(cell => cell.textContent ?? '');
    expect(cells).toHaveLength(3);
    expect(cells[0]).not.toContain('Rule');
    expect(cells[1]).toContain('Rule gpt-*');
    expect(cells[1]).not.toContain('ignored');
    expect(cells[2]).toContain('Composite route gpt-* → openai');
  });

  it('says a Model Routing rule in an OpenAI group is ignored by Sub2API 0.2.26', async () => {
    const exact: MarginRow = { ...row, routingMode: 'auto', routingRule: 'gpt-5.5', composite: null };
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, { '/admin/upstreams/margins': { ...margins, groups: [{ ...group, rows: [exact] }] } }));
    await page('/admin/providers/margins');
    expect(host.querySelector('.pd-served-by')?.textContent).toContain('Rule gpt-5.5 · ignored by Sub2API 0.2.26');
  });

  it('marks a paused account, and a group choice that Sub2API’s billing snapshot overrides', async () => {
    const account = own.accounts[0]!;
    const accounts = [{ ...account, schedulable: false, match: { ...account.match, groupSource: 'billing_snapshot' as const, conflict: { chosen: 'vip' } } }];
    vi.mocked(portalApi).mockReset().mockImplementation(api(demoMeta, { '/admin/upstreams/own': { ...own, accounts } }));
    await section('accounts');
    const text = host.querySelector('.pd-accounts')?.textContent ?? '';
    expect(text).toContain('paused');
    expect(text).toContain('You chose vip, but Sub2API’s billing snapshot says default, so that is used.');
  });

  it('counts failures your Sub2API retried on another account apart from what your customers got', async () => {
    const overloaded = { group: 'default', model: 'gpt-5.5', status: 529, message: 'Overloaded', account: 'alpha-main' };
    const report: ErrorReport = {
      window: '24h', generatedAt: now, readAt: minutesAgo(3), notes: [],
      issues: [{
        id: 'i1', upstreamId: id, upstreamName: 'Alpha Relay', kind: 'vendor_overloaded', cause: 'vendor', title: 'Model vendor overloaded', action: 'Nothing to do.',
        urgent: false, message: 'Overloaded', statuses: [529], groups: ['default'], models: ['gpt-5.5'], own: 1, panel: 0, retried: 2,
        firstAt: minutesAgo(90), lastAt: minutesAgo(30), ongoing: false, hourly: Array<number>(24).fill(0),
        recent: [{ ...overloaded, at: minutesAgo(30), source: 'retried' }, { ...overloaded, at: minutesAgo(60), source: 'own' }],
      }],
      totals: { own: 1, panel: 0, retried: 2, byCause: { provider: 0, vendor: 1, network: 0, customer: 0 }, urgent: 0, ongoing: 0 },
      logs: [{ upstreamId: id, upstreamName: 'Alpha Relay', state: 'read', note: '', count: 0 }],
      unattributed: 0,
    };
    vi.mocked(portalApi).mockReset().mockImplementation(api(demoMeta, { '/admin/upstreams/errors?window=24h': report }));
    await section('errors');
    expect(host.querySelector('.pd-err-counts')?.textContent).toContain('2 retried');
    await click(host.querySelector<HTMLButtonElement>('.pd-err-summary')!);
    const seenIn = [...host.querySelectorAll('.pd-err-table tbody tr')].map(line => line.children[1]?.textContent ?? '');
    expect(seenIn).toEqual(['Your Sub2API, retriedalpha-main', 'Your Sub2APIalpha-main']);
    expect(host.textContent).toContain('The latest 2 of 3.');
    const urgent = host.querySelector<HTMLInputElement>('.pd-check input')!;
    await click(urgent);
    expect(host.textContent).toContain('No matching errors');
    await click(button('Clear filters'));
    expect(urgent.checked).toBe(false);
    expect(host.querySelector('.pd-err-summary')?.textContent).toContain('Alpha Relay');
  });
});
