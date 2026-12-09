// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppliedChange, ChangeEffect, ChangePlan, ChangeStep, DashboardSettings, MarginGroup, MarginReport, MarginRow, OwnPlatform, ProbePlan,
  ProbeResult, ProbeRunPlan, Realised, RouteTestResult, UndoPlan, Upstream, UpstreamDetail, UpstreamsMeta,
} from '@kineticrouter/portal-contract/upstreams';
import { PortalApiError, portalApi } from '../lib/api';
import { ProvidersLayout } from './pages/ProvidersLayout';
import { ProvidersPage } from './pages/ProvidersPage';
import { ProviderDetailPage } from './pages/ProviderDetailPage';
import { ModelRoutingModal, BACKUP_TEXT, NO_BACKUP_TEXT } from './components/ModelRoutingModal';
import { MAX_PROBE_ITEMS, ProbeModal } from './components/ProbeModal';
import { SettingsModal } from './components/SettingsModal';
import { SetupModal, startText } from './components/SetupModal';
import { PlanPreview } from './components/ChangeSteps';
import { Toast } from './components/Toast';
import { UndoModal } from './components/UndoModal';
import { changeLogItems } from './lib/attention';
import { changeTiming, outcomeText } from './lib/changes';
import { demoMeta, sampleUpstream } from './test-fixtures';

/**
 * Stage 3 in the console (design 13): which controls work and why not, a
 * change sent with the preview's hash and a client token, a reply that never
 * arrived followed by that token, what a change that did not finish offers,
 * the undo preview, the address switch, price tests following their plan, a
 * provider that cannot be deleted yet, and Needs attention. Nothing here
 * reaches the network: portalApi answers from the data below.
 */

const mocks = vi.hoisted(() => ({ auth: { user: { id: '7', role: 'admin', status: 'active' }, upstreamsEnabled: true } }));
vi.mock('../lib/api', async importOriginal => ({ ...await importOriginal<object>(), portalApi: vi.fn() }));
vi.mock('../lib/auth', () => ({ useAuth: () => mocks.auth }));

const HASH = 'a'.repeat(64);
const HASH2 = 'b'.repeat(64);
const TOKEN = /^[A-Za-z0-9_-]{22}$/;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const now = minutesAgo(0);

const liveOn: UpstreamsMeta = { enabled: true, mode: 'live', writes: true, background: false };
const liveOff: UpstreamsMeta = { ...liveOn, writes: false };

const id = 'alpha-1a2b3c';
const panel = `https://${id}.example.test`;
const cdn = `https://cf.${id}.example.test`;
const timed = (url: string, ms: number): RouteTestResult => ({ url, testedAt: now, mode: 'quick', samples: 5, ok: 5, medianMs: ms, minMs: ms, maxMs: ms, status: 'ok', error: null });
const base = sampleUpstream(id, 'Alpha Relay');
const upstream: Upstream = {
  ...base,
  routes: [{ url: panel, label: 'Panel', panel: true, test: timed(panel, 300) }, { url: cdn, label: 'CDN', panel: false, test: timed(cdn, 100) }],
  route: { fastest: cdn, preferred: cdn, pinned: false, testedAt: now, mode: 'quick' },
};
const beta = sampleUpstream('beta-4d5e6f', 'Beta Cloud', 'sub2api');
const detail: UpstreamDetail = {
  upstream, platformVersion: 'v0.9.0', endpoints: [],
  groups: [{ upstreamId: id, name: 'default', description: '', multiplier: 1, source: 'api', modelCount: 1 }],
  prices: [{ upstreamId: id, group: 'default', model: 'claude-sonnet-5-5', vendor: 'anthropic', catalogModelId: 'claude-sonnet-5-5', billing: 'token', listed: { input: 3, output: 15 }, real: { input: 1.5, output: 7.5 }, source: 'pricing_api', observedAt: now }],
};
const realised: Realised = { requests: 10, revenue: 1, cost: 0, profit: 1, marginPct: null, unknownCostRequests: 10, unknownCostRevenue: 1 };
const row: MarginRow = {
  groupId: '12', model: 'claude-sonnet-5-5', vendor: 'anthropic', catalogModelId: 'claude-sonnet-5-5', billing: 'token', priceSource: 'group',
  credits: { input: 3, output: 15 }, revenue: { input: 0.3, output: 1.5 }, cost: null, coverage: 'none', sources: [],
  revenueBlended: 0.6, costBlended: null, margin: { input: null, output: null, cacheRead: null, cacheWrite: null, blended: null },
  alternative: null, routingMode: 'model', routingRule: 'claude-sonnet-5-5', composite: null, unknownShare: 0,
  options: [
    { upstreamId: id, upstreamName: 'Alpha Relay', group: 'default', source: 'pricing_api', real: { input: 1.5, output: 7.5 }, realBlended: 3, marginPct: 40, account: 'yes' },
    { upstreamId: beta.id, upstreamName: 'Beta Cloud', group: 'vip', source: 'pricing_api', real: { input: 1, output: 5 }, realBlended: 2, marginPct: 50, account: 'no' },
  ],
  traffic: { requests: 10, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
};
const routing = { mode: 'auto' as const, sources: [], unknownShare: 0, detail: '' };
const claude: MarginGroup = { group: { id: '12', name: 'claude', description: '', platform: 'anthropic', multiplier: 1.5, status: 'active', exclusive: false, subscription: false, modelCount: 1, routing }, rows: [row], realised };
const codex: MarginGroup = { group: { id: '11', name: 'codex', description: '', platform: 'openai', multiplier: 1, status: 'active', exclusive: false, subscription: false, modelCount: 1, routing }, rows: [{ ...row, groupId: '11', model: 'gpt-5.5', routingMode: 'auto', routingRule: null }], realised };
const margins: MarginReport = { generatedAt: now, readAt: now, days: 7, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, revenuePerCredit: 0.075, blend: { input: 3, output: 1 }, total: realised, groups: [claude], unmatchedAccounts: [] };
const account = (n: number) => ({ id: String(100 + n), name: `alpha-${n}`, platform: 'anthropic', type: 'apikey', baseUrl: panel, groupIds: ['12'], status: 'active', costMultiplier: null, requests: 10,
  match: { upstreamId: id, upstreamName: 'Alpha Relay', group: 'default', groupSource: 'single_group' as const, reason: 'Only group', via: 'address' as const, route: panel } });
const own: OwnPlatform = {
  name: 'kineticRouter', baseUrl: 'https://sub2api.example.test', version: '0.2.26', runMode: 'standard', sessionBinding: true, syncedAt: now, revenuePerCredit: 0.075,
  groups: [claude.group], accounts: [account(1)], providers: [{ upstreamId: id, upstreamName: 'Alpha Relay', groups: [{ name: 'default', multiplier: 1 }] }],
};
const effect: ChangeEffect = { groupId: '12', groupName: 'claude', model: 'claude-sonnet-5-5', before: { cost: 4, marginPct: 20, servedBy: ['Beta Cloud'] }, after: { cost: 3, marginPct: 40, servedBy: ['Alpha Relay'], backup: [] } };
const step = (text: string, extra: Partial<ChangeStep> = {}): ChangeStep => ({ on: 'own', where: 'Your Sub2API', text, call: 'PUT /api/v1/admin/groups/12', ...extra });
const plan: ChangePlan = { title: 'Set up Alpha Relay in claude', detail: 'default', steps: [step('Create a key named kr-claude-…', { on: 'provider', where: 'Alpha Relay', upstreamId: id }), step('Create the account')], warnings: [], effects: [effect], blocked: null, hash: HASH };
const noActions = { undo: false, tryAgain: false, retry: false, cleanUp: false, check: false, retryUndo: false };
const change = (state: AppliedChange['state'], extra: Partial<AppliedChange> = {}): AppliedChange => ({
  id: 'c1', at: minutesAgo(5), kind: 'setup', title: 'Set up Alpha Relay in claude', detail: 'default', steps: plan.steps.map(item => ({ ...item, state: 'done' as const })),
  state, undoneAt: null, undo: { possible: state === 'applied', reason: null, steps: [] }, upstreamIds: [id], groupIds: ['12'], ...extra,
});
const fourSteps = (states: Array<NonNullable<ChangeStep['state']>>, message?: string): ChangeStep[] => states.map((state, index) => step(`Step ${index + 1}`, { state, position: index, ...(state === 'failed' || state === 'unknown' ? { message } : {}) }));
const undoPlan: UndoPlan = {
  changeId: 'c1', title: 'Set up Alpha Relay in claude', label: 'Undo', warnings: [], effects: [{ ...effect, before: effect.after, after: { ...effect.before, backup: [] } }], refused: [], blocked: null, hash: HASH,
  steps: [step('Put the routing back', { change: { now: '[345]', after: 'no rule' } })],
};
const runPlan = (items: Array<{ group: string; model: string }>, hash: string, extra: Partial<ProbeRunPlan> = {}): ProbeRunPlan => ({
  upstreamId: id, steps: [step('Create a temporary key', { on: 'provider', where: 'Alpha Relay', upstreamId: id })], warnings: [], items, later: [], skipped: [], estimateUsd: 0.002, aboutSeconds: 6, capUsd: 0.5,
  budget: { providerLeftUsd: 1.4, globalLeftUsd: 8.1, limits: { perTestUsd: 0.5, perProviderDayUsd: 2, globalDayUsd: 10 } }, blocked: null, hash, ...extra,
});
const probePlan: ProbePlan = {
  upstreamId: id, platform: 'newapi', balanceUsd: 5,
  candidates: [{ group: 'default', model: 'claude-sonnet-5-5', reason: 'missing', requests: 2, estimateUsd: 0.001 }, { group: 'default', model: 'claude-haiku-5', reason: 'spot_check', requests: 1, estimateUsd: 0.0005 }],
};

type Answer = unknown | ((init?: RequestInit) => unknown);
/** portalApi from the data above, plus `extra`; anything else stays loading. */
function api(meta: UpstreamsMeta, extra: Record<string, Answer> = {}) {
  const answers: Record<string, Answer> = {
    '/admin/upstreams/meta': meta,
    '/admin/upstreams': [upstream, beta],
    [`/admin/upstreams/${id}`]: detail,
    '/admin/upstreams/margins': margins,
    '/admin/upstreams/own': own,
    '/admin/upstreams/own/plan': plan,
    '/admin/upstreams/own/log': [],
    ...extra,
  };
  return async (path: string, init?: RequestInit): Promise<unknown> => {
    if (!(path in answers)) return new Promise(() => undefined);
    const answer = answers[path];
    const value = typeof answer === 'function' ? await (answer as (init?: RequestInit) => unknown)(init) : answer;
    if (value instanceof Error) throw value;
    return value;
  };
}
const calls = (path: string) => vi.mocked(portalApi).mock.calls.filter(call => call[0] === path);
const bodyOf = (call: unknown[] | undefined) => JSON.parse(String((call?.[1] as RequestInit | undefined)?.body)) as Record<string, unknown>;
const failure = (status: number, code: string, message: string, details?: Record<string, unknown>) => Object.assign(new PortalApiError({ status, code, message }), details ? { details } : {});

let client: QueryClient, root: Root, host: HTMLDivElement;
/** Lets queries answer and effects run, one act at a time (React applies a chain of effects only between acts). */
const flush = async (times = 3) => { for (let index = 0; index < times; index += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); }); };

async function show(element: ReactNode, path = '/') {
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}>{element}</MemoryRouter></QueryClientProvider>));
  await flush(5);
}
async function page(path: string) {
  await show(<Routes>
    <Route path="/admin/providers" element={<ProvidersLayout />}>
      <Route index element={<ProvidersPage view="overview" />} />
      <Route path="list" element={<ProvidersPage view="list" />} />
      <Route path="margins" element={<ProvidersPage view="margins" />} />
      <Route path="log" element={<ProvidersPage view="log" />} />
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
const maybeButton = (text: string, scope: ParentNode = host) => buttons(scope).find(item => item.textContent?.trim() === text);
const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); await flush(); };
const setupDialog = (onClose = vi.fn(), onNotice = vi.fn()) => show(<SetupModal preset={{ upstreamId: id, upstreamName: 'Alpha Relay', group: 'default', groupId: '12' }} onClose={onClose} onNotice={onNotice} />);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.auth.upstreamsEnabled = true;
  changeTiming.pollMs = 5; changeTiming.giveUpMs = 80;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); client.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  changeTiming.pollMs = 3_000; changeTiming.giveUpMs = 30_000;
});

describe('which change controls work, and why not', () => {
  it('works with changes on, and is off with the reason with changes off', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveOn));
    await setupDialog();
    expect(button('Set up').disabled).toBe(false);
    expect(host.querySelector('.pd-writes-off')).toBeNull();

    await act(async () => root.unmount()); root = createRoot(host); client.clear();
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveOff));
    await setupDialog();
    expect(button('Set up').disabled).toBe(true);
    expect(button('Set up').title).toBe('Changes are switched off on this server: the dashboard only reads for now.');
  });

  it('switches off only the control whose kind is off', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...liveOn, writeKinds: ['model_routing', 'setup', 'price_test'] }, { '/admin/upstreams/own': { ...own, accounts: [{ ...account(1), match: { ...account(1).match, route: panel } }] } }));
    await page(`/admin/providers/${id}?tab=routes`);
    expect(button('Switch it').disabled).toBe(true);
    expect(button('Switch it').title).toBe('Address switches are not switched on yet on this server.');
    expect(button('Test prices').disabled).toBe(false);
  });

  it('switches off only the controls that change a panel of a type that is off', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...liveOn, writePlatforms: ['sub2api'] }, { '/admin/upstreams/own': { ...own, accounts: [{ ...account(1), match: { ...account(1).match, route: panel } }] } }));
    await page(`/admin/providers/${id}?tab=routes`);
    expect(button('Test prices').disabled).toBe(true);
    expect(button('Test prices').title).toBe('Changes on New API panels are not switched on on this server.');
    expect(button('Switch it').disabled).toBe(false);
  });

  it('says when trial mode limits what a change may touch', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...liveOn, trial: { groups: ['12'], accounts: ['345', '346'], providers: [id] } }));
    await setupDialog();
    expect(host.querySelector('.pd-trial')?.textContent).toBe(`Trial mode: changes limited to group 12, accounts 345 and 346, provider ${id}. Anything else is refused before it is sent.`);
  });

  it('refuses set-ups and choices of who serves a model in simple mode, with the reason', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveOn, { '/admin/upstreams/own': { ...own, runMode: 'simple' } }));
    await setupDialog();
    expect(button('Set up').disabled).toBe(true);
    expect(button('Set up').title).toBe('Your Sub2API runs in simple mode: groups do not limit which accounts serve customers.');
  });

  it('still says in demo mode that nothing is sent', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(demoMeta));
    await setupDialog();
    expect(host.textContent).toContain('In this demo nothing is sent.');
    expect(button('Set up').disabled).toBe(false);
  });
});

describe('applying a change', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });

  it('sends the preview’s hash and a new client token, then closes with Undo in the toast', async () => {
    const onClose = vi.fn(), onNotice = vi.fn();
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/apply': change('applied', { actions: { ...noActions, undo: true } }) }));
    await setupDialog(onClose, onNotice);
    await click(button('Set up'));
    const [call] = calls('/admin/upstreams/own/apply');
    const body = bodyOf(call);
    expect(body.planHash).toBe(HASH);
    expect(body.clientToken).toMatch(TOKEN);
    expect(body.request).toMatchObject({ kind: 'setup', upstreamId: id, group: 'default', groupId: '12', models: ['claude-sonnet-5-5'] });
    expect(call?.[2]).toBe(150_000);
    expect(onNotice).toHaveBeenCalledWith('Set up Alpha Relay in claude. default', 'c1');
    expect(onClose).toHaveBeenCalled();
  });

  it('shows the new preview when something changed since, and sends nothing more', async () => {
    let plans = 0;
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      '/admin/upstreams/own/plan': () => { plans += 1; return { ...plan, hash: plans > 1 ? HASH2 : HASH }; },
      '/admin/upstreams/own/apply': failure(409, 'PLAN_CHANGED', 'Something changed on your Sub2API since this preview. Check the new steps.'),
    }));
    await setupDialog();
    const before = plans;
    await click(button('Set up'));
    expect(host.querySelector('[data-code="PLAN_CHANGED"]')?.textContent).toContain('Something changed on your Sub2API since this preview. Check the new steps.');
    expect(plans).toBeGreaterThan(before);
    expect(calls('/admin/upstreams/own/apply')).toHaveLength(1);
    await click(button('Set up'));
    expect(bodyOf(calls('/admin/upstreams/own/apply')[1]).planHash).toBe(HASH2);
  });

  it('names who is applying another change, and a provider that is syncing', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/apply': failure(409, 'CHANGE_RUNNING', 'Another change is running.', { admin: 'Ana', since: minutesAgo(3) }) }));
    await setupDialog();
    await click(button('Set up'));
    expect(host.querySelector('[data-code="CHANGE_RUNNING"]')?.textContent).toContain('Another change is being applied (by Ana, started 3 min ago). Try again when it finishes.');

    await act(async () => root.unmount()); root = createRoot(host); client.clear();
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveOn, { '/admin/upstreams/own/apply': failure(409, 'PROVIDER_BUSY', 'Alpha Relay is syncing. Try again in a minute.') }));
    await setupDialog();
    await click(button('Set up'));
    expect(host.querySelector('[data-code="PROVIDER_BUSY"]')?.textContent).toContain('Alpha Relay is syncing. Try again in a minute.');
  });

  it('follows a change whose reply never arrived by its client token, then shows the result', async () => {
    const onClose = vi.fn(), onNotice = vi.fn();
    let looks = 0;
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/apply': failure(504, 'TIMEOUT', 'The request took too long.') }));
    const plain = vi.mocked(portalApi).getMockImplementation()!;
    vi.mocked(portalApi).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/admin/upstreams/own/log?client=')) {
        looks += 1;
        if (looks === 1) throw failure(404, 'NOT_FOUND', 'No such change.');
        if (looks === 2) return change('applying');
        return change('applied', { actions: { ...noActions, undo: true } });
      }
      return plain(path, init);
    });
    await setupDialog(onClose, onNotice);
    // Slow enough to see it checking, fast enough for the test.
    changeTiming.pollMs = 40; changeTiming.giveUpMs = 10_000; // a slow machine must not give up before the second look
    await click(button('Set up'));
    expect(host.textContent).toContain('Result not known yet: checking…');
    expect(button('Setting up…').disabled).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    await flush(16);
    const token = bodyOf(calls('/admin/upstreams/own/apply')[0]).clientToken as string;
    expect(vi.mocked(portalApi).mock.calls.some(call => call[0] === `/admin/upstreams/own/log?client=${token}`)).toBe(true);
    expect(looks).toBeGreaterThanOrEqual(3);
    expect(onNotice).toHaveBeenCalledWith('Set up Alpha Relay in claude. default', 'c1');
    expect(onClose).toHaveBeenCalled();
  });

  it('says it did not start when no change was recorded for the token', async () => {
    const plain = api(liveOn, { '/admin/upstreams/own/apply': failure(0, 'NETWORK_ERROR', 'Unable to reach the kineticRouter console.') });
    vi.mocked(portalApi).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/admin/upstreams/own/log?client=')) throw failure(404, 'NOT_FOUND', 'No such change.');
      return plain(path, init);
    });
    await setupDialog();
    await click(button('Set up'));
    await flush(10);
    expect(host.textContent).toContain('It did not start. Nothing was sent.');
  });
});

describe('a change that did not finish', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });

  it('changed nothing: offers Try again only, which goes back to the preview', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/apply': change('failed', { message: 'The panel refused the group', steps: fourSteps(['failed', 'planned', 'planned', 'planned'], 'The panel refused the group'), actions: { ...noActions, tryAgain: true } }) }));
    await setupDialog();
    await click(button('Set up'));
    expect(host.textContent).toContain('Nothing was changed: The panel refused the group.');
    expect(maybeButton('Try again')).toBeDefined();
    expect(buttons().some(item => /Retry|Clean up|Check again/.test(item.textContent ?? ''))).toBe(false);
    await click(button('Try again'));
    expect(maybeButton('Set up')).toBeDefined();
  });

  it('stopped part-way: each step’s state, what was made, Retry from the step and Clean up', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/apply': change('stopped', { message: 'Sub2API refused the account', steps: fourSteps(['done', 'done', 'failed', 'planned'], 'Sub2API refused the account'), actions: { ...noActions, retry: true, cleanUp: true } }) }));
    await setupDialog();
    await click(button('Set up'));
    expect(host.textContent).toContain('Stopped at step 3 of 4: Sub2API refused the account. Steps 1-2 were made.');
    const states = [...host.querySelectorAll('.pd-change-result .pd-step-state')].map(item => item.className.replace('pd-step-state ', ''));
    expect(states).toEqual(['done', 'done', 'failed', 'planned']);
    expect(host.textContent).toContain('Not sent.');
    expect(maybeButton('Retry from step 3')).toBeDefined();
    expect(maybeButton('Clean up')).toBeDefined();
    expect(maybeButton('Try again')).toBeUndefined();
  });

  it('names the step a stop without a failed step stopped at: the time limit, a restart between steps (review)', () => {
    const window = change('stopped', { message: 'Stopped to stay within the time limit. Press Retry for the rest.', steps: fourSteps(['done', 'done', 'planned', 'planned']), actions: { ...noActions, retry: true, cleanUp: true } });
    expect(outcomeText(window)).toBe('Stopped at step 3 of 4: Stopped to stay within the time limit. Press Retry for the rest. Steps 1-2 were made.');
    const restart = change('stopped', { message: 'The server restarted before step 3 was sent. Nothing more was sent.', steps: fourSteps(['done', 'done', 'planned', 'planned']), actions: { ...noActions, retry: true, cleanUp: true } });
    expect(outcomeText(restart)).toBe('Stopped at step 3 of 4: The server restarted before step 3 was sent. Nothing more was sent. Steps 1-2 were made.');
    expect(outcomeText(restart)).not.toMatch(/Check again/);
    expect(changeLogItems([restart])[0]).toMatchObject({ action: 'Retry or clean up', detail: expect.not.stringMatching(/Check again/) });
    // A change whose every object was deleted by hand, finished by the provider's Check again.
    expect(outcomeText(change('undone', { undoneAt: now, message: 'Nothing was left to undo: what it changed or made is no longer there.' }))).toBe('Nothing was left to undo: what it changed or made is no longer there.');
  });

  it('a result not known: Check again reads it back, then Retry and Clean up are offered', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      '/admin/upstreams/own/apply': change('unknown', { steps: fourSteps(['done', 'unknown', 'planned', 'planned'], 'the request timed out'), actions: { ...noActions, check: true } }),
      '/admin/upstreams/own/log/c1/check': change('stopped', { steps: fourSteps(['done', 'failed', 'planned', 'planned'], 'not created'), actions: { ...noActions, retry: true, cleanUp: true } }),
    }));
    await setupDialog();
    await click(button('Set up'));
    expect(host.textContent).toContain('Its result is not known (the request timed out).');
    await click(button('Check again'));
    expect(bodyOf(calls('/admin/upstreams/own/log/c1/check')[0]).clientToken).toMatch(TOKEN);
    expect(maybeButton('Retry from step 2')).toBeDefined();
    expect(maybeButton('Clean up')).toBeDefined();
  });
});

describe('undo', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });
  const undoDialog = (onNotice = vi.fn(), onClose = vi.fn()) => show(<UndoModal change={{ id: 'c1', title: 'Set up Alpha Relay in claude' }} onClose={onClose} onNotice={onNotice} />);

  it('shows each step as now and after, the cost before and after, and sends the preview’s hash', async () => {
    const onNotice = vi.fn(), onClose = vi.fn();
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/log/c1/undo/plan': undoPlan, '/admin/upstreams/own/log/c1/undo': change('undone', { undoneAt: now }) }));
    await undoDialog(onNotice, onClose);
    expect(host.querySelector('.pd-step-change')?.textContent).toBe('now [345]  after no rule');
    expect(host.querySelector('.pd-effects')?.textContent).toContain('$3.00 → $4.00');
    await click(button('Undo'));
    const body = bodyOf(calls('/admin/upstreams/own/log/c1/undo')[0]);
    expect(body.planHash).toBe(HASH);
    expect(body.clientToken).toMatch(TOKEN);
    expect(body).not.toHaveProperty('confirm');
    expect(onNotice).toHaveBeenCalledWith('Undone: Set up Alpha Relay in claude.');
    expect(onClose).toHaveBeenCalled();
  });

  it('refuses to overwrite what changed since, as a table', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/log/c1/undo/plan': { ...undoPlan, refused: [{ object: 'alpha-1', field: 'base_url', expected: cdn, now: 'https://other.example.test' }] } }));
    await undoDialog();
    const table = host.querySelector('.pd-refused');
    expect(table?.textContent).toContain('It was changed after this change, so Undo would overwrite that.');
    expect([...table!.querySelectorAll('th')].map(cell => cell.textContent)).toEqual(['Field', 'Set by this change', 'Now']);
    expect(table?.querySelector('tbody tr')?.textContent).toContain('https://other.example.test');
    expect(button('Undo').disabled).toBe(true);
  });

  it('names the later change to undo first, linked to it', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/log/c1/undo/plan': { ...undoPlan, blocked: { reason: 'It changed the same model later.', changeId: 'c9', title: 'Turn Beta Cloud off' } } }));
    await undoDialog();
    expect(host.textContent).toContain('Undo “Turn Beta Cloud off” first');
    expect(host.querySelector<HTMLAnchorElement>('a[href="/admin/providers/log?change=c9"]')).not.toBeNull();
    expect(button('Undo').disabled).toBe(true);
  });

  it('asks before deleting an account tuned in Sub2API since, and sends the tick', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      '/admin/upstreams/own/log/c1/undo/plan': { ...undoPlan, needsConfirm: [{ kind: 'tuned_account', text: 'You changed these in Sub2API since', items: [], differences: [{ object: 'alpha-made', field: 'priority', expected: '1', now: '5' }] }] },
      '/admin/upstreams/own/log/c1/undo': change('undone', { undoneAt: now }),
    }));
    await undoDialog();
    expect(button('Undo').disabled).toBe(true);
    expect(host.querySelector('.pd-confirm')?.textContent).toContain('You changed these in Sub2API since. Delete it anyway');
    expect(host.querySelector('.pd-confirm')?.textContent).toContain('As made 1, now 5');
    await act(async () => { host.querySelector<HTMLInputElement>('.pd-confirm input')!.click(); });
    await click(button('Undo'));
    expect(bodyOf(calls('/admin/upstreams/own/log/c1/undo')[0]).confirm).toBe(true);
  });

  it('asks before leaving a model with nothing serving it, and sends the tick (review)', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      '/admin/upstreams/own/log/c1/undo/plan': { ...undoPlan, needsConfirm: [{ kind: 'unserved', text: 'Undo anyway', items: ['Nothing would serve claude-sonnet-5-5 in claude after this undo: customers asking for it there would get “model not found”.'] }] },
      '/admin/upstreams/own/log/c1/undo': change('undone', { undoneAt: now }),
    }));
    await undoDialog();
    expect(button('Undo').disabled).toBe(true);
    expect(host.querySelector('.pd-confirm')?.textContent).toContain('Undo anyway');
    expect(host.querySelector('.pd-confirm')?.textContent).toContain('Nothing would serve claude-sonnet-5-5 in claude after this undo');
    await act(async () => { host.querySelector<HTMLInputElement>('.pd-confirm input')!.click(); });
    await click(button('Undo'));
    expect(bodyOf(calls('/admin/upstreams/own/log/c1/undo')[0]).confirm).toBe(true);
  });

  it('opens from the toast as a preview, and sends nothing by itself', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/log/c1/undo/plan': undoPlan }));
    await show(<Toast notice={{ message: 'Set up Alpha Relay in claude. default', undoId: 'c1' }} notify={() => undefined} onClose={() => undefined} />);
    await click(button('Undo'));
    expect(calls('/admin/upstreams/own/log/c1/undo/plan')).toHaveLength(1);
    expect(calls('/admin/upstreams/own/log/c1/undo')).toHaveLength(0);
    expect(host.querySelector('[role="dialog"] h2')?.textContent).toBe('Undo “Set up Alpha Relay in claude”?');
  });
});

describe('the change log', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });

  it('shows each state’s badge and the next step it offers, and keeps one provider’s changes with ?provider=', async () => {
    const log: AppliedChange[] = [
      change('applied', { id: 'a', actions: { ...noActions, undo: true } }),
      change('failed', { id: 'b', actions: { ...noActions, tryAgain: true } }),
      change('stopped', { id: 'c', steps: fourSteps(['done', 'failed', 'planned', 'planned']), actions: { ...noActions, retry: true, cleanUp: true } }),
      change('unknown', { id: 'd', steps: fourSteps(['done', 'unknown', 'planned', 'planned']), actions: { ...noActions, check: true } }),
      change('undo_stopped', { id: 'e', actions: { ...noActions, retryUndo: true, check: true } }),
      change('final', { id: 'f', kind: 'price_test', leftover: [{ upstreamId: id, name: 'kr-pt-x-1' }], actions: { ...noActions, cleanUp: true } }),
      change('undone', { id: 'g', undoneAt: now }),
      change('applied', { id: 'h', upstreamIds: [beta.id], title: 'Set up Beta Cloud', actions: { ...noActions, undo: true } }),
    ];
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/log': log }));
    await page('/admin/providers/log');
    const rows = [...host.querySelectorAll<HTMLTableRowElement>('.pd-log-table tbody tr')];
    expect(rows.map(item => [item.children[5]?.textContent, item.children[6]?.textContent?.trim()])).toEqual([
      ['Applied', 'Undo'], ['Nothing changed', 'Try again'], ['Stopped', 'Retry or clean up'], ['Needs a check', 'Check'],
      ['Undo stopped', 'Retry undo'], ['Paid', 'Clean up'], ['Undone just now', '—'], ['Applied', 'Undo'],
    ]);
    expect(host.querySelector('.pd-source-line')?.textContent).toContain('Each request is sent in this order and recorded.');

    await act(async () => root.unmount()); root = createRoot(host);
    await page(`/admin/providers/log?provider=${beta.id}`);
    expect([...host.querySelectorAll('.pd-log-table tbody tr')].map(item => item.children[2]?.querySelector('strong')?.textContent)).toEqual(['Set up Beta Cloud']);
  });

  it('shows a step on a key that was never made as not needed, never as failed (apikl, 5 Dec 2026)', async () => {
    const steps: ChangeStep[] = [
      step('Create a temporary key named kr-pt-…-1', { state: 'done', position: 0 }),
      step('Create a temporary key named kr-pt-…-2', { state: 'planned', position: 1, notSent: true }),
      step('Delete the temporary key kr-pt-…-2', { state: 'planned', position: 2, notSent: true, notNeeded: true, always: true, message: 'Not needed: this key was never made.' }),
    ];
    // No `actions` from the server: the console works them out itself, and offers nothing for these steps.
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/log': [change('final', { id: 'c8', kind: 'price_test', steps })] }));
    await page('/admin/providers/log?change=c8');
    const detailRow = host.querySelector('.pd-log-detail')!;
    expect(detailRow.textContent).toContain('Not needed: this key was never made.');
    expect(detailRow.querySelector('[aria-label="Step 3: Not needed"]')).not.toBeNull();
    expect(detailRow.querySelector('.pd-step-failed')).toBeNull();
    expect(maybeButton('Check again', detailRow)).toBeUndefined();
    expect(maybeButton('Clean up', detailRow)).toBeUndefined();
  });

  it('opens one change from a link, with what it offers', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/log': [change('stopped', { id: 'c7', message: 'Sub2API refused the account', steps: fourSteps(['done', 'done', 'failed', 'planned']), actions: { ...noActions, retry: true, cleanUp: true } })] }));
    await page('/admin/providers/log?change=c7');
    const detailRow = host.querySelector('.pd-log-detail');
    expect(detailRow?.textContent).toContain('Stopped at step 3 of 4: Sub2API refused the account. Steps 1-2 were made.');
    expect(maybeButton('Retry from step 3', detailRow!)).toBeDefined();
  });
});

describe('needs attention', () => {
  it('lists changes that stopped, are not known, undos that stopped and keys left over, never ones that changed nothing', () => {
    const items = changeLogItems([
      change('stopped', { id: 's', title: 'Set up A' }), change('unknown', { id: 'u', title: 'Set up B' }), change('undo_stopped', { id: 'x', title: 'Set up C' }),
      change('failed', { id: 'f', title: 'Set up D' }), change('applied', { id: 'a' }),
      change('final', { id: 'p', kind: 'price_test', title: 'Price tests', leftover: [{ upstreamId: id, name: 'kr-pt-p-1' }] }),
    ], [upstream]);
    expect(items.map(item => [item.kind, item.tone, item.title, item.to, item.action])).toEqual([
      ['change', 'danger', 'A change stopped part-way: Set up A', '/admin/providers/log?change=s', 'Retry or clean up'],
      ['change', 'danger', 'A change’s result is not known: Set up B', '/admin/providers/log?change=u', 'Check'],
      ['change', 'danger', 'An undo stopped part-way: Set up C', '/admin/providers/log?change=x', 'Open'],
      ['change', 'warning', 'Temporary key left on Alpha Relay', '/admin/providers/log?change=p', 'Clean up'],
    ]);
  });
});

describe('the address switch', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });

  it('previews the accounts as name: from → to, at most 20 at a time', async () => {
    const accounts = Array.from({ length: 23 }, (_, index) => account(index + 1));
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own': { ...own, accounts }, '/admin/upstreams/own/plan': { ...plan, title: 'Switch', steps: [step('Point alpha-1 at cf')] } }));
    await page(`/admin/providers/${id}?tab=routes`);
    await click(button('Switch all 23'));
    const list = host.querySelector('.pd-switch-list');
    expect(list?.querySelectorAll('li')).toHaveLength(20);
    expect(list?.querySelector('li')?.textContent).toBe(`alpha-1: ${panel.replace('https://', '')}  cf.${id}.example.test`);
    expect(host.textContent).toContain('The first 20; run it again for the rest (3 more at Alpha Relay).');
    const request = bodyOf(calls('/admin/upstreams/own/plan').at(-1));
    expect(request).toEqual({ kind: 'accounts_route', accountIds: accounts.slice(0, 20).map(item => item.id), url: cdn });
    expect(calls('/admin/upstreams/own/accounts-route')).toHaveLength(0);
    expect(button('Switch').disabled).toBe(false);
  });
});

describe('price tests', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });

  it('works the run out again on every tick and sends only the run shown', async () => {
    let release: (value: ProbeRunPlan) => void = () => undefined;
    const result: ProbeResult = { items: [], requests: 3, spentRaw: 0.003, spentUsd: 0.0015, keys: { created: ['kr-pt-x-1'], deleted: true }, changeId: 'c4', leftover: [] };
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      [`/admin/upstreams/${id}/probe`]: (init?: RequestInit) => init?.method === 'POST' ? result : probePlan,
      [`/admin/upstreams/${id}/probe/plan`]: (init?: RequestInit) => {
        const items = (JSON.parse(String(init?.body)) as { items: Array<{ group: string; model: string }> }).items;
        return items.length === 1 ? runPlan(items, HASH) : new Promise<ProbeRunPlan>(resolve => { release = resolve; });
      },
    }));
    await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
    expect(button('Send 2 test requests').disabled).toBe(false);
    expect(host.textContent).toContain('Budget left today');
    expect(host.querySelector('.pd-budget')?.textContent).toBe('$1.40 at this provider, $8.10 in all');
    // Tick the second model: the run is worked out again, and Send waits for it.
    await act(async () => { host.querySelectorAll<HTMLInputElement>('.pd-probe-row input')[1]!.click(); });
    await flush();
    expect(calls(`/admin/upstreams/${id}/probe/plan`)).toHaveLength(2);
    expect(button('Send 2 test requests').disabled).toBe(true);
    await act(async () => { release(runPlan([{ group: 'default', model: 'claude-sonnet-5-5' }, { group: 'default', model: 'claude-haiku-5' }], HASH2)); });
    await flush();
    expect(button('Send 3 test requests').disabled).toBe(false);
    await click(button('Send 3 test requests'));
    const sent = calls(`/admin/upstreams/${id}/probe`).find(call => (call[1] as RequestInit | undefined)?.method === 'POST');
    const body = bodyOf(sent);
    expect(body.planHash).toBe(HASH2);
    expect(body.clientToken).toMatch(TOKEN);
    expect(body.items).toHaveLength(2);
    expect(body).not.toHaveProperty('deleteKeys');
    expect(sent?.[2]).toBe(240_000);
  });

  it('in trial mode, Send is off with the reason for a provider off the list, and works for one on it; Cancel stays (maticai, 7 Dec 2026)', async () => {
    const answers = { [`/admin/upstreams/${id}/probe`]: probePlan, [`/admin/upstreams/${id}/probe/plan`]: (init?: RequestInit) => runPlan((JSON.parse(String(init?.body)) as { items: Array<{ group: string; model: string }> }).items, HASH) };
    vi.mocked(portalApi).mockImplementation(api({ ...liveOn, trial: { groups: ['44'], accounts: ['52'], providers: ['apikl-bd8909'] } }, answers));
    await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
    const reason = `Trial mode: Alpha Relay isn’t on the trial list (UPSTREAMS_WRITE_ALLOW), so test requests to it are refused. Add provider:${id} to the list to test it.`;
    expect(button('Send 2 test requests').disabled).toBe(true);
    expect(button('Send 2 test requests').title).toBe(reason);
    expect(host.querySelector('.pd-writes-off')?.textContent?.trim()).toBe(reason);
    expect(button('Cancel').disabled).toBe(false);
    await click(button('Send 2 test requests'));
    expect(calls(`/admin/upstreams/${id}/probe`).filter(call => (call[1] as RequestInit | undefined)?.method === 'POST')).toHaveLength(0);

    await act(async () => root.unmount()); root = createRoot(host); client.clear();
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...liveOn, trial: { groups: [], accounts: [], providers: [id] } }, answers));
    await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
    expect(button('Send 2 test requests').disabled).toBe(false);
    expect(host.querySelector('.pd-writes-off')).toBeNull();
    expect(host.querySelector('.pd-trial')?.textContent).toContain(`provider ${id}`);
  });

  it('shows a model the panel does not serve in a group, with why and when, unticked and never sent (apikl, 5 Dec 2026)', async () => {
    const skip = 'Not served there: Model "claude-haiku-5" is not supported by any configured account in this group, 5 Dec.';
    const notServed = { at: '2026-12-05T09:00:00.000Z', message: 'Model "claude-haiku-5" is not supported by any configured account in this group' };
    const withRefused: ProbePlan = { ...probePlan, candidates: [probePlan.candidates[0]!, { group: 'default', model: 'claude-haiku-5', reason: 'missing', requests: 2, estimateUsd: 0.001, skip, notServed }] };
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      [`/admin/upstreams/${id}/probe`]: withRefused,
      [`/admin/upstreams/${id}/probe/plan`]: (init?: RequestInit) => runPlan((JSON.parse(String(init?.body)) as { items: Array<{ group: string; model: string }> }).items, HASH),
    }));
    await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
    const refusedRow = [...host.querySelectorAll<HTMLLabelElement>('.pd-probe-row')].find(item => item.textContent?.includes('claude-haiku-5'))!;
    expect(refusedRow.className).toContain('disabled');
    expect(refusedRow.textContent).toContain(skip);
    const box = refusedRow.querySelector('input')!;
    expect([box.checked, box.disabled]).toEqual([false, true]);
    // Tick all leaves it out; only the other model is planned and sent.
    await click(button('Tick all'));
    expect(button('Send 2 test requests').disabled).toBe(false);
    const planned = calls(`/admin/upstreams/${id}/probe/plan`).map(call => bodyOf(call).items);
    expect(planned.every(items => JSON.stringify(items) === JSON.stringify([{ group: 'default', model: 'claude-sonnet-5-5' }]))).toBe(true);
  });

  it('caps one test at $5, always deletes its keys, and shows keys left over and marketplace notes', async () => {
    const result: ProbeResult = {
      items: [{ group: 'default', model: 'claude-sonnet-5-5', ok: true, message: 'Charged as listed', requests: 2, listed: { input: 3, output: 15 }, real: { input: 1.5, output: 7.5 } }],
      requests: 2, spentRaw: 0.002, spentUsd: 0.001, keys: { created: ['kr-pt-x-1'], deleted: false }, changeId: 'c3',
      leftover: [{ name: 'kr-pt-x-1', keyId: '77' }], marketplace: ['Alpha Relay is a marketplace: this request was served by one seller’s channel (×1.3).'],
    };
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      [`/admin/upstreams/${id}/probe`]: (init?: RequestInit) => init?.method === 'POST' ? result : probePlan,
      [`/admin/upstreams/${id}/probe/plan`]: (init?: RequestInit) => runPlan((JSON.parse(String(init?.body)) as { items: Array<{ group: string; model: string }> }).items, HASH),
    }));
    await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
    expect(host.textContent).not.toContain('Delete them afterwards');
    expect(host.textContent).toContain('Temporary keys are always deleted afterwards; one that cannot be deleted is listed as left over.');
    const limit = host.querySelector<HTMLInputElement>('input[aria-label="Spend limit for this test"]')!;
    expect(limit.value).toBe('0.50');
    const before = calls(`/admin/upstreams/${id}/probe/plan`).length;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(limit, '6');
      limit.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(host.textContent).toContain('At most $5 a test.');
    expect(calls(`/admin/upstreams/${id}/probe/plan`)).toHaveLength(before);
    expect(button('Send 2 test requests').disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(limit, '0.20');
      limit.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(bodyOf(calls(`/admin/upstreams/${id}/probe/plan`).at(-1)).maxSpendUsd).toBe(0.2);
    await click(button('Send 2 test requests'));
    expect(host.textContent).toContain('Temporary key left on Alpha Relay: kr-pt-x-1');
    expect(host.textContent).toContain('1 left over');
    expect(host.textContent).toContain('this request was served by one seller’s channel (×1.3)');
    expect(maybeButton('Clean up')).toBeDefined();
  });

  describe('on a panel with many missing prices', () => {
    type Item = { group: string; model: string };
    // Like apikl: 70 missing prices in 5 groups, one that cannot be tested, and spot checks the server lists around them.
    const missing = Array.from({ length: 70 }, (_, index) => ({ group: `g${index % 5}`, model: `model-${String(index).padStart(2, '0')}`, reason: 'missing' as const, requests: 2, estimateUsd: 0.001 }));
    const image = { group: 'g0', model: 'image-1', reason: 'missing' as const, requests: 1, estimateUsd: 0.04, skip: 'Priced per call: not tested this way yet.' };
    const spots = [{ group: 'g0', model: 'spot-a', reason: 'spot_check' as const, requests: 1, estimateUsd: 0.0005 }, { group: 'g1', model: 'spot-b', reason: 'spot_check' as const, requests: 1, estimateUsd: 0.0005 }];
    const many: ProbePlan = { upstreamId: id, platform: 'newapi', balanceUsd: 5, candidates: [spots[0]!, ...missing.slice(0, 5), image, ...missing.slice(5), spots[1]!] };
    const pairs = (items: Item[]) => items.map(({ group, model }) => ({ group, model }));
    const probePath = `/admin/upstreams/${id}/probe`;
    const planPath = `${probePath}/plan`;
    const result: ProbeResult = { items: [], requests: 2, spentRaw: 0.002, spentUsd: 0.001, keys: { created: ['kr-pt-x-1'], deleted: true }, changeId: 'c6', leftover: [] };
    /** The server as it plans a run: refuses more than 50 items, tests the first 3, leaves the rest for later. */
    const server = (init?: RequestInit) => {
      const items = (JSON.parse(String(init?.body)) as { items: Item[] }).items;
      if (items.length > 50) return failure(400, 'VALIDATION_ERROR', 'Too big: expected array to have <=50 items');
      const later = items.slice(3);
      return runPlan(items.slice(0, 3), HASH, { later, warnings: later.length ? [`Testing the first ${Math.min(3, items.length)} of ${items.length}; run again for the rest.`] : [] });
    };
    const section = (title: string) => [...host.querySelectorAll<HTMLElement>('[role="group"]')].find(group => document.getElementById(group.getAttribute('aria-labelledby') ?? '')?.textContent === title)!;
    const boxes = (title: string) => [...section(title).querySelectorAll<HTMLInputElement>('.pd-probe-row input[type="checkbox"]')];
    const row = (model: string) => [...host.querySelectorAll<HTMLElement>('.pd-probe-row')].find(item => item.querySelector('.mono')?.textContent?.startsWith(model))!;
    const posted = () => calls(probePath).filter(call => (call[1] as RequestInit | undefined)?.method === 'POST');

    beforeEach(() => {
      vi.mocked(portalApi).mockImplementation(api(liveOn, { [probePath]: (init?: RequestInit) => init?.method === 'POST' ? result : many, [planPath]: server }));
    });

    it('ticks the missing prices, sends only the first 50, and shows the rest as next run', async () => {
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      expect(boxes('Missing prices').filter(box => box.checked)).toHaveLength(70);
      expect(row('image-1').querySelector('input')!.checked).toBe(false);
      expect(row('image-1').querySelector('input')!.disabled).toBe(true);
      expect(boxes('Check a listed price').some(box => box.checked)).toBe(false);
      const request = bodyOf(calls(planPath).at(-1));
      expect(request.items).toHaveLength(MAX_PROBE_ITEMS);
      expect(request.items).toEqual(pairs(missing.slice(0, MAX_PROBE_ITEMS)));
      expect(calls(planPath).every(call => (bodyOf(call).items as Item[]).length <= MAX_PROBE_ITEMS)).toBe(true);
      expect(host.querySelector('.pd-form-error')).toBeNull();
      // 3 models of 2 requests in this run; 47 the server left for later and 20 after the first 50 wait.
      expect(button('Send 6 test requests').disabled).toBe(false);
      expect(host.querySelector('.pd-probe-summary strong')?.textContent).toBe('6');
      expect([...host.querySelectorAll('.pd-probe-row')].filter(item => item.textContent?.includes('Next run'))).toHaveLength(67);
      expect(row('model-02').textContent).not.toContain('Next run');
      expect(row('model-03').textContent).toContain('Next run');
      expect(row('model-69').textContent).toContain('Next run');
      // Said once, under the summary: the server's own "first 3 of 50" is left out of the plan.
      expect(host.textContent).toContain('Testing the first 3; run again for the rest (67 more).');
      expect(host.textContent).not.toContain('Testing the first 3 of');
      await click(button('Send 6 test requests'));
      expect(posted()).toHaveLength(1);
      expect(bodyOf(posted()[0]).items).toEqual(pairs(missing.slice(0, MAX_PROBE_ITEMS)));
      expect(bodyOf(posted()[0]).planHash).toBe(HASH);
    });

    it('Untick all, then one tick, sends exactly that model', async () => {
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      const before = calls(planPath).length;
      await click(button('Untick all', section('Missing prices')));
      expect(boxes('Missing prices').some(box => box.checked)).toBe(false);
      expect(calls(planPath)).toHaveLength(before);
      expect(host.textContent).not.toContain('Next run');
      expect(button('Send 0 test requests').disabled).toBe(true);
      await act(async () => { row('model-12').querySelector('input')!.click(); });
      await flush();
      expect(bodyOf(calls(planPath).at(-1)).items).toEqual([{ group: 'g2', model: 'model-12' }]);
      expect(host.textContent).not.toContain('Next run');
      expect(button('Send 2 test requests').disabled).toBe(false);
      await click(button('Send 2 test requests'));
      expect(posted()).toHaveLength(1);
      expect(bodyOf(posted()[0]).items).toEqual([{ group: 'g2', model: 'model-12' }]);
    });

    it('Tick all ticks every model in its section that can be tested, missing prices still first', async () => {
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      await click(button('Untick all', section('Missing prices')));
      await click(button('Tick all', section('Missing prices')));
      expect(boxes('Missing prices').filter(box => box.checked)).toHaveLength(70);
      expect(row('image-1').querySelector('input')!.checked).toBe(false);
      expect(boxes('Check a listed price').some(box => box.checked)).toBe(false);
      await click(button('Tick all', section('Check a listed price')));
      expect(boxes('Check a listed price').every(box => box.checked)).toBe(true);
      // The server lists spot-a first, but the dialog sends in its own order: the spot checks come after the first 50.
      expect(bodyOf(calls(planPath).at(-1)).items).toEqual(pairs(missing.slice(0, MAX_PROBE_ITEMS)));
      expect(row('spot-a').textContent).toContain('Next run');
      expect(host.textContent).toContain('Testing the first 3; run again for the rest (69 more).');
      await click(button('Untick all', section('Check a listed price')));
      expect(boxes('Check a listed price').some(box => box.checked)).toBe(false);
      expect(boxes('Missing prices').filter(box => box.checked)).toHaveLength(70);
    });

    it('gives the places of models the server cannot test to models it can', async () => {
      // Like a Sub2API panel listing 55 Gemini models first: the list does not say so, only the plan's `skipped` does.
      const gemini = Array.from({ length: 55 }, (_, index) => ({ group: `g${index % 2}`, model: `gemini-${String(index).padStart(2, '0')}`, reason: 'missing' as const, requests: 2, estimateUsd: 0.001 }));
      const claude = Array.from({ length: 10 }, (_, index) => ({ group: 'g0', model: `claude-${index}`, reason: 'missing' as const, requests: 2, estimateUsd: 0.001 }));
      const why = 'On Sub2API panels only Claude and OpenAI models are tested this way yet.';
      const skipping = (init?: RequestInit) => {
        const items = (JSON.parse(String(init?.body)) as { items: Item[] }).items;
        if (items.length > 50) return failure(400, 'VALIDATION_ERROR', 'Too big: expected array to have <=50 items');
        const skipped = items.filter(item => item.model.startsWith('gemini-')).map(item => ({ ...item, reason: why }));
        const testable = items.filter(item => !item.model.startsWith('gemini-'));
        const later = testable.slice(3);
        return runPlan(testable.slice(0, 3), HASH, {
          later, skipped, warnings: later.length ? [`Testing the first ${Math.min(3, testable.length)} of ${testable.length}; run again for the rest.`] : [],
          blocked: testable.length ? null : `Nothing chosen can be tested this way: ${skipped.map(item => item.model).join('; ')}.`,
        });
      };
      vi.mocked(portalApi).mockImplementation(api(liveOn, { [probePath]: (init?: RequestInit) => init?.method === 'POST' ? result : { ...many, platform: 'sub2api', candidates: [...gemini, ...claude] }, [planPath]: skipping }));
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      await flush();
      const bodies = calls(planPath).map(call => bodyOf(call).items as Item[]);
      expect(bodies[0]).toEqual(pairs(gemini.slice(0, MAX_PROBE_ITEMS)));
      expect(bodies.every(items => items.length <= MAX_PROBE_ITEMS)).toBe(true);
      expect(bodies.at(-1)).toEqual(pairs(claude));
      expect(host.querySelector('.pd-banner-danger')).toBeNull();
      expect(row('gemini-00').querySelector('input')!.checked).toBe(false);
      expect(row('gemini-00').querySelector('input')!.disabled).toBe(true);
      expect(row('gemini-54').textContent).toContain(why);
      expect(row('gemini-54').textContent).not.toContain('Next run');
      expect(row('claude-3').textContent).toContain('Next run');
      expect(host.textContent).toContain('Testing the first 3; run again for the rest (7 more).');
      expect(host.textContent).not.toContain('Testing the first 0');
      // Tick all leaves them unticked too.
      await click(button('Tick all', section('Missing prices')));
      expect(row('gemini-10').querySelector('input')!.checked).toBe(false);
      expect(button('Send 6 test requests').disabled).toBe(false);
      await click(button('Send 6 test requests'));
      expect(bodyOf(posted()[0]).items).toEqual(pairs(claude));
    });

    it('says so when nothing on the list can be tested, without a count of 0', async () => {
      const gemini = Array.from({ length: 4 }, (_, index) => ({ group: 'g0', model: `gemini-${index}`, reason: 'missing' as const, requests: 2, estimateUsd: 0.001 }));
      vi.mocked(portalApi).mockImplementation(api(liveOn, {
        [probePath]: { ...many, candidates: gemini },
        [planPath]: (init?: RequestInit) => {
          const items = (JSON.parse(String(init?.body)) as { items: Item[] }).items;
          return runPlan([], HASH, { skipped: items.map(item => ({ ...item, reason: 'Not tested this way yet.' })), blocked: 'Nothing chosen can be tested this way.' });
        },
      }));
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      expect(calls(planPath)).toHaveLength(1);
      expect(host.textContent).toContain('None of these models can be tested this way yet.');
      expect(host.textContent).not.toContain('Testing the first 0');
      expect(boxes('Missing prices').every(box => !box.checked && box.disabled)).toBe(true);
      expect(button('Send 0 test requests').disabled).toBe(true);
    });
  });
});

describe('the model speed test', () => {
  it('opens from the API addresses tab, previews the run and sends it with the hash shown', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveOn, {
      [`/admin/upstreams/${id}/routes/test/plan`]: { ...runPlan([], HASH2), estimateUsd: 0.0006 },
      [`/admin/upstreams/${id}/routes/test`]: { ...upstream, route: { ...upstream.route, fastest: cdn }, changeId: 'c5' },
    }));
    await show(<Routes><Route path="/admin/providers/:id" element={<ProviderDetailPage />} /></Routes>, `/admin/providers/${id}?tab=routes`);
    await click(buttons().find(item => item.getAttribute('role') === 'radio' && item.textContent === 'Model request · ~$0.001')!);
    await click(button('Test speed…'));
    expect(bodyOf(calls(`/admin/upstreams/${id}/routes/test/plan`).at(-1))).toEqual({ group: 'default', model: 'claude-sonnet-5-5', maxSpendUsd: 0.5 });
    expect(host.querySelector('[role="dialog"] .pd-budget')?.textContent).toBe('$1.40 at this provider, $8.10 in all');
    await click(button('Send', host.querySelector('[role="dialog"]')!));
    const sent = calls(`/admin/upstreams/${id}/routes/test`)[0];
    expect(bodyOf(sent)).toMatchObject({ mode: 'model', group: 'default', model: 'claude-sonnet-5-5', maxSpendUsd: 0.5, planHash: HASH2 });
    expect(bodyOf(sent).clientToken).toMatch(TOKEN);
    expect(sent?.[2]).toBe(240_000);
    expect(host.querySelector('.pd-toast')?.textContent).toContain(`Fastest to the first token: cf.${id}.example.test.`);
  });
});

describe('the provider chooser', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });

  it('offers Backup in Claude groups only, in Sub2API’s own terms', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await show(<ModelRoutingModal group={codex} row={{ ...codex.rows[0]!, routingMode: 'model' }} onClose={() => undefined} onNotice={() => undefined} />);
    const backup = buttons().filter(item => item.getAttribute('role') === 'radio' && item.textContent === 'Backup');
    expect(backup.length).toBeGreaterThan(0);
    expect(backup.every(item => item.disabled)).toBe(true);
    expect(backup[0]!.title).toContain('Backup is not offered here: Sub2API keeps one in Claude groups only.');
    expect(host.textContent).toContain(NO_BACKUP_TEXT);

    await act(async () => root.unmount()); root = createRoot(host);
    await show(<ModelRoutingModal group={claude} row={row} onClose={() => undefined} onNotice={() => undefined} />);
    expect(buttons().filter(item => item.getAttribute('role') === 'radio' && item.textContent === 'Backup').some(item => !item.disabled)).toBe(true);
    expect(host.textContent).toContain(`Backup: ${BACKUP_TEXT}`);
  });

  it('shows a provider group that said it does not serve the model, and never lets it be switched on (apikl, 5 Dec 2026)', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    const notServed = { at: '2026-12-05T09:00:00.000Z', message: 'Model "claude-sonnet-5-5" is not supported by any configured account in this group' };
    const refused: MarginRow = { ...row, options: [row.options[0]!, { ...row.options[1]!, notServed }] };
    await show(<ModelRoutingModal group={claude} row={refused} onClose={() => undefined} onNotice={() => undefined} />);
    const rowOf = (name: string) => [...host.querySelectorAll<HTMLTableRowElement>('.pd-serve-choose tbody tr')].find(item => item.textContent?.includes(name))!;
    expect(rowOf('Beta Cloud').textContent).toContain('Not served there: Model "claude-sonnet-5-5" is not supported by any configured account in this group, 5 Dec');
    const radios = (name: string) => [...rowOf(name).querySelectorAll<HTMLButtonElement>('button[role="radio"]')];
    expect(radios('Beta Cloud').filter(item => item.textContent !== 'Off').every(item => item.disabled)).toBe(true);
    expect(radios('Alpha Relay').some(item => item.textContent === 'On' && !item.disabled)).toBe(true);
  });

  it('asks before writing a model list out in full, and sends the tick with the request', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      '/admin/upstreams/own/plan': (init?: RequestInit) => {
        const request = JSON.parse(String(init?.body)) as { allowExplicitList?: boolean };
        return request.allowExplicitList
          ? { ...plan, hash: HASH2 }
          : { ...plan, blocked: 'Tick the box to write its list out in full.', needsConfirm: [{ kind: 'explicit_list', text: 'Write this account’s model list out in full. After this, models added to this group later are not sent to this account until you add them.', items: ['alpha-1: claude-opus-5-5'] }] };
      },
      '/admin/upstreams/own/apply': change('applied', { kind: 'model_routing' }),
    }));
    await show(<ModelRoutingModal group={claude} row={row} onClose={() => undefined} onNotice={() => undefined} />);
    expect(button('Save').disabled).toBe(true);
    expect(host.querySelector('.pd-confirm')?.textContent).toContain('Write this account’s model list out in full.');
    await act(async () => { host.querySelector<HTMLInputElement>('.pd-confirm input')!.click(); });
    await flush();
    expect(bodyOf(calls('/admin/upstreams/own/plan').at(-1)).allowExplicitList).toBe(true);
    expect(host.querySelector<HTMLInputElement>('.pd-confirm input')?.checked).toBe(true);
    await click(button('Save'));
    const body = bodyOf(calls('/admin/upstreams/own/apply')[0]);
    expect(body.planHash).toBe(HASH2);
    expect(body.request).toMatchObject({ kind: 'model_routing', allowExplicitList: true });
  });

  /** Set-ups switched off on the server (UPSTREAMS_WRITE_KINDS=model_routing). */
  const setupsOff: UpstreamsMeta = { ...liveOn, writeKinds: ['model_routing'] };
  /** Beta Cloud · vip sells the model and your beta-1 buys from it, but beta-1's model list leaves the model out. Alpha · spare: no account of yours. */
  const addRow = (sharedWith: string[]): MarginRow => ({ ...row, options: [
    row.options[0]!,
    { ...row.options[1]!, account: 'add', addTo: [{ id: '201', name: 'beta-1', sharedWith }] },
    { ...row.options[0]!, group: 'spare', account: 'no' },
  ] });
  const rowOf = (text: string) => [...host.querySelectorAll<HTMLTableRowElement>('.pd-serve-choose tbody tr')].find(item => item.textContent?.includes(text))!;
  const radio = (scope: Element, label: string) => [...scope.querySelectorAll<HTMLButtonElement>('button[role="radio"]')].find(item => item.textContent === label)!;
  /** A plan whose “Add” tick is about these accounts ([id, name]), as the server names them. */
  const askingFor = (accounts: ReadonlyArray<readonly [string, string]>) => ({ ...plan, needsConfirm: [{
    kind: 'add_models' as const, text: 'Add these models to the accounts’ model lists (they leave them out today).',
    items: accounts.map(([, name]) => `Add claude-sonnet-5-5 to ${name}’s model list (it leaves it out today)`), accountIds: accounts.map(([accountId]) => accountId),
  }] });
  const remount = async () => { await act(async () => root.unmount()); root = createRoot(host); client.clear(); };

  it('adds the model to your account there even with set-ups off, and Save waits for the “Add” tick', async () => {
    const ask = askingFor([['201', 'beta-1']]).needsConfirm[0]!;
    vi.mocked(portalApi).mockImplementation(api(setupsOff, {
      '/admin/upstreams/own/plan': (init?: RequestInit) => {
        const request = JSON.parse(String(init?.body)) as { sources?: Array<{ upstreamId: string }> | null; allowAddModels?: boolean };
        if (!request.sources?.some(source => source.upstreamId === beta.id)) return { ...plan, steps: [] };
        // As the server plans it: unticked, beta-1 is left alone; ticked, the model goes into its list.
        return request.allowAddModels
          ? { ...plan, hash: HASH2, needsConfirm: [ask], steps: [step('Add claude-sonnet-5-5 to beta-1’s model list', { call: 'POST /api/v1/admin/accounts/bulk-update' }), step('In claude, send claude-sonnet-5-5 to Beta Cloud · vip first')] }
          : { ...plan, needsConfirm: [ask], steps: [step('In claude, send claude-sonnet-5-5 to Alpha Relay · default first')], warnings: ['beta-1 leaves claude-sonnet-5-5 out of its model list, so it is left alone. Tick “Add” to put claude-sonnet-5-5 in it.'] };
      },
      '/admin/upstreams/own/apply': change('applied', { kind: 'model_routing' }),
    }));
    await show(<ModelRoutingModal group={claude} row={addRow([])} onClose={() => undefined} onNotice={() => undefined} />);
    expect(rowOf('vip').textContent).toContain('Your account');
    expect(rowOf('vip').textContent).toContain('Adds claude-sonnet-5-5 to beta-1');
    expect(rowOf('vip').textContent).not.toContain('Set-ups are not switched on yet on this server.');
    // A provider group with no account of yours still needs a set-up, which is off here.
    expect(rowOf('spare').textContent).toContain('Set-ups are not switched on yet on this server.');
    expect(radio(rowOf('spare'), 'On').disabled).toBe(true);

    expect(radio(rowOf('vip'), 'On').disabled).toBe(false);
    await click(radio(rowOf('vip'), 'On'));
    expect(bodyOf(calls('/admin/upstreams/own/plan').at(-1))).toEqual({ kind: 'model_routing', groupId: '12', model: 'claude-sonnet-5-5', sources: [{ upstreamId: beta.id, group: 'vip', role: 'on' }] });
    expect(host.querySelector('.pd-confirm')?.textContent).toContain('Add claude-sonnet-5-5 to beta-1’s model list (it leaves it out today)');
    // Unticked, Beta would be left out of what Save sends, so Save waits for the tick.
    expect(button('Save').disabled).toBe(true);
    expect(button('Save').title).toBe('Tick “Add” in the preview first, to put claude-sonnet-5-5 in beta-1’s model list.');

    await act(async () => { host.querySelector<HTMLInputElement>('.pd-confirm input')!.click(); });
    await flush();
    expect(bodyOf(calls('/admin/upstreams/own/plan').at(-1)).allowAddModels).toBe(true);
    expect(host.querySelector('.pd-plan')?.textContent).toContain('Add claude-sonnet-5-5 to beta-1’s model list');
    expect(button('Save').disabled).toBe(false);
    await click(button('Save'));
    const body = bodyOf(calls('/admin/upstreams/own/apply')[0]);
    expect(body.planHash).toBe(HASH2);
    expect(body.request).toEqual({ kind: 'model_routing', groupId: '12', model: 'claude-sonnet-5-5', sources: [{ upstreamId: beta.id, group: 'vip', role: 'on' }], allowAddModels: true });
  });

  it('holds Save only while the “Add” tick is about every account a chosen provider group adds to', async () => {
    // This dashboard took the model out of beta-1 earlier, so it is put back without asking; the tick is about alpha-2, Alpha Relay's other account here.
    vi.mocked(portalApi).mockImplementation(api(setupsOff, {
      '/admin/upstreams/own/plan': { ...askingFor([['102', 'alpha-2']]), steps: [step('Put claude-sonnet-5-5 back in beta-1’s model list'), step('In claude, send claude-sonnet-5-5 to Alpha Relay · default and Beta Cloud · vip first')] },
      '/admin/upstreams/own/apply': change('applied', { kind: 'model_routing' }),
    }));
    await show(<ModelRoutingModal group={claude} row={addRow([])} onClose={() => undefined} onNotice={() => undefined} />);
    await click(radio(rowOf('default'), 'On'));
    await click(radio(rowOf('vip'), 'On'));
    expect(host.querySelector('.pd-confirm')?.textContent).toContain('Add claude-sonnet-5-5 to alpha-2’s model list');
    expect(button('Save').disabled).toBe(false);
    expect(button('Save').title).toBe('');
    await click(button('Save'));
    expect(bodyOf(calls('/admin/upstreams/own/apply')[0]).request).toEqual({ kind: 'model_routing', groupId: '12', model: 'claude-sonnet-5-5', sources: [{ upstreamId: id, group: 'default', role: 'on' }, { upstreamId: beta.id, group: 'vip', role: 'on' }] });

    // Two accounts at Beta Cloud · vip: with beta-1 put back, a tick about beta-2 alone does not hold Save; a tick about both does.
    const twoAccounts: MarginRow = { ...row, options: [row.options[0]!, { ...row.options[1]!, account: 'add', addTo: [{ id: '201', name: 'beta-1', sharedWith: [] }, { id: '202', name: 'beta-2', sharedWith: [] }] }] };
    for (const [asked, held] of [[[['202', 'beta-2']], undefined], [[['201', 'beta-1'], ['202', 'beta-2']], 'Tick “Add” in the preview first, to put claude-sonnet-5-5 in the model lists of beta-1 and beta-2.']] as const) {
      await remount();
      vi.mocked(portalApi).mockReset().mockImplementation(api(setupsOff, { '/admin/upstreams/own/plan': askingFor(asked) }));
      await show(<ModelRoutingModal group={claude} row={twoAccounts} onClose={() => undefined} onNotice={() => undefined} />);
      await click(radio(rowOf('vip'), 'On'));
      expect(host.querySelector('.pd-confirm')?.textContent).toContain('Add claude-sonnet-5-5 to beta-2’s model list');
      expect(button('Save').disabled).toBe(Boolean(held));
      expect(button('Save').title).toBe(held ?? '');
    }
  });

  it('holds Save for the “Add” tick in “Let Sub2API decide” as well, where every provider group counts as on', async () => {
    const ask = askingFor([['201', 'beta-1']]).needsConfirm[0]!;
    vi.mocked(portalApi).mockImplementation(api(setupsOff, {
      '/admin/upstreams/own/plan': (init?: RequestInit) => {
        const request = JSON.parse(String(init?.body)) as { sources?: unknown; allowAddModels?: boolean };
        expect(request.sources).toBeNull();
        return request.allowAddModels
          ? { ...plan, hash: HASH2, needsConfirm: [ask], steps: [step('Add claude-sonnet-5-5 to beta-1’s model list', { call: 'POST /api/v1/admin/accounts/bulk-update' })] }
          : { ...plan, needsConfirm: [ask], steps: [], warnings: ['beta-1 leaves claude-sonnet-5-5 out of its model list, so it is left alone. Tick “Add” to put claude-sonnet-5-5 in it.'] };
      },
      '/admin/upstreams/own/apply': change('applied', { kind: 'model_routing' }),
    }));
    await show(<ModelRoutingModal group={claude} row={{ ...addRow([]), routingMode: 'model' }} onClose={() => undefined} onNotice={() => undefined} />);
    await click(button('Let Sub2API decide'));
    expect(host.querySelector('.pd-confirm')?.textContent).toContain('Add claude-sonnet-5-5 to beta-1’s model list (it leaves it out today)');
    expect(button('Save').disabled).toBe(true);
    expect(button('Save').title).toBe('Tick “Add” in the preview first, to put claude-sonnet-5-5 in beta-1’s model list.');

    await act(async () => { host.querySelector<HTMLInputElement>('.pd-confirm input')!.click(); });
    await flush();
    expect(button('Save').disabled).toBe(false);
    await click(button('Save'));
    const body = bodyOf(calls('/admin/upstreams/own/apply')[0]);
    expect(body.planHash).toBe(HASH2);
    expect(body.request).toMatchObject({ kind: 'model_routing', sources: null, allowAddModels: true });
  });

  it('keeps a provider group off, with the reason, when every account of yours there also serves another group', async () => {
    vi.mocked(portalApi).mockImplementation(api(setupsOff));
    await show(<ModelRoutingModal group={claude} row={addRow(['codex'])} onClose={() => undefined} onNotice={() => undefined} />);
    const reason = 'beta-1 also serves your codex group, so its model list is left alone. Give claude its own account at Beta Cloud to serve this model.';
    expect(rowOf('vip').textContent).toContain(reason);
    expect(rowOf('vip').title).toBe(reason);
    expect(rowOf('vip').textContent).not.toContain('Adds claude-sonnet-5-5');
    expect(['Off', 'Backup', 'On'].map(label => radio(rowOf('vip'), label).disabled)).toEqual([true, true, true]);
    await click(rowOf('vip'));
    expect(rowOf('vip').className).not.toContain('pd-serve-on');
    expect(calls('/admin/upstreams/own/plan').some(call => JSON.stringify(bodyOf(call).sources ?? []).includes(beta.id))).toBe(false);
  });

  it('never offers to add the model to an account matched only by its domain: it shows the plan’s reason and keeps it off', async () => {
    vi.mocked(portalApi).mockImplementation(api(setupsOff));
    const reason = 'Add edge.beta.example to Beta Cloud first: beta-1 is matched to it only by its domain.';
    const untrusted: MarginRow = { ...row, options: [row.options[0]!, { ...row.options[1]!, account: 'add', addTo: [{ id: '201', name: 'beta-1', sharedWith: [] }], hostFirst: reason }] };
    await show(<ModelRoutingModal group={claude} row={untrusted} onClose={() => undefined} onNotice={() => undefined} />);
    expect(rowOf('vip').textContent).toContain('Address not listed');
    expect(rowOf('vip').textContent).toContain(reason);
    expect(rowOf('vip').title).toBe(reason);
    expect(rowOf('vip').textContent).not.toContain('Adds claude-sonnet-5-5');
    expect(['Backup', 'On'].map(label => radio(rowOf('vip'), label).disabled)).toEqual([true, true]);
    await click(rowOf('vip'));
    expect(rowOf('vip').className).not.toContain('pd-serve-on');
    expect(calls('/admin/upstreams/own/plan').some(call => JSON.stringify(bodyOf(call).sources ?? []).includes(beta.id))).toBe(false);
  });

  it('says what Sub2API 0.2.26 does with routed accounts (C8)', () => {
    expect(startText.main).toBe('Requests for these models go here first while it has room. The providers serving them today take the overflow and outages.');
    expect(startText.backup).toBe('The providers serving these models today keep them. This one is used when they are all full or unavailable.');
    expect(BACKUP_TEXT).toBe('used when every provider that is on is full or unavailable.');
    expect(NO_BACKUP_TEXT).toBe('Backup is not offered here: Sub2API keeps one in Claude groups only.');
  });
});

describe('deleting a provider that is still in use', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });

  it('lists what is left, links to its changes, and deletes once Check again finds nothing', async () => {
    let deletes = 0;
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      [`/admin/upstreams/${id}`]: (init?: RequestInit) => {
        if (init?.method !== 'DELETE') return detail;
        deletes += 1;
        return deletes === 1 ? failure(409, 'PROVIDER_IN_USE', 'This provider still has keys or accounts this dashboard made.', { items: [{ kind: 'account', id: '345', name: 'alpha-default-claude-x1y2z3' }] }) : { deleted: true };
      },
      [`/admin/upstreams/${id}/made/check`]: [],
    }));
    await page('/admin/providers/list');
    await click(host.querySelector<HTMLButtonElement>(`button[aria-label="Actions for Alpha Relay"]`)!);
    await click([...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === 'Delete')!);
    await click(button('Delete provider'));
    expect(host.querySelector('[role="dialog"] h2')?.textContent).toBe('Alpha Relay is still in use');
    expect(host.querySelector('.pd-in-use')?.textContent).toContain('alpha-default-claude-x1y2z3');
    expect(host.querySelector(`a[href="/admin/providers/log?provider=${id}"]`)?.textContent).toBe('Clean up first');
    await click(button('Check again'));
    expect(calls(`/admin/upstreams/${id}/made/check`)).toHaveLength(1);
    await click(button('Delete provider'));
    expect(deletes).toBe(2);
  });
});

describe('your Sub2API on the My groups fact strip', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });
  const fact = () => [...host.querySelectorAll<HTMLElement>('.pd-fact')].find(item => item.querySelector('.pd-fact-label')?.textContent === 'Your Sub2API');

  it('shows its version, run mode and session binding', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await page('/admin/providers/margins');
    expect(fact()?.querySelector('strong')?.textContent).toBe('0.2.26');
    expect(fact()?.querySelector('small')?.textContent).toBe('Standard mode · session binding on');
  });

  it('warns about simple mode', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own': { ...own, version: null, runMode: 'simple', sessionBinding: null } }));
    await page('/admin/providers/margins');
    expect(fact()?.querySelector('strong')?.textContent).toBe('Version not known');
    expect(fact()?.querySelector('small')?.textContent).toContain('Simple mode · session binding not known');
    expect(fact()?.querySelector('small .pd-text-warning.pd-block')?.textContent).toContain('Your Sub2API runs in simple mode: groups do not limit which accounts serve customers.');
  });
});

describe('settings', () => {
  it('saves the price-test limits, and refuses a test above $5', async () => {
    const saved: DashboardSettings = { revision: 2, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
    const sent: DashboardSettings[] = [];
    vi.mocked(portalApi).mockReset().mockImplementation(api(demoMeta, {
      '/admin/upstreams/settings': (init?: RequestInit) => {
        if (init?.method !== 'PUT') return saved;
        const body = JSON.parse(String(init.body)) as DashboardSettings;
        sent.push(body);
        return { ...body, revision: 3 };
      },
    }));
    await show(<SettingsModal open onClose={() => undefined} />);
    const input = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    expect([input('Most one test may spend').value, input('Daily budget per provider').value, input('Daily budget in all').value]).toEqual(['0.50', '2.00', '10.00']);
    const type = async (element: HTMLInputElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await type(input('Most one test may spend'), '6');
    await click(button('Save'));
    expect(sent).toHaveLength(0);
    expect(host.querySelector('.pd-form-error')?.textContent).toBe('A price test may spend at most $5.');
    await type(input('Most one test may spend'), '1');
    await click(button('Save'));
    expect(sent[0]?.spend).toEqual({ perTestUsd: 1, perProviderDayUsd: 2, globalDayUsd: 10 });
  });
});

describe('a margin that would leave out a provider whose cost is not known', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });
  /** a6api (a marketplace) already serves claude-sonnet-5-5 in claude, at a cost not known yet; Beta Cloud's is known. The engine's margin of Beta Cloud alone is partial. */
  const a6 = { upstreamId: 'a6', upstreamName: 'a6api', group: 'default', role: 'on' as const, model: null, source: null, real: null };
  const partialRow: MarginRow = {
    ...row, routingMode: 'auto', routingRule: null, coverage: 'partial', cost: { input: 1, output: 5 }, costBlended: 2, margin: { ...row.margin, blended: 50 },
    sources: [{ ...a6, share: 50 }, { upstreamId: beta.id, upstreamName: 'Beta Cloud', group: 'vip', share: 50, role: 'on', model: 'claude-sonnet-5-5', source: 'pricing_api', real: { input: 1, output: 5 } }],
  };
  const unknownEffect: ChangeEffect = {
    groupId: '12', groupName: 'claude', model: 'claude-sonnet-5-5',
    before: { cost: null, marginPct: null, servedBy: ['a6api · default', 'Beta Cloud · vip'], unknownCost: ['a6api'] },
    after: { cost: null, marginPct: null, servedBy: ['Alpha Relay · default', 'a6api · default', 'Beta Cloud · vip'], backup: [], unknownCost: ['a6api'] },
  };
  const cells = () => [...host.querySelectorAll<HTMLTableCellElement>('.pd-serve-table tbody tr td')];

  it('says whose cost is not known yet in the set-up dialog, today and after, with no margin, and keeps who serves it', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      '/admin/upstreams/margins': { ...margins, groups: [{ ...claude, rows: [partialRow] }] },
      '/admin/upstreams/own/plan': { ...plan, effects: [unknownEffect] },
    }));
    await setupDialog();
    const [, , today, after] = cells();
    expect(today?.textContent).toContain('a6api’s cost not known yet');
    expect(today?.textContent).toContain('a6api · default, Beta Cloud · vip');
    expect(today?.querySelector('.badge')).toBeNull();
    expect(today?.textContent).not.toMatch(/\d%/);
    expect(after?.textContent).toContain('a6api’s cost not known yet');
    expect(after?.textContent).toContain('Alpha Relay · default, a6api · default, Beta Cloud · vip');
    expect(after?.textContent).not.toMatch(/\d%/);
  });

  it('still shows the margin when every cost is known', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await setupDialog();
    const [, , , after] = cells();
    expect(after?.textContent).toContain('+40.0%');
    expect(host.textContent).not.toContain('not known yet');
  });

  it('says so in a preview’s line and its table, cost included, naming two or more', async () => {
    const two: ChangeEffect = { ...unknownEffect, after: { ...unknownEffect.after, unknownCost: ['a6api', 'Beta Cloud'] } };
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await show(<PlanPreview plan={{ ...plan, effects: [two] }} loading={false} verb="Apply" summary effects />);
    const line = host.querySelector('.pd-effect')!.textContent!;
    expect(line).toContain('a6api’s cost not known yet');
    expect(line).toContain('a6api’s and Beta Cloud’s costs not known yet');
    expect(line).toContain('Not known yet');
    expect(line).not.toMatch(/\$|\d%/);
    const table = host.querySelector('.pd-effects')!.textContent!;
    expect(table).toContain('a6api’s and Beta Cloud’s costs not known yet');
    expect(table).not.toMatch(/\$|\d%/);

    await act(async () => root.unmount()); root = createRoot(host); client.clear();
    await show(<PlanPreview plan={plan} loading={false} verb="Apply" summary effects />);
    expect(host.querySelector('.pd-effect')!.textContent).toMatch(/\+20\.0%.*\+40\.0%/);
    expect(host.textContent).not.toContain('not known yet');
  });

  it('says so for traffic through accounts with no known provider, alone or with a provider', async () => {
    const accounts: ChangeEffect = { ...unknownEffect, before: { ...unknownEffect.before, unknownCost: [], unknownShare: 30 }, after: { ...unknownEffect.after, unknownShare: 30 } };
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await show(<PlanPreview plan={{ ...plan, effects: [accounts] }} loading={false} verb="Apply" summary effects />);
    const line = host.querySelector('.pd-effect')!.textContent!;
    expect(line).toContain('Cost of accounts with no known provider not known yet');
    expect(line).toContain('Costs of a6api and accounts with no known provider not known yet');
    expect(line).not.toMatch(/\$|\d%/);
  });

  it('My groups shows the same row the same way: no partial cost or margin, and no margin range that counts it', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/margins': { ...margins, groups: [{ ...claude, rows: [partialRow] }] } }));
    await page('/admin/providers/margins');
    const cells = [...host.querySelectorAll<HTMLTableCellElement>('.pd-margin-table tbody tr td')];
    expect(cells[3]?.textContent).toBe('Not known yet');
    expect(cells[3]?.querySelector('.pd-partial')?.getAttribute('title')).toBe('Known cost: Beta Cloud · vip (50%) only. a6api’s cost not known yet.');
    expect(cells[4]?.textContent).toBe('a6api’s cost not known yet');
    expect(cells[4]?.querySelector('.badge')).toBeNull();
    expect(cells[6]?.textContent).not.toContain('Already the cheapest');
    expect(host.querySelector('.pd-group-head')!.textContent).not.toContain('margin ');
  });
});
