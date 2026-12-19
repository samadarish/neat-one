// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppliedChange, ChangeEffect, ChangePlan, ChangeStep, DashboardSettings, MarginGroup, MarginReport, MarginRow, ModelTest, ModelTestResult, OwnPlatform, ProbePlan,
  ProbeResult, ProbeRunPlan, Realised, RouteTestResult, UndoPlan, Upstream, UpstreamDetail, UpstreamsMeta,
} from '@kineticrouter/portal-contract/upstreams';
import { PARALLEL_TEST_REQUESTS } from '@kineticrouter/portal-contract/upstreams';
import { PortalApiError, portalApi } from '../lib/api';
import { ProvidersLayout } from './pages/ProvidersLayout';
import { ProvidersPage } from './pages/ProvidersPage';
import { ProviderDetailPage } from './pages/ProviderDetailPage';
import { ModelRoutingModal, BACKUP_TEXT, NO_BACKUP_TEXT } from './components/ModelRoutingModal';
import { MAX_PROBE_ITEMS, ProbeModal } from './components/ProbeModal';
import { SettingsModal } from './components/SettingsModal';
import { SetupModal, startText, type SetupPreset } from './components/SetupModal';
import { PlanPreview, StepsFold, stepsNeedALook, stepsOutcomeText } from './components/ChangeSteps';
import { Toast } from './components/Toast';
import { elapsedText, progressOf } from './components/SendProgress';
import { openHref } from './components/Layout';
import { LOG_PAGE } from './pages/ChangeLogPage';
import { UndoModal } from './components/UndoModal';
import { changeLogItems } from './lib/attention';
import { changeTiming, outcomeText } from './lib/changes';
import { TEST_WAIT_MS } from './lib/upstreams';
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
/** Alpha Relay · default serves the sample model already (account 'yes'), so it shows in use: these tests set up a provider group that does not serve it yet. */
const notServingYet = (report: MarginReport): MarginReport => ({ ...report, groups: report.groups.map(group => ({ ...group, rows: group.rows.map(item => ({ ...item, options: item.options.map(option => option.upstreamId === id && option.account === 'yes' ? { ...option, account: 'no' as const } : option) })) })) });
const setupDialog = (onClose = vi.fn(), onNotice = vi.fn()) => {
  const plain = vi.mocked(portalApi).getMockImplementation();
  if (plain) vi.mocked(portalApi).mockImplementation(async (path: string, init?: RequestInit) => {
    const reply = await plain(path, init);
    return path === '/admin/upstreams/margins' ? notServingYet(reply as MarginReport) : reply;
  });
  return show(<SetupModal preset={{ upstreamId: id, upstreamName: 'Alpha Relay', group: 'default', groupId: '12', turnOn: ['claude-sonnet-5-5'] }} onClose={onClose} onNotice={onNotice} />);
};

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

describe('which models the set-up dialog starts with (13 Dec 2026)', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });
  // In claude: claude-sonnet-5-5 uses Alpha Relay · default already; claude-haiku-5 and claude-opus-5 do not (opus: an account of it leaves the model out).
  const served = { ...row, options: [row.options[0]!, row.options[1]!] };
  const fresh: MarginRow = { ...row, model: 'claude-haiku-5', catalogModelId: 'claude-haiku-5', options: [{ ...row.options[0]!, account: 'no' }, row.options[1]!] };
  const left: MarginRow = { ...row, model: 'claude-opus-5', catalogModelId: 'claude-opus-5', options: [{ ...row.options[0]!, account: 'add', addTo: [{ id: '345', name: 'alpha-main', sharedWith: [] }] }, row.options[1]!] };
  const three = { ...margins, groups: [{ ...claude, rows: [served, fresh, left] }] };
  const switchOf = (model: string) => host.querySelector<HTMLButtonElement>(`.pd-serve-table [role="switch"][aria-label$="${model}"], .pd-serve-table [role="switch"][aria-label^="${model} "]`)!;
  const rowOf = (model: string) => [...host.querySelectorAll<HTMLTableRowElement>('.pd-serve-table tbody tr')].find(item => item.textContent?.includes(model))!;
  const open = (preset: Partial<SetupPreset> = {}, report = three) => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/margins': report }));
    return show(<SetupModal preset={{ upstreamId: id, upstreamName: 'Alpha Relay', group: 'default', groupId: '12', ...preset }} onClose={() => undefined} onNotice={() => undefined} />);
  };

  it('shows what the provider group serves already on and locked, and starts everything else off', async () => {
    await open();
    expect(switchOf('claude-sonnet-5-5').getAttribute('aria-checked')).toBe('true');
    expect(switchOf('claude-sonnet-5-5').disabled).toBe(true);
    expect(switchOf('claude-sonnet-5-5').getAttribute('aria-label')).toBe('claude-sonnet-5-5 uses Alpha Relay · default already');
    expect(rowOf('claude-sonnet-5-5').textContent).toContain('In use already, left as it is');
    expect(switchOf('claude-haiku-5').getAttribute('aria-checked')).toBe('false');
    expect(switchOf('claude-opus-5').getAttribute('aria-checked')).toBe('false');
    expect(host.querySelector('.pd-setup-count')?.textContent).toBe('1 of these models use Alpha Relay · default already: they show on and stay as they are. Switch on the models to add.');
    expect(host.querySelector('.pd-form-error')).toBeNull();
    // Nothing to add yet: no preview, and Set up waits.
    expect(calls('/admin/upstreams/own/plan')).toHaveLength(0);
    expect(button('Set up').disabled).toBe(true);
    // Clicking the row in use changes nothing.
    await click(rowOf('claude-sonnet-5-5'));
    expect(switchOf('claude-sonnet-5-5').getAttribute('aria-checked')).toBe('true');
    expect(calls('/admin/upstreams/own/plan')).toHaveLength(0);

    await click(switchOf('claude-haiku-5'));
    expect(switchOf('claude-haiku-5').getAttribute('aria-checked')).toBe('true');
    expect(host.querySelector('.pd-setup-count')?.textContent).toContain('1 model to add.');
    // Only the model switched on is set up; the one in use is not sent again.
    expect(bodyOf(calls('/admin/upstreams/own/plan').at(-1))).toMatchObject({ kind: 'setup', models: ['claude-haiku-5'] });
  });

  it('marks the suggested models, switches on only the one whose Set up was pressed, and offers to switch on the rest', async () => {
    await open({ models: ['claude-sonnet-5-5', 'claude-haiku-5', 'claude-opus-5'], turnOn: ['claude-opus-5'] });
    expect(switchOf('claude-opus-5').getAttribute('aria-checked')).toBe('true');
    expect(switchOf('claude-haiku-5').getAttribute('aria-checked')).toBe('false');
    expect(rowOf('claude-haiku-5').textContent).toContain('Suggested');
    // One in use is never "suggested": it is used already.
    expect(rowOf('claude-sonnet-5-5').textContent).not.toContain('Suggested');
    await click(button('Switch on the suggested one'));
    expect(switchOf('claude-haiku-5').getAttribute('aria-checked')).toBe('true');
    expect(bodyOf(calls('/admin/upstreams/own/plan').at(-1)).models).toEqual(['claude-haiku-5', 'claude-opus-5']);
  });

  it('says there is nothing to add when every model is in use, and Change opens the model’s provider chooser', async () => {
    await open({ turnOn: ['claude-sonnet-5-5'] }, { ...margins, groups: [{ ...claude, rows: [served] }] });
    expect(host.querySelector('.pd-setup-count')?.textContent).toBe('Every one of these models uses Alpha Relay · default already, so there is nothing to add. To change how one is served, press Change on its row.');
    expect(button('Set up').disabled).toBe(true);
    expect(calls('/admin/upstreams/own/plan')).toHaveLength(0);
    await click(button('Change', rowOf('claude-sonnet-5-5')));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('claude-sonnet-5-5 in claude');
    expect(host.textContent).toContain('Which providers serve this model in your claude group');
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
    expect(host.querySelector('.pd-source-line')?.textContent).toContain('Dashboard changes only. Syncs are excluded.');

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

describe('small things that make it easier (12 Dec 2026)', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); window.localStorage.clear(); });
  afterEach(() => { window.localStorage.clear(); });
  const compareView = { generatedAt: now, blend: { input: 3, output: 1 }, usdPerCny: 7.2, sellingGroup: null, rows: [], unmatched: [], unmatchedTotal: 0, charged: [], marketplaces: [], filter: { model: null, upstreamId: null, shown: 5 } };
  const overviewApi = (extra: Record<string, Answer> = {}) => api(liveOn, { '/admin/upstreams/margins?view=overview': margins, '/admin/upstreams/own?view=overview': own, '/admin/upstreams/own/log?view=overview': [], '/admin/upstreams/compare?view=overview': { ...compareView, moves: [] }, '/admin/upstreams/changes': [], ...extra });
  const press = async (key: string, target: EventTarget = document.body) => { await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); }); await flush(); };
  /** Opens another page as a new visit (the router keeps its first address otherwise); the browser's storage and the query cache stay. */
  const visit = async (path: string) => { await act(async () => root.unmount()); root = createRoot(host); await page(path); };

  it('goes back to the Providers list as it was left, and steps to the previous and next provider in it, on the same tab', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { [`/admin/upstreams/${beta.id}`]: { ...detail, upstream: beta } }));
    await page('/admin/providers/list?sort=name&view=table');
    await visit(`/admin/providers/${id}?tab=routes`);
    expect(host.querySelector('.pd-back')?.getAttribute('href')).toBe('/admin/providers/list?sort=name&view=table');
    const stepper = host.querySelector<HTMLElement>('.pd-stepper');
    expect(stepper?.textContent).toContain('1 of 2');
    expect(stepper?.querySelector('a[aria-label="Next provider"]')?.getAttribute('href')).toBe(`/admin/providers/${beta.id}?tab=routes`);
    expect(stepper?.querySelector('a[aria-label="Previous provider"]')).toBeNull();
    // ] steps to the next one; not while typing.
    const field = document.createElement('input'); host.append(field);
    await press(']', field);
    expect(host.querySelector('.pd-detail-header h1')?.textContent).toBe('Alpha Relay');
    await press(']');
    expect(host.querySelector('.pd-detail-header h1')?.textContent).toBe('Beta Cloud');
    expect(host.querySelector('.pd-stepper')?.textContent).toContain('2 of 2');
  });

  it('shows no arrows for a provider that is not in the list last shown', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await page(`/admin/providers/${id}`);
    expect(host.querySelector('.pd-stepper')).toBeNull();
    expect(host.querySelector('.pd-back')?.getAttribute('href')).toBe('/admin/providers/list');
  });

  it('names the browser tab after the provider or the view', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await page(`/admin/providers/${id}`);
    expect(document.title).toContain('Alpha Relay · Providers');
    await visit('/admin/providers/log');
    expect(document.title).toContain('Change log · Providers');
  });

  it('puts providers that need you first when asked', async () => {
    const failing: Upstream = { ...beta, lastSync: { ...beta.lastSync, status: 'error', message: 'Sign-in refused' } };
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams': [upstream, failing] }));
    await page('/admin/providers/list?sort=attention');
    expect([...host.querySelectorAll('.pd-pcard-open')].map(link => link.textContent)).toEqual(['Beta Cloud', 'Alpha Relay']);
  });

  it('goes to the page’s search with /, but not while typing', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await page('/admin/providers/log');
    const search = host.querySelector<HTMLInputElement>('.pd-search input')!;
    await press('/');
    expect(document.activeElement).toBe(search);
    search.blur();
    const field = document.createElement('input'); host.append(field); field.focus();
    await press('/', field);
    expect(document.activeElement).toBe(field);
  });

  it('keeps the layout and the prices shown of Groups & prices in the address', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await page(`/admin/providers/${id}?layout=models&prices=listed`);
    expect(host.querySelector('.pd-by-model')).not.toBeNull();
    expect(host.querySelector('[aria-label="Prices shown"] button[aria-pressed="true"], [aria-label="Prices shown"] [aria-checked="true"]')?.textContent).toContain('Listed');
  });

  it('marks the dashboard’s own test requests in the usage logs', async () => {
    const log = { id: 'l1', at: now, upstreamId: id, group: 'default', model: 'claude-sonnet-5-5', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0.001, multiplier: 1 };
    vi.mocked(portalApi).mockImplementation(api(liveOn, { [`/admin/upstreams/${id}/logs`]: { items: [{ ...log, test: true }, { ...log, id: 'l2' }], total: 2 } }));
    await page(`/admin/providers/${id}?tab=logs`);
    const rows = [...host.querySelectorAll('.pd-stack .data-table tbody tr')];
    expect(rows.map(item => item.querySelector('td')?.textContent?.includes('Test'))).toEqual([true, false]);
  });

  it('finds the models to act on in My groups, and copies a model name without opening its row', async () => {
    const losing: MarginRow = { ...row, model: 'claude-opus-5-5', cost: { input: 1, output: 5 }, coverage: 'full', margin: { input: -10, output: -10, cacheRead: null, cacheWrite: null, blended: -10 }, costBlended: 2, routingMode: 'auto', routingRule: null };
    const cheaper: MarginRow = { ...row, model: 'claude-haiku-5-5', cost: { input: 0.1, output: 0.5 }, coverage: 'full', margin: { input: 50, output: 50, cacheRead: null, cacheWrite: null, blended: 50 }, costBlended: 0.2, routingMode: 'auto', routingRule: null,
      alternative: { upstreamId: beta.id, upstreamName: 'Beta Cloud', group: 'vip', realBlended: 0.1, marginPct: 80 } };
    const groups = [{ ...claude, rows: [row, losing, cheaper] }, { ...codex, rows: [{ ...cheaper, groupId: '11', model: 'gpt-5.5', alternative: null }] }];
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/margins': { ...margins, groups }, '/admin/upstreams/own': { ...own, groups: groups.map(group => group.group) } }));
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await page('/admin/providers/margins');
    const chips = () => Object.fromEntries([...host.querySelectorAll<HTMLButtonElement>('.pd-groups-chips .pd-chip')].map(chip => [chip.textContent!.replace(/\s*\d+$/, '').trim(), chip]));
    const shownModels = () => [...host.querySelectorAll('.pd-margin-table tbody .pd-model .mono')].map(cell => cell.textContent);
    expect(Object.fromEntries(Object.entries(chips()).map(([name, chip]) => [name, chip.querySelector('b')?.textContent]))).toEqual({ All: '4', 'Losing money': '1', 'Cost unknown': '1', 'Cheaper source': '1' });

    await click(chips()['Losing money']!);
    expect(shownModels()).toEqual(['claude-opus-5-5']);
    // The other group has nothing to show, so it is left out.
    expect(host.querySelectorAll('.pd-group-card')).toHaveLength(1);
    await click(chips()['Cheaper source']!);
    expect(shownModels()).toEqual(['claude-haiku-5-5']);
    await click(chips()['Cheaper source']!);
    expect(shownModels()).toHaveLength(4);

    const find = host.querySelector<HTMLInputElement>('.pd-groups-bar .pd-search input')!;
    await act(async () => { const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!; setter.call(find, 'gpt'); find.dispatchEvent(new Event('input', { bubbles: true })); });
    await flush();
    expect(shownModels()).toEqual(['gpt-5.5']);
    expect(host.querySelector('.pd-groups-bar')?.textContent).toContain('1 of 4 models');

    await click(host.querySelector<HTMLButtonElement>('.pd-margin-table .pd-copy')!);
    expect(writeText).toHaveBeenCalledWith('gpt-5.5');
    expect(host.querySelector('.modal-layer')).toBeNull();
    expect(host.querySelector('.pd-copy')?.getAttribute('aria-label')).toBe('Copied');

    writeText.mockRejectedValueOnce(new Error('Clipboard unavailable'));
    await click(host.querySelector<HTMLButtonElement>('.pd-margin-table .pd-copy')!);
    const manual = host.querySelector<HTMLInputElement>('input[aria-label="Copy manually"]')!;
    expect(manual.value).toBe('gpt-5.5');
    expect([manual.selectionStart, manual.selectionEnd]).toEqual([0, manual.value.length]);
    expect(host.querySelector('.modal-layer')).toBeNull();
  });

  it('shows the change log 50 at a time, newest first, and always the change linked to', async () => {
    const many = Array.from({ length: LOG_PAGE + 12 }, (_, index) => change('applied', { id: `c${index}`, title: `Change ${index}`, at: minutesAgo(index) }));
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/log': many }));
    await page('/admin/providers/log');
    const rows = () => host.querySelectorAll('.pd-log-table > tbody > tr[id^="change-"]').length;
    expect(rows()).toBe(LOG_PAGE);
    expect(host.querySelector('.pd-more')?.textContent).toContain(`Showing the newest ${LOG_PAGE} of ${LOG_PAGE + 12}`);
    await click(button('Show 12 more'));
    expect(rows()).toBe(LOG_PAGE + 12);
    expect(host.querySelector('.pd-more')).toBeNull();

    await visit(`/admin/providers/log?change=c${LOG_PAGE + 5}`);
    expect(rows()).toBe(LOG_PAGE + 6);
    expect(host.querySelector(`#change-c${LOG_PAGE + 5}`)).not.toBeNull();
  });

  it('calculates the profit caption from requests with known costs', async () => {
    const total = { ...realised, revenue: 50, unknownCostRequests: 3, unknownCostRevenue: 12, cost: 14, profit: 24 };
    vi.mocked(portalApi).mockImplementation(overviewApi({ '/admin/upstreams/margins?view=overview': { ...margins, total } }));
    await page('/admin/providers');
    const card = host.querySelector('.stats-grid .stat-card');
    expect(card?.textContent).toContain('$24.00');
    expect(card?.textContent).toContain('$38.00 earned − $14.00 paid');
    expect(host.textContent).toContain('3 requests excluded');
  });

  it('shows the balance at providers on the Overview, and lists only the providers that need you most', async () => {
    const providers = Array.from({ length: 10 }, (_, index) => sampleUpstream(`p${index}-000000`, `Provider ${String(index).padStart(2, '0')}`));
    const runway = providers.map((item, index) => ({ upstreamId: item.id, upstreamName: item.name, balanceUsd: 10, balanceAt: now, stale: false, spentSinceUsd: 0, estimateUsd: 10, perDay24hUsd: 1, perDay7dUsd: 1, perDayUsd: 1, basis: '7d', unknownCostRequests: 0,
      daysLeft: index === 9 ? 1 : 10, emptyAt: null, status: index === 9 ? 'critical' : 'ok', failingSince: null }));
    vi.mocked(portalApi).mockImplementation(overviewApi({ '/admin/upstreams': providers, '/admin/upstreams/runway': runway }));
    await page('/admin/providers');
    const balanceCard = [...host.querySelectorAll('.stat-card')].find(card => card.textContent?.includes('Provider balances'));
    expect(balanceCard?.textContent).toContain('$100.00');
    expect(balanceCard?.textContent).toContain('1 needs a top-up soon');
    expect(balanceCard?.textContent).toContain('about $10.00 spent a day');
    expect([...host.querySelectorAll('.stat-card')].some(card => card.textContent?.includes('Needs attention'))).toBe(false);
    const listed = [...host.querySelectorAll('.pd-overview-side .pd-mini-list')].at(-1)!;
    const names = [...listed.querySelectorAll('tbody .pd-model')].map(cell => cell.textContent);
    // The one running out comes first; 8 are listed, and a link leads to the rest.
    expect(names).toHaveLength(8);
    expect(names[0]).toBe('Provider 09');
    expect(listed.querySelector('.pd-mini-more a')?.textContent).toContain('2 more');
  });

  it('hides an amber or blue item of Needs attention for a week, never a red one, and shows it again', async () => {
    const failing: Upstream = { ...beta, lastSync: { ...beta.lastSync, status: 'error', message: 'Sign-in refused' } };
    const missing: Upstream = { ...upstream, counts: { ...upstream.counts, missing: 3 } };
    vi.mocked(portalApi).mockImplementation(overviewApi({ '/admin/upstreams': [missing, failing] }));
    await page('/admin/providers');
    const items = () => [...host.querySelectorAll('.pd-attn > .pd-attn-list > .pd-attn-item')];
    const before = items();
    expect(before.length).toBeGreaterThan(1);
    // Red items have no Hide.
    for (const item of before.filter(entry => entry.classList.contains('danger'))) expect(item.querySelector('.pd-attn-hide')).toBeNull();
    const hideable = before.find(entry => !entry.classList.contains('danger'))!;
    const title = hideable.querySelector('strong')!.textContent;
    await click(hideable.querySelector<HTMLButtonElement>('.pd-attn-hide')!);
    expect(items().map(item => item.querySelector('strong')!.textContent)).not.toContain(title);
    expect(host.querySelector('.pd-attn-hidden')?.textContent).toContain('1 hidden for a week');
    expect(JSON.parse(window.localStorage.getItem('kineticrouter-providers-hidden-attention')!)).toEqual(expect.any(Object));

    // Still hidden after coming back.
    await visit('/admin/providers/list');
    await visit('/admin/providers');
    expect(items().map(item => item.querySelector('strong')!.textContent)).not.toContain(title);
    await click(host.querySelector<HTMLButtonElement>('.pd-attn-hidden > .pd-link')!);
    await click(host.querySelector<HTMLButtonElement>('.pd-attn-hidden .pd-attn-hide')!);
    expect(items().map(item => item.querySelector('strong')!.textContent)).toContain(title);
    expect(host.querySelector('.pd-attn-hidden')).toBeNull();
  });
});

describe('provider addresses open in a new tab', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });
  const opens = (link: HTMLAnchorElement | null | undefined) => link && [link.getAttribute('href'), link.target, link.rel, link.textContent];

  it('links the panel address under the provider’s name', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await page(`/admin/providers/${id}`);
    expect(opens(host.querySelector<HTMLAnchorElement>('.pd-detail-header a.pd-open-link'))).toEqual([`${panel}/`, '_blank', 'noopener noreferrer', panel]);
    expect(host.querySelector('.pd-detail-header a.pd-open-link')?.getAttribute('title')).toBe(`Open ${panel}/ in a new tab`);
  });

  it('links each API address', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await page(`/admin/providers/${id}?tab=routes`);
    const routes = [...host.querySelectorAll<HTMLAnchorElement>('.pd-route-address a.pd-open-link')];
    expect(routes.map(link => link.getAttribute('href'))).toEqual(expect.arrayContaining([`${panel}/`, `${cdn}/`]));
    expect(routes.every(link => link.target === '_blank' && link.rel === 'noopener noreferrer')).toBe(true);
  });

  it('links the address on the provider list', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await page('/admin/providers/list');
    const listed = host.querySelector<HTMLAnchorElement>('a.pd-open-link');
    expect(opens(listed)?.slice(0, 2)).toEqual([`${panel}/`, '_blank']);
  });

  it('shows anything but an http or https address as plain text', () => {
    expect(openHref('https://shep-api.com')).toBe('https://shep-api.com/');
    expect(openHref('javascript:alert(1)')).toBeNull();
    expect(openHref('not an address')).toBeNull();
    expect(openHref('https://user:pass@example.org/')).toBeNull();
    expect(openHref(null)).toBeNull();
  });
});

describe('deleting paused accounts', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });

  it('lists the paused accounts with those made here switched on, previews them, and deletes them as a change that cannot be undone', async () => {
    const made = { ...account(2), name: 'aicoder-0-05-moonshot-kimi-6ksmka', schedulable: false, requests: 23, madeHere: { at: minutesAgo(600), keyName: 'kr-claude-abc', keyHint: 'sk-…ab12', models: ['claude-sonnet-5-5'] } };
    const byHand = { ...account(3), schedulable: false };
    const deleted = change('applied', { id: 'c9', kind: 'remove_accounts', title: `Delete ${made.name}`, detail: `${made.name}.`, undo: { possible: false, reason: 'Deleted accounts and keys cannot be brought back.', steps: [] } });
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      '/admin/upstreams/own': { ...own, accounts: [account(1), made, byHand] },
      '/admin/upstreams/own/plan': { ...plan, title: `Delete ${made.name}`, steps: [step(`Delete the account ${made.name}`, { call: 'DELETE /api/v1/admin/accounts/102' })], effects: [], warnings: ['A delete cannot be undone.'] },
      '/admin/upstreams/own/apply': deleted,
    }));
    await show(<Routes><Route path="/admin/providers" element={<ProvidersLayout />}><Route path="accounts" element={<ProvidersPage view="accounts" />} /></Route></Routes>, '/admin/providers/accounts');
    await click(button('Delete paused (2)'));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Delete paused accounts');
    // Made here: on. Made in Sub2API: off, since its key may still be used elsewhere.
    const switches = [...dialog.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    expect(switches.map(item => [item.getAttribute('aria-label'), item.getAttribute('aria-checked')])).toEqual([[`Delete ${made.name}`, 'true'], ['Delete alpha-3', 'false']]);
    expect(dialog.textContent).toContain('made here · key kr-claude-abc');
    expect(dialog.textContent).toContain('made in Sub2API: its key stays on the provider’s panel');
    expect(bodyOf(calls('/admin/upstreams/own/plan').at(-1))).toEqual({ kind: 'remove_accounts', accountIds: ['102'] });
    expect(dialog.textContent).toContain(`Delete the account ${made.name}`);
    // Switching the other one on previews both; off again, one.
    await click(switches[1]!);
    await flush();
    expect(bodyOf(calls('/admin/upstreams/own/plan').at(-1))).toEqual({ kind: 'remove_accounts', accountIds: ['102', '103'] });
    expect(button('Delete 2', dialog)).toBeTruthy();
    await click(switches[1]!);
    await flush();
    await click(button('Delete 1', dialog));
    await flush();
    expect(bodyOf(calls('/admin/upstreams/own/apply')[0])).toMatchObject({ request: { kind: 'remove_accounts', accountIds: ['102'] }, planHash: HASH });
    // Said, with no Undo: a delete cannot be undone.
    expect(host.textContent).toContain(`Delete ${made.name}. ${made.name}.`);
    expect(buttons().some(item => item.textContent?.trim() === 'Undo')).toBe(false);
  });

  it('offers nothing when no account is paused', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn));
    await show(<Routes><Route path="/admin/providers" element={<ProvidersLayout />}><Route path="accounts" element={<ProvidersPage view="accounts" />} /></Route></Routes>, '/admin/providers/accounts');
    expect(host.querySelector('.pd-accounts')).not.toBeNull();
    expect(buttons().some(item => item.textContent?.includes('Delete paused'))).toBe(false);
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
    // The missing price and the group's check start ticked: Send waits for their run to be worked out.
    expect(button('Send 3 test requests').disabled).toBe(true);
    await act(async () => { release(runPlan([{ group: 'default', model: 'claude-sonnet-5-5' }, { group: 'default', model: 'claude-haiku-5' }], HASH2)); });
    await flush();
    expect(button('Send 3 test requests').disabled).toBe(false);
    expect(host.textContent).toContain('Budget left today');
    expect(host.querySelector('.pd-budget')?.textContent).toBe('$1.40 at this provider, $8.10 in all');
    // Untick the check: the run is worked out again, and Send sends that one.
    await act(async () => { host.querySelectorAll<HTMLInputElement>('.pd-probe-row input')[1]!.click(); });
    await flush();
    expect(calls(`/admin/upstreams/${id}/probe/plan`)).toHaveLength(2);
    expect(button('Send 2 test requests').disabled).toBe(false);
    await click(button('Send 2 test requests'));
    const sent = calls(`/admin/upstreams/${id}/probe`).find(call => (call[1] as RequestInit | undefined)?.method === 'POST');
    const body = bodyOf(sent);
    expect(body.planHash).toBe(HASH);
    expect(body.clientToken).toMatch(TOKEN);
    expect(body.items).toHaveLength(1);
    expect(body).not.toHaveProperty('deleteKeys');
    expect(sent?.[2]).toBe(TEST_WAIT_MS);
  });

  it('in trial mode, Send is off with the reason for a provider off the list, and works for one on it; Cancel stays (maticai, 7 Dec 2026)', async () => {
    const answers = { [`/admin/upstreams/${id}/probe`]: probePlan, [`/admin/upstreams/${id}/probe/plan`]: (init?: RequestInit) => runPlan((JSON.parse(String(init?.body)) as { items: Array<{ group: string; model: string }> }).items, HASH) };
    vi.mocked(portalApi).mockImplementation(api({ ...liveOn, trial: { groups: ['44'], accounts: ['52'], providers: ['apikl-bd8909'] } }, answers));
    await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
    const reason = `Trial mode: Alpha Relay isn’t on the trial list (UPSTREAMS_WRITE_ALLOW), so test requests to it are refused. Add provider:${id} to the list to test it.`;
    expect(button('Send 3 test requests').disabled).toBe(true);
    expect(button('Send 3 test requests').title).toBe(reason);
    expect(host.querySelector('.pd-writes-off')?.textContent?.trim()).toBe(reason);
    expect(button('Cancel').disabled).toBe(false);
    await click(button('Send 3 test requests'));
    expect(calls(`/admin/upstreams/${id}/probe`).filter(call => (call[1] as RequestInit | undefined)?.method === 'POST')).toHaveLength(0);

    await act(async () => root.unmount()); root = createRoot(host); client.clear();
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...liveOn, trial: { groups: [], accounts: [], providers: [id] } }, answers));
    await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
    expect(button('Send 3 test requests').disabled).toBe(false);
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

  it('lets you choose the format of a group type the dashboard doesn’t know, once for every group of it, and ticks what it can test then (aicoder, 10 Dec 2026)', async () => {
    const sub2api: Upstream = { ...upstream, platform: 'sub2api' };
    const ask = 'The panel says this group’s type is “raccoon”, which the dashboard doesn’t know. Choose its format in Test prices to test it.';
    const unpicked: ProbePlan = { ...probePlan, platform: 'sub2api', candidates: [
      probePlan.candidates[0]!,
      { group: 'Domestic', model: 'deepseek-flash', reason: 'missing', requests: 2, estimateUsd: 0.0001, skip: ask, format: { type: 'raccoon', api: null, picked: null } },
      { group: 'Domestic-2', model: 'glm-5.3', reason: 'spot_check', requests: 1, estimateUsd: 0.0001, skip: ask, format: { type: 'raccoon', api: null, picked: null } },
      { group: 'Domestic', model: 'claude-opus-5-5', reason: 'known', requests: 1, estimateUsd: 0.0001, format: { type: 'raccoon', api: 'messages', picked: 'name' } },
      { group: 'Official', model: 'gpt-6-astra', reason: 'known', requests: 1, estimateUsd: 0.0001, format: { type: 'cn_pool', api: 'chat_completions', picked: 'logs', seenIn: 'Official' } },
    ] };
    const picked: ProbePlan = { ...unpicked, candidates: unpicked.candidates.map(({ skip, ...candidate }) => candidate.format?.type === 'raccoon'
      ? { ...candidate, format: { type: 'raccoon', api: 'messages', picked: 'yours' } } : { ...candidate, ...(skip ? { skip } : {}) }) };
    let answer = unpicked;
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      [`/admin/upstreams/${id}/probe`]: () => answer,
      [`/admin/upstreams/${id}/probe/plan`]: (init?: RequestInit) => runPlan((JSON.parse(String(init?.body)) as { items: Array<{ group: string; model: string }> }).items, HASH),
      [`/admin/upstreams/${id}/test-format`]: (init?: RequestInit) => (answer = (JSON.parse(String(init?.body)) as { api: string | null }).api ? picked : unpicked),
    }));
    await show(<ProbeModal upstream={sub2api} open onClose={() => undefined} onDone={() => undefined} />);
    const lines = () => [...host.querySelectorAll<HTMLElement>('.pd-probe-formats .pd-probe-format')];
    const checked = (line: HTMLElement) => [...line.querySelectorAll('[role="radio"]')].map(radio => radio.getAttribute('aria-checked'));
    // One line per type: raccoon waits for a choice (its Claude model goes by its name meanwhile); cn_pool was picked from the logs.
    expect(lines().map(line => line.textContent)).toEqual([
      '“raccoon” 2 groups · 3 modelsNot picked yet: 2 models can’t be tested until you choose. Claude and OpenAI models go by their name meanwhile.ClaudeOpenAI',
      '“cn_pool” 1 group · 1 modelPicked from Alpha Relay’s logs: requests in “Official” came in as OpenAI’s format (/v1/chat/completions).ClaudeOpenAI',
    ]);
    expect(lines().map(checked)).toEqual([['false', 'false'], ['false', 'true']]);
    const row = (model: string) => [...host.querySelectorAll<HTMLLabelElement>('.pd-probe-row')].find(item => item.textContent?.includes(model))!;
    expect(row('deepseek-flash').className).toContain('disabled');
    expect(row('deepseek-flash').textContent).toContain(ask);
    expect(row('deepseek-flash').querySelector('input')!.checked).toBe(false);

    // Claude for every raccoon group: saved once, and the models it can now test are ticked (not the one only offered to test again).
    await click(button('Claude', lines()[0]!));
    const sent = calls(`/admin/upstreams/${id}/test-format`);
    expect(sent).toHaveLength(1);
    expect((sent[0]![1] as RequestInit).method).toBe('PUT');
    expect(bodyOf(sent[0])).toEqual({ type: 'raccoon', api: 'messages' });
    expect(lines()[0]!.textContent).toContain('Your choice: Claude’s format (/v1/messages).');
    expect(checked(lines()[0]!)).toEqual(['true', 'false']);
    expect(['deepseek-flash', 'glm-5.3'].map(model => [row(model).className.includes('disabled'), row(model).querySelector('input')!.checked])).toEqual([[false, true], [false, true]]);
    expect(button('Send 5 test requests')).toBeDefined();
    // Automatic forgets the choice.
    await click(button('Automatic', lines()[0]!));
    expect(bodyOf(calls(`/admin/upstreams/${id}/test-format`).at(-1))).toEqual({ type: 'raccoon', api: null });
    expect(lines()[0]!.textContent).toContain('Not picked yet');
    expect(maybeButton('Automatic', lines()[0]!)).toBeUndefined();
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
    expect(host.textContent).toContain('If automatic deletion fails, use Clean up in the change log.');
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
    expect(button('Send 3 test requests').disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(limit, '0.20');
      limit.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(bodyOf(calls(`/admin/upstreams/${id}/probe/plan`).at(-1)).maxSpendUsd).toBe(0.2);
    await click(button('Send 3 test requests'));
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

    it('ticks the missing prices and one check per group, plans the first 50, and shows the rest as later runs of the same Send', async () => {
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      expect(boxes('Missing prices').filter(box => box.checked)).toHaveLength(70);
      expect(row('image-1').querySelector('input')!.checked).toBe(false);
      expect(row('image-1').querySelector('input')!.disabled).toBe(true);
      expect(boxes('Check a listed price').every(box => box.checked)).toBe(true);
      const request = bodyOf(calls(planPath).at(-1));
      expect(request.items).toHaveLength(MAX_PROBE_ITEMS);
      expect(request.items).toEqual(pairs(missing.slice(0, MAX_PROBE_ITEMS)));
      expect(calls(planPath).every(call => (bodyOf(call).items as Item[]).length <= MAX_PROBE_ITEMS)).toBe(true);
      expect(host.querySelector('.pd-form-error')).toBeNull();
      // Send counts every ticked request (70 models of 2 and 2 checks of 1), sent run after run.
      expect(button('Send 142 test requests').disabled).toBe(false);
      expect(host.querySelector('.pd-probe-summary strong')?.textContent).toBe('142');
      // 3 models in the first run; the other 69 ticked go in later runs.
      expect([...host.querySelectorAll('.pd-probe-row')].filter(item => item.textContent?.includes('Later run'))).toHaveLength(69);
      expect(row('model-02').textContent).not.toContain('Later run');
      expect(row('model-03').textContent).toContain('Later run');
      expect(row('model-69').textContent).toContain('Later run');
      expect(host.textContent).toMatch(/Send tests everything ticked in about \d+ runs, one after another/);
      // The server's own "first 3 of 50" is left out of the plan.
      expect(host.textContent).not.toContain('Testing the first 3 of');
      expect(host.textContent).toContain('What the first run will do');
      await click(button('Send 142 test requests'));
      expect(bodyOf(posted()[0]).items).toEqual(pairs(missing.slice(0, MAX_PROBE_ITEMS)));
      expect(bodyOf(posted()[0]).planHash).toBe(HASH);
    });

    it('one Send sends every ticked model, run after run, each run worked out and sent with its own hash, until none is left', async () => {
      const done = vi.fn();
      const runs: Item[][] = [];
      vi.mocked(portalApi).mockImplementation(api(liveOn, {
        [probePath]: (init?: RequestInit) => {
          if (init?.method !== 'POST') return { ...many, candidates: [...missing.slice(0, 7), spots[0]!] };
          const items = bodyOf([probePath, init]).items as Item[];
          runs.push(items.slice(0, 3));
          return { ...result, items: items.slice(0, 3).map(item => ({ ...item, ok: true, message: 'Price found', requests: 2 })), requests: 6, spentRaw: 0.001, spentUsd: 0.0005, changeId: `c${runs.length}` };
        },
        [planPath]: (init?: RequestInit) => {
          const items = (JSON.parse(String(init?.body)) as { items: Item[] }).items;
          return runPlan(items.slice(0, 3), `${HASH.slice(0, -2)}${String(items.length).padStart(2, '0')}`, { later: items.slice(3) });
        },
      }));
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={done} />);
      await click(button('Send 15 test requests'));
      await flush(6);
      // 8 ticked: runs of 3, 3 and 2, each its own plan and hash.
      expect(posted()).toHaveLength(3);
      expect(posted().map(call => bodyOf(call).planHash)).toEqual([`${HASH.slice(0, -2)}08`, `${HASH.slice(0, -2)}05`, `${HASH.slice(0, -2)}02`]);
      expect(runs.flat()).toEqual(pairs([...missing.slice(0, 7), spots[0]!]));
      // One result for the whole Send, and one notice.
      expect(host.querySelectorAll('.pd-mini-table tbody tr')).toHaveLength(8);
      expect(done).toHaveBeenCalledTimes(1);
      expect(done.mock.calls[0]![0]).toBe('8 of 8 tests on Alpha Relay worked in 3 runs. Charged under $0.01 ($0.0015).');
      expect(host.textContent).not.toContain('Not everything ticked was tested');
    });

    it('Stop after this run ends the Send after the run in flight, and says what was not tested', async () => {
      let answer: (value: ProbeResult) => void = () => undefined;
      vi.mocked(portalApi).mockImplementation(api(liveOn, {
        [probePath]: (init?: RequestInit) => init?.method === 'POST' ? new Promise<ProbeResult>(resolve => { answer = resolve; }) : { ...many, candidates: missing.slice(0, 7) },
        [planPath]: server,
      }));
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      await click(button('Send 14 test requests'));
      expect(host.querySelector('.pd-probe-progress')?.textContent).toContain('Run 1 of about');
      await click(button('Stop after this run'));
      expect(host.querySelector('.pd-probe-progress')?.textContent).toContain('Stopping after this run.');
      await act(async () => { answer({ ...result, items: pairs(missing.slice(0, 3)).map(item => ({ ...item, ok: true, message: 'Price found', requests: 2 })) }); });
      await flush();
      expect(posted()).toHaveLength(1);
      expect(host.textContent).toContain('Not everything ticked was tested');
      expect(host.textContent).toContain('Stopped after the last run. 4 of the ticked models and groups were not done: Test the rest again ticks them.');
      expect(maybeButton('Done')).toBeDefined();
      // One click back to the list with just those 4 ticked: no picking them again one by one (the owner's ask, 9 Dec 2026).
      await click(button('Test the rest again (4)'));
      await flush();
      expect(boxes('Missing prices').filter(box => box.checked).map(box => box.closest('.pd-probe-row')!.querySelector('.mono')!.firstChild!.textContent)).toEqual(['model-03', 'model-04', 'model-05', 'model-06']);
      expect(button('Send 8 test requests').disabled).toBe(false);
      expect(maybeButton('Done')).toBeUndefined();
    });

    it('a model a run did not send goes into the next run of the same Send, once, and shows once in the result', async () => {
      const unsent = (item: Item) => ({ ...item, ok: false, requests: 0, message: 'Not sent: this run’s 75 s ran out before it (the models before it answered slowly).' });
      const found = (item: Item) => ({ ...item, ok: true, message: 'Price found', requests: 2 });
      const runs: Item[][] = [];
      vi.mocked(portalApi).mockImplementation(api(liveOn, {
        [probePath]: (init?: RequestInit) => {
          if (init?.method !== 'POST') return { ...many, candidates: missing.slice(0, 3) };
          const items = pairs(bodyOf([probePath, init]).items as Item[]);
          runs.push(items);
          // The first run sends the first model only; the second run sends what it gets.
          return { ...result, items: runs.length === 1 ? [found(items[0]!), ...items.slice(1).map(unsent)] : items.map(found), changeId: `c${runs.length}` };
        },
        [planPath]: (init?: RequestInit) => runPlan(pairs((JSON.parse(String(init?.body)) as { items: Item[] }).items), `${HASH.slice(0, -2)}${String(runs.length).padStart(2, '0')}`),
      }));
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      await click(button('Send 6 test requests'));
      await flush(6);
      expect(runs).toEqual([pairs(missing.slice(0, 3)), pairs(missing.slice(1, 3))]);
      expect([...host.querySelectorAll('.pd-mini-table tbody tr')].map(item => item.textContent)).toEqual(['model-00g0 Price found——', 'model-01g1 Price found——', 'model-02g2 Price found——']);
      expect(host.textContent).not.toContain('Not everything ticked was tested');
      expect(buttons().some(item => item.textContent?.includes('Test the rest again'))).toBe(false);
    });

    it('a model not sent twice is left for Test the rest again, not sent a third time', async () => {
      const runs: Item[][] = [];
      vi.mocked(portalApi).mockImplementation(api(liveOn, {
        [probePath]: (init?: RequestInit) => {
          if (init?.method !== 'POST') return { ...many, candidates: missing.slice(0, 2) };
          const items = pairs(bodyOf([probePath, init]).items as Item[]);
          runs.push(items);
          return { ...result, items: items.map(item => item.model === 'model-01' ? { ...item, ok: false, requests: 0, message: 'Not sent: it could have passed this run’s spend limit.' } : { ...item, ok: true, message: 'Price found', requests: 2 }), changeId: `c${runs.length}` };
        },
        [planPath]: (init?: RequestInit) => runPlan(pairs((JSON.parse(String(init?.body)) as { items: Item[] }).items), `${HASH.slice(0, -2)}${String(runs.length).padStart(2, '0')}`),
      }));
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      await click(button('Send 4 test requests'));
      await flush(6);
      expect(runs).toEqual([pairs(missing.slice(0, 2)), pairs(missing.slice(1, 2))]);
      expect(host.textContent).toContain('Not sent: it could have passed this run’s spend limit.');
      await click(button('Test the rest again (1)'));
      expect(boxes('Missing prices').filter(box => box.checked)).toHaveLength(1);
    });

    it('Requests per model: Automatic sends each its own count; a count chosen goes to every model, in the preview and every run', async () => {
      vi.mocked(portalApi).mockImplementation(api(liveOn, {
        [probePath]: (init?: RequestInit) => init?.method === 'POST' ? { ...result, items: pairs(missing.slice(0, 3)).map(item => ({ ...item, ok: true, message: 'Price found', requests: 4 })) } : { ...many, candidates: [...missing.slice(0, 7), spots[0]!] },
        [planPath]: server,
      }));
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      // Automatic: 7 missing prices of 2 and one listed price of 1.
      expect(button('Send 15 test requests')).toBeDefined();
      expect(bodyOf(calls(planPath).at(-1)).requestsPerModel).toBeUndefined();
      const select = host.querySelector<HTMLSelectElement>('select[aria-label="Requests per model"]')!;
      expect(select.value).toBe('auto');
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, '4');
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flush();
      expect(row('model-00').textContent).toContain('4 requests');
      expect(row('spot-a').textContent).toContain('4 requests');
      expect(bodyOf(calls(planPath).at(-1)).requestsPerModel).toBe(4);
      await click(button('Send 32 test requests'));
      await flush(6);
      expect(posted().length).toBeGreaterThan(1);
      expect(posted().every(call => bodyOf(call).requestsPerModel === 4)).toBe(true);
    });

    it('sends no further run once the page is left during a Send', async () => {
      let answer: (value: ProbeResult) => void = () => undefined;
      vi.mocked(portalApi).mockImplementation(api(liveOn, {
        [probePath]: (init?: RequestInit) => init?.method === 'POST' ? new Promise<ProbeResult>(resolve => { answer = resolve; }) : { ...many, candidates: missing.slice(0, 7) },
        [planPath]: server,
      }));
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      await click(button('Send 14 test requests'));
      const plans = calls(planPath).length;
      await act(async () => root.unmount()); root = createRoot(host);
      await act(async () => { answer({ ...result, items: pairs(missing.slice(0, 3)).map(item => ({ ...item, ok: true, message: 'Price found', requests: 2 })) }); });
      await flush(6);
      expect(posted()).toHaveLength(1);
      expect(calls(planPath)).toHaveLength(plans);
    });

    it('stops at the spend limit typed for the whole Send', async () => {
      vi.mocked(portalApi).mockImplementation(api(liveOn, {
        [probePath]: (init?: RequestInit) => init?.method === 'POST' ? { ...result, items: [], spentUsd: 0.3 } : { ...many, candidates: missing.slice(0, 7) },
        [planPath]: server,
      }));
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      await click(button('Send 14 test requests'));
      await flush(6);
      // $0.50 typed: the first run showed $0.30 charged, the second gets $0.20, and then nothing is left.
      expect(posted()).toHaveLength(2);
      expect(calls(planPath).map(call => bodyOf(call).maxSpendUsd).slice(-1)).toEqual([0.2]);
      expect(host.textContent).toContain('The spend limit of $0.50 for this Send was reached.');
    });

    it('searches models and groups; Tick all ticks only what the search shows', async () => {
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      await click(button('Untick all', section('Missing prices')));
      const search = host.querySelector<HTMLInputElement>('input[aria-label="Search models or groups"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'g3 model-1');
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await flush();
      // model-13 and model-18 are in g3 and start with model-1.
      const shown = [...section('Missing prices').querySelectorAll('.pd-probe-row .mono')].map(item => item.textContent?.replace(/Later run$/, ''));
      expect(shown).toEqual(['model-13', 'model-18']);
      expect(section('Missing prices').textContent).toContain('(2 of 71)');
      await click(button('Tick all', section('Missing prices')));
      expect(bodyOf(calls(planPath).at(-1)).items).toEqual([...pairs(missing.filter(item => ['model-13', 'model-18'].includes(item.model))), ...pairs(spots)]);
    });

    it('Untick all, then one tick, sends exactly that model', async () => {
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      const before = calls(planPath).length;
      await click(button('Untick all', section('Missing prices')));
      await click(button('Untick all', section('Check a listed price')));
      expect(boxes('Missing prices').some(box => box.checked)).toBe(false);
      expect(calls(planPath).length).toBeGreaterThan(before);
      expect(host.textContent).not.toContain('Later run');
      expect(button('Send 0 test requests').disabled).toBe(true);
      await act(async () => { row('model-12').querySelector('input')!.click(); });
      await flush();
      expect(bodyOf(calls(planPath).at(-1)).items).toEqual([{ group: 'g2', model: 'model-12' }]);
      expect(host.textContent).not.toContain('Later run');
      expect(button('Send 2 test requests').disabled).toBe(false);
      await click(button('Send 2 test requests'));
      expect(posted()).toHaveLength(1);
      expect(bodyOf(posted()[0]).items).toEqual([{ group: 'g2', model: 'model-12' }]);
    });

    it('Tick all ticks every model in its section that can be tested, missing prices still first', async () => {
      await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
      await click(button('Untick all', section('Missing prices')));
      await click(button('Untick all', section('Check a listed price')));
      await click(button('Tick all', section('Missing prices')));
      expect(boxes('Missing prices').filter(box => box.checked)).toHaveLength(70);
      expect(row('image-1').querySelector('input')!.checked).toBe(false);
      expect(boxes('Check a listed price').some(box => box.checked)).toBe(false);
      await click(button('Tick all', section('Check a listed price')));
      expect(boxes('Check a listed price').every(box => box.checked)).toBe(true);
      // The server lists spot-a first, but the dialog sends in its own order: the spot checks come after the first 50.
      expect(bodyOf(calls(planPath).at(-1)).items).toEqual(pairs(missing.slice(0, MAX_PROBE_ITEMS)));
      expect(row('spot-a').textContent).toContain('Later run');
      await click(button('Untick all', section('Check a listed price')));
      expect(boxes('Check a listed price').some(box => box.checked)).toBe(false);
      expect(boxes('Missing prices').filter(box => box.checked)).toHaveLength(70);
    });

    it('gives the places of models the server cannot test to models it can', async () => {
      // Like a Sub2API panel last synced before group types were read, listing 55 Gemini models first: the list does not say so, only the plan's `skipped` does.
      const gemini = Array.from({ length: 55 }, (_, index) => ({ group: `g${index % 2}`, model: `gemini-${String(index).padStart(2, '0')}`, reason: 'missing' as const, requests: 2, estimateUsd: 0.001 }));
      const claude = Array.from({ length: 10 }, (_, index) => ({ group: 'g0', model: `claude-${index}`, reason: 'missing' as const, requests: 2, estimateUsd: 0.001 }));
      const why = 'The panel hasn’t said what type this group is, so only Claude and OpenAI models are tested in it. A sync reads the type when the panel gives it.';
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
      expect(row('gemini-54').textContent).not.toContain('Later run');
      expect(row('claude-3').textContent).toContain('Later run');
      expect(host.textContent).not.toContain('Testing the first 0');
      // Tick all leaves them unticked too.
      await click(button('Tick all', section('Missing prices')));
      expect(row('gemini-10').querySelector('input')!.checked).toBe(false);
      expect(button('Send 20 test requests').disabled).toBe(false);
      await click(button('Send 20 test requests'));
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

describe('Model discovery: asking Sub2API groups the panel lists no model in (9 Dec 2026)', () => {
  beforeEach(() => { vi.mocked(portalApi).mockReset(); });
  const probePath = `/admin/upstreams/${id}/probe`;
  const planPath = `${probePath}/plan`;
  const findPlan: ProbePlan = {
    ...probePlan, platform: 'sub2api',
    findable: [{ group: 'grok heavy', empty: true }, { group: 'Gemini Ultra', empty: false, found: { count: 3, at: '2026-12-08T10:00:00.000Z' } }, { group: 'jev', empty: true, skip: 'TypeSafe groups answer only their own format.' }],
    daily: { last: { at: '2026-12-08T06:00:00.000Z', ok: true, groups: 2, found: 1 }, nextAt: '2026-12-09T06:02:00.000Z' },
  };
  const group = (title: string) => [...host.querySelectorAll<HTMLElement>('[role="group"]')].find(item => document.getElementById(item.getAttribute('aria-labelledby') ?? '')?.textContent === title);
  const planner = (init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { items: Array<{ group: string; model: string }>; find?: string[] };
    return runPlan(body.items, HASH, { find: body.find ?? [], findLater: [] });
  };

  it('lists only the groups, every one it can ask ticked, and sends no paid request', async () => {
    const answer: ProbeResult = {
      items: [], requests: 0, spentRaw: 0, spentUsd: 0, keys: { created: ['kr-pt-x-1', 'kr-pt-x-2'], deleted: true }, changeId: 'c7', leftover: [],
      found: [{ group: 'grok heavy', ok: true, models: ['grok-4.7', 'grok-4.7-build-fast'], message: 'Found 2 models' }, { group: 'Gemini Ultra', ok: false, models: [], message: 'The panel named no model for this group.' }],
    };
    vi.mocked(portalApi).mockImplementation(api(liveOn, { [probePath]: (init?: RequestInit) => init?.method === 'POST' ? answer : findPlan, [planPath]: planner }));
    const done = vi.fn();
    await show(<ProbeModal mode="find" upstream={{ ...upstream, platform: 'sub2api' }} open onClose={() => undefined} onDone={done} />);
    expect(host.textContent).toContain('Model discovery on Alpha Relay');
    // No model sections, no spend limit: only the groups.
    expect(group('Missing prices')).toBeUndefined();
    expect(group('Check a listed price')).toBeUndefined();
    expect(host.querySelector('input[aria-label="Spend limit for this test"]')).toBeNull();
    const rows = [...group('Groups with no models listed')!.querySelectorAll<HTMLInputElement>('.pd-probe-row input')];
    // Every group it can ask starts ticked, the one found before too (asking again refreshes it); the one it cannot is greyed out with why.
    expect(rows.map(box => [box.checked, box.disabled])).toEqual([[true, false], [true, false], [false, true]]);
    expect(group('Groups with no models listed')!.textContent).toContain('No models known yet');
    expect(group('Groups with no models listed')!.textContent).toContain('Found 3 models on');
    expect(group('Groups with no models listed')!.textContent).toContain('TypeSafe groups answer only their own format.');
    expect(host.textContent).toContain('Free');
    expect(bodyOf(calls(planPath).at(-1))).toMatchObject({ items: [], find: ['grok heavy', 'Gemini Ultra'], maxSpendUsd: 0.01 });
    await click(button('Discover models in 2 groups'));
    const posted = calls(probePath).filter(call => (call[1] as RequestInit | undefined)?.method === 'POST');
    expect(posted).toHaveLength(1);
    expect(bodyOf(posted[0])).toMatchObject({ items: [], find: ['grok heavy', 'Gemini Ultra'], planHash: HASH });
    expect(host.textContent).toContain('Models the panel named');
    expect(host.textContent).toContain('grok-4.7, grok-4.7-build-fast');
    expect(done.mock.calls[0]![0]).toBe('Asked 2 groups on Alpha Relay: models found in 1.');
  });

  it('opens from Model discovery on a Sub2API provider’s page; other panels say why it is off', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, {
      [`/admin/upstreams/${id}`]: { ...detail, upstream: { ...detail.upstream, platform: 'sub2api' } }, [probePath]: findPlan, [planPath]: planner,
    }));
    await page(`/admin/providers/${id}`);
    expect(button('Model discovery').disabled).toBe(false);
    await click(button('Model discovery'));
    expect(document.body.textContent).toContain('Model discovery on Alpha Relay');
    expect(document.body.textContent).not.toContain('Test prices on Alpha Relay');

    await act(async () => root.unmount()); root = createRoot(host); client.clear();
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveOn));
    await page(`/admin/providers/${id}`);
    expect(button('Model discovery').disabled).toBe(true);
    expect(button('Model discovery').title).toBe('Only Sub2API panels can be asked which models a group serves.');
  });

  it('says whether the daily discovery runs, and why not', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { [probePath]: findPlan, [planPath]: planner }));
    await show(<ProbeModal mode="find" upstream={{ ...upstream, platform: 'sub2api' }} open onClose={() => undefined} onDone={() => undefined} />);
    expect(host.querySelector('.pd-daily-find')?.textContent).toContain('Daily discovery is off. Background jobs are disabled (UPSTREAMS_BACKGROUND).');
    expect(host.querySelector('.pd-daily-find')?.textContent).toContain('Models found in 1 of 2 groups');

    await act(async () => root.unmount()); root = createRoot(host); client.clear();
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...liveOn, background: true, findModelsDaily: true }, { [probePath]: { ...findPlan, daily: { last: { at: '2026-12-08T06:00:00.000Z', ok: false, groups: 0, found: 0, message: 'Another change is running.' }, nextAt: '2026-12-08T09:01:00.000Z' } }, [planPath]: planner }));
    await show(<ProbeModal mode="find" upstream={{ ...upstream, platform: 'sub2api' }} open onClose={() => undefined} onDone={() => undefined} />);
    expect(host.querySelector('.pd-daily-find')?.textContent).toMatch(/^Next daily check .+\. Last check .+ · Another change is running\.$/);
  });

  it('Test prices no longer lists the groups: it says how many name no models and where to find them, and folds the known prices', async () => {
    const known = { group: 'default', model: 'claude-opus-5', reason: 'known' as const, requests: 1, estimateUsd: 0.002 };
    vi.mocked(portalApi).mockImplementation(api(liveOn, { [probePath]: { ...findPlan, candidates: [...findPlan.candidates, known] }, [planPath]: planner }));
    await show(<ProbeModal upstream={{ ...upstream, platform: 'sub2api' }} open onClose={() => undefined} onDone={() => undefined} />);
    expect(group('Groups with no models listed')).toBeUndefined();
    expect(host.textContent).toContain('1 group has no listed models. Run Model discovery to include them.');
    expect(bodyOf(calls(planPath).at(-1))).not.toHaveProperty('find');
    // Folded: its count, no rows, no ticks; Show opens it.
    const knownSection = () => group('Prices already known')!;
    expect(knownSection().querySelectorAll('.pd-probe-row')).toHaveLength(0);
    expect(knownSection().textContent).toContain('(1)');
    await click(button('Show', knownSection()));
    expect(knownSection().querySelectorAll('.pd-probe-row')).toHaveLength(1);
    await click(button('Tick all', knownSection()));
    await click(button('Hide', knownSection()));
    expect(knownSection().textContent).toContain('(1, 1 ticked)');
    // A search looks into it while folded.
    await click(button('Show', knownSection()));
    await click(button('Hide', knownSection()));
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search models or groups"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'opus');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(knownSection().querySelectorAll('.pd-probe-row')).toHaveLength(1);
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
    expect(sent?.[2]).toBe(TEST_WAIT_MS);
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

  it('starts “Choose providers” with every provider group your accounts serve the model from while Sub2API decides, also one with no requests yet (strova, 9 Dec 2026)', async () => {
    vi.mocked(portalApi).mockImplementation(api(liveOn, { '/admin/upstreams/own/plan': { ...plan, steps: [] } }));
    // Every request so far went to Alpha Relay; your account at Beta Cloud · vip has the model in its list but no traffic yet.
    const auto: MarginRow = { ...row, routingMode: 'auto', routingRule: null,
      sources: [{ upstreamId: id, upstreamName: 'Alpha Relay', group: 'default', share: 100, role: 'on', model: 'claude-sonnet-5-5', source: 'pricing_api', real: { input: 1.5, output: 7.5 } }],
      options: [row.options[0]!, { ...row.options[1]!, account: 'yes' }, { ...row.options[0]!, group: 'spare', account: 'no' }] };
    await show(<ModelRoutingModal group={claude} row={auto} onClose={() => undefined} onNotice={() => undefined} />);
    await click(button('Choose providers'));
    const checked = (text: string) => [...rowOf(text).querySelectorAll('button[role="radio"]')].find(item => item.getAttribute('aria-checked') === 'true')?.textContent;
    expect([checked('default'), checked('vip'), checked('spare')]).toEqual(['On', 'On', 'Off']);
    expect(bodyOf(calls('/admin/upstreams/own/plan').at(-1)).sources).toEqual([{ upstreamId: id, group: 'default', role: 'on' }, { upstreamId: beta.id, group: 'vip', role: 'on' }]);
    expect(host.querySelector('.pd-plan')?.textContent).toContain('It is already set this way.');
    expect(button('Save').disabled).toBe(true);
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
    expect(line).toContain('Missing cost for unmatched accounts');
    expect(line).toContain('Missing cost for a6api and unmatched accounts');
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

describe('quick tests on the price table', () => {
  const tested: ModelTest = {
    group: 'default', model: 'claude-sonnet-5-5', at: minutesAgo(30), changeId: 'c9', api: 'messages', requests: 3, answered: 3,
    ttftMs: 300, latencyMs: 2_300, tokensPerSec: 60, outputTokens: 120, cache: { state: 'hit', hitPct: 99.8, readTokens: 9_000, writeTokens: 4_500 },
  };
  const haiku = { ...detail.prices[0]!, model: 'claude-haiku-5', real: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 } };
  const withTests: UpstreamDetail = { ...detail, groups: [{ ...detail.groups[0]!, modelCount: 2 }], prices: [...detail.prices, haiku], modelTests: [tested] };
  const settings: DashboardSettings = { revision: 2, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {}, quickTestRequests: 4 };
  const rowOf = (model: string) => [...host.querySelectorAll<HTMLTableRowElement>('.pd-group-models tbody tr')].find(item => item.textContent?.includes(model))!;
  const cellTexts = (row: HTMLTableRowElement) => [...row.querySelectorAll('td')].map(cell => cell.textContent?.trim());

  it('shows the price in one cell, then latency, TTFT, cache and speed from the newest quick test, and Test at the far right', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveOn, { [`/admin/upstreams/${id}`]: withTests, '/admin/upstreams/settings': settings }));
    await show(<Routes><Route path="/admin/providers/:id" element={<ProviderDetailPage />} /></Routes>, `/admin/providers/${id}`);
    expect([...host.querySelectorAll('.pd-group-models thead th')].map(cell => cell.textContent)).toEqual(['Model', 'Price per 1M', 'Latency', 'TTFT', 'Cache', 'Speed', 'In your groups', 'Price from', 'Quick test']);
    const sonnet = rowOf('claude-sonnet-5-5');
    expect(sonnet.querySelector('.pd-price-cell')?.textContent).toBe('in $1.50out $7.50no cache price');
    expect(cellTexts(sonnet).slice(2, 6)).toEqual(['2.3 s', '300 ms', 'Hit 100%', '60.0 tok/s']);
    expect(sonnet.querySelectorAll('td')[2]!.title).toContain('3 of 3 requests answered.');
    expect(sonnet.querySelectorAll('td')[4]!.title).toContain('served from the cache');
    expect(sonnet.lastElementChild?.textContent?.trim()).toBe('Test');
    // A model with a cache price shows it on the second line; one never tested shows dashes, with how to test it.
    const haikuRow = rowOf('claude-haiku-5');
    expect(haikuRow.querySelector('.pd-price-cache')?.textContent).toBe('cache r $0.08w $1.00');
    expect(cellTexts(haikuRow).slice(2, 6)).toEqual(['—', '—', '—', '—']);
    expect(haikuRow.querySelectorAll('td')[2]!.title).toBe('Not tested yet: press Test at the right of the row.');
  });

  it('Test previews the same test as Test prices for the model and sends it with the hash shown, then shows its price and figures (14 Dec 2026)', async () => {
    const price: ProbeResult = {
      items: [{ group: 'default', model: 'claude-haiku-5', ok: true, message: 'Price found', requests: 2, listed: { input: 0.8, output: 4 }, real: { input: 0.8, output: 4 } }],
      requests: 6, spentRaw: 0.004, spentUsd: 0.004, spend: { state: 'known', usd: 0.004, raw: 0.004, from: ['logs'] }, keys: { created: ['kr-pt-c10-1'], deleted: true }, changeId: 'c10', leftover: [],
    };
    const reply: ModelTestResult = { test: { ...tested, changeId: 'c10', ttftMs: 250, requests: 4, answered: 4 }, changeId: 'c10', spentUsd: 0.004, spend: { state: 'known', usd: 0.004, raw: 0.004, from: ['logs'] }, leftover: [], price };
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveOn, {
      [`/admin/upstreams/${id}`]: withTests, '/admin/upstreams/settings': settings,
      [`/admin/upstreams/${id}/model-test/plan`]: { ...runPlan([{ group: 'default', model: 'claude-haiku-5' }], HASH2), estimateUsd: 0.006, requests: 6 },
      [`/admin/upstreams/${id}/model-test`]: reply,
    }));
    await show(<Routes><Route path="/admin/providers/:id" element={<ProviderDetailPage />} /></Routes>, `/admin/providers/${id}`);
    await click(button('Test', rowOf('claude-haiku-5')));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.querySelector('h2, [class*="title"]')?.textContent).toContain('Quick test of claude-haiku-5');
    expect(dialog.textContent).toContain('Runs Test prices for this model using a capped temporary key.');
    expect(dialog.textContent).toContain('4 streamed requests use a shared ~4,600-token prompt to measure speed and cache hits.');
    // Every request the run sends: its price requests, then the 4 for speed and cache.
    expect(dialog.querySelector('.pd-probe-summary strong')?.textContent).toBe('6');
    expect(bodyOf(calls(`/admin/upstreams/${id}/model-test/plan`).at(-1))).toEqual({ group: 'default', model: 'claude-haiku-5', maxSpendUsd: 0.5 });
    expect(dialog.querySelector('.pd-budget')?.textContent).toBe('$1.40 at this provider, $8.10 in all');
    await click(button('Send', dialog));
    const sent = calls(`/admin/upstreams/${id}/model-test`)[0];
    expect(bodyOf(sent)).toMatchObject({ group: 'default', model: 'claude-haiku-5', maxSpendUsd: 0.5, planHash: HASH2 });
    expect(bodyOf(sent).clientToken).toMatch(TOKEN);
    expect(sent?.[2]).toBe(TEST_WAIT_MS);
    expect([...dialog.querySelectorAll('.pd-quick-figures strong')].map(cell => cell.textContent)).toEqual(['250 ms', '2.3 s', '60.0 tok/s', 'Hit 100%']);
    expect(dialog.textContent).toContain('4 of 4 speed-and-cache requests answered.');
    // The price it found, as Test prices shows it.
    expect(dialog.querySelector('.pd-mini-table')?.textContent).toContain('Price found');
    expect(dialog.textContent).toContain('Requests sent6');
  });

  it('says why a test gave no speed, and that the provider is synced again soon when its log rows were late', async () => {
    const note = 'Its replies had no text to time, so its speed is not known: the panel billed about 116 output tokens a reply, most likely spent thinking.';
    const pending = { state: 'pending' as const, usd: 0, raw: 0.004, from: ['counter' as const], why: 'Its log rows had not arrived; the charge shows once Alpha Relay’s logs list them.' };
    const reply: ModelTestResult = {
      test: { ...tested, changeId: 'c12', tokensPerSec: null, outputTokens: 0, note }, changeId: 'c12', spentUsd: 0, spend: pending, leftover: [],
      price: { items: [{ group: 'default', model: 'claude-haiku-5', ok: false, message: 'No log row arrived in time, so its price is not known yet. It shows after the next sync.', requests: 2 }], requests: 5, spentRaw: 0.004, spentUsd: 0, spend: pending, keys: { created: ['kr-pt-c12-1'], deleted: true }, changeId: 'c12', leftover: [] },
    };
    vi.mocked(portalApi).mockReset().mockImplementation(api({ ...liveOn, background: true }, {
      [`/admin/upstreams/${id}`]: withTests, '/admin/upstreams/settings': settings,
      [`/admin/upstreams/${id}/model-test/plan`]: { ...runPlan([{ group: 'default', model: 'claude-haiku-5' }], HASH2), estimateUsd: 0.006, requests: 5 },
      [`/admin/upstreams/${id}/model-test`]: reply,
    }));
    await show(<Routes><Route path="/admin/providers/:id" element={<ProviderDetailPage />} /></Routes>, `/admin/providers/${id}`);
    await click(button('Test', rowOf('claude-haiku-5')));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    await click(button('Send', dialog));
    expect(dialog.textContent).toContain(note);
    expect(dialog.textContent).toContain('Alpha Relay is synced again in about 2 minutes to look for its log rows; the price and the charge show once they are listed.');
    expect(dialog.querySelector('.pd-mini-table')?.textContent).toContain('No log row arrived in time');
  });

  it('shows in the footer, while the test is sent, the step running and how many of its requests went out', async () => {
    const live: AppliedChange = {
      id: 'c11', at: now, kind: 'speed_test', title: 'Quick test of claude-haiku-5 on Alpha Relay', detail: '', state: 'applying', undoneAt: null,
      undo: { possible: false, reason: null, steps: [] }, upstreamIds: [id], groupIds: [],
      steps: [step('Create a temporary key', { state: 'done' }), step('Check the key', { state: 'done' }), step('Send 4 streamed requests for claude-haiku-5', { state: 'sent', progress: { sent: 2, total: 4 } }), step('Read the panel’s log rows', { state: 'planned' }), step('Delete the temporary key', { state: 'planned' })],
    };
    const answers = api(liveOn, {
      [`/admin/upstreams/${id}`]: withTests, '/admin/upstreams/settings': settings,
      [`/admin/upstreams/${id}/model-test/plan`]: { ...runPlan([{ group: 'default', model: 'claude-haiku-5' }], HASH2), estimateUsd: 0.006, aboutSeconds: 12 },
      // The reply never comes while the dialog follows the change.
      [`/admin/upstreams/${id}/model-test`]: () => new Promise(() => undefined),
    });
    vi.mocked(portalApi).mockReset().mockImplementation(async (path: string, init?: RequestInit) => path.startsWith('/admin/upstreams/own/log?client=') ? live : answers(path, init));
    const before = changeTiming.liveMs;
    changeTiming.liveMs = 20;
    try {
      await show(<Routes><Route path="/admin/providers/:id" element={<ProviderDetailPage />} /></Routes>, `/admin/providers/${id}`);
      await click(button('Test', rowOf('claude-haiku-5')));
      const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
      await click(button('Send', dialog));
      await flush(5);
      const footer = dialog.querySelector('.modal-footer')!;
      expect(footer.querySelector('.pd-send-progress-head strong')?.textContent).toBe('Step 3 of 5 · request 2 of 4');
      expect(footer.querySelector('.pd-send-progress-step')?.textContent).toBe('Send 4 streamed requests for claude-haiku-5');
      expect(footer.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('45');
      expect(footer.querySelector('.pd-send-progress-head span')?.textContent).toMatch(/^\d+ s of about 12 s$/);
      // Looked up by the click's own token.
      const looked = vi.mocked(portalApi).mock.calls.map(call => call[0]).filter(path => path.startsWith('/admin/upstreams/own/log?client='));
      expect(looked.length).toBeGreaterThan(0);
      expect(looked[0]).toBe(`/admin/upstreams/own/log?client=${bodyOf(calls(`/admin/upstreams/${id}/model-test`)[0]).clientToken as string}`);
    } finally {
      changeTiming.liveMs = before;
    }
  });

  it('Settings keeps how many requests a quick test sends, 1 to 10', async () => {
    const sent: DashboardSettings[] = [];
    vi.mocked(portalApi).mockReset().mockImplementation(api(demoMeta, {
      '/admin/upstreams/settings': (init?: RequestInit) => {
        if (init?.method !== 'PUT') return settings;
        const body = JSON.parse(String(init.body)) as DashboardSettings;
        sent.push(body);
        return { ...body, revision: 3 };
      },
    }));
    await show(<SettingsModal open onClose={() => undefined} />);
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Requests per quick test"]')!;
    expect(field.value).toBe('4');
    const type = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await type('11');
    await click(button('Save'));
    expect(sent).toHaveLength(0);
    expect(host.querySelector('.pd-form-error')?.textContent).toBe('A quick test sends 1 to 10 requests.');
    await type('6');
    await click(button('Save'));
    expect(sent[0]?.quickTestRequests).toBe(6);
    // Test requests at once (13 Dec 2026): Settings' default, checked as the server checks it, saved with the rest.
    const atOnce = host.querySelector<HTMLInputElement>('input[aria-label="Test requests at once"]')!;
    expect(atOnce.value).toBe(String(PARALLEL_TEST_REQUESTS));
    const typeAtOnce = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(atOnce, value);
      atOnce.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await typeAtOnce('17');
    await click(button('Save'));
    expect(sent).toHaveLength(1);
    expect(host.querySelector('.pd-form-error')?.textContent).toBe('Tests send 1 to 16 requests at a time.');
    await typeAtOnce('12');
    await click(button('Save'));
    expect(sent[1]?.testRequestsAtOnce).toBe(12);
  });

  it('Test prices finds cache prices where a model can have one found, on each time it opens as the Test button does (14 Dec 2026), unless switched off', async () => {
    const cacheable: ProbePlan = { ...probePlan, candidates: [{ ...probePlan.candidates[0]!, cacheable: true, cacheEstimateUsd: 0.02 }, probePlan.candidates[1]!] };
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveOn, {
      [`/admin/upstreams/${id}/probe`]: cacheable,
      [`/admin/upstreams/${id}/probe/plan`]: (init?: RequestInit) => runPlan((JSON.parse(String(init?.body)) as { items: Array<{ group: string; model: string }> }).items, HASH),
    }));
    await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
    const row = host.querySelector<HTMLElement>('.pd-probe-cache')!;
    expect(row.textContent).toContain('2 extra requests per model to check cache writes and reads · 1 eligible');
    const toggle = row.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(bodyOf(calls(`/admin/upstreams/${id}/probe/plan`).at(-1))).toMatchObject({ cache: true });
    const totals = () => [...host.querySelectorAll('.pd-probe-summary strong')].slice(0, 2).map(el => el.textContent);
    const [withPair, cost] = totals();
    expect(cost).toBe('$0.0215');
    await click(toggle);
    expect(totals()).toEqual([String(Number(withPair) - 2), 'under $0.01 ($0.0015)']);
    expect(bodyOf(calls(`/admin/upstreams/${id}/probe/plan`).at(-1))).not.toHaveProperty('cache');
  });

  it('Test prices measures speed and cache unless switched off, and counts what that adds (13 Dec 2026)', async () => {
    const measured: ProbePlan = { ...probePlan, candidates: [{ ...probePlan.candidates[0]!, measure: { requests: 3, estimateUsd: 0.02 } }, probePlan.candidates[1]!] };
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveOn, {
      [`/admin/upstreams/${id}/probe`]: measured,
      [`/admin/upstreams/${id}/probe/plan`]: (init?: RequestInit) => runPlan((JSON.parse(String(init?.body)) as { items: Array<{ group: string; model: string }> }).items, HASH),
    }));
    await show(<ProbeModal upstream={upstream} open onClose={() => undefined} onDone={() => undefined} />);
    const row = host.querySelector<HTMLElement>('.pd-probe-measure')!;
    expect(row.textContent).toContain('3 extra requests per model for latency, TTFT, speed and cache hits · 1 eligible');
    const requests = () => Number(host.querySelector('.pd-probe-summary strong')?.textContent);
    const withMeasuring = requests();
    expect(bodyOf(calls(`/admin/upstreams/${id}/probe/plan`).at(-1))).toMatchObject({ measure: true });
    await click(row.querySelector<HTMLButtonElement>('[role="switch"]')!);
    expect(bodyOf(calls(`/admin/upstreams/${id}/probe/plan`).at(-1))).not.toHaveProperty('measure');
    expect(requests()).toBe(withMeasuring - 3);
  });
});

describe('folded request lists, and Sync all', () => {
  it('folds the requests a preview will send under its heading, and a click on it shows them', async () => {
    await show(<PlanPreview plan={plan} loading={false} verb="Apply" />);
    const fold = host.querySelector<HTMLDetailsElement>('details.pd-steps-fold')!;
    expect(fold.open).toBe(false);
    const heading = fold.querySelector('summary')!;
    expect(heading.querySelector('h3')?.textContent).toBe('What Apply will do');
    expect(heading.textContent).toContain('2 requests, sent in this order. It stops at the first one that fails.');
    expect(fold.querySelectorAll('.pd-steps li')).toHaveLength(2);
    await click(heading);
    expect(fold.open).toBe(true);
  });

  it('keeps a change’s requests folded when they all went through, and open when one failed or has no known result', async () => {
    const done = [step('A', { state: 'done' }), step('B', { state: 'done' })];
    expect(stepsOutcomeText(done)).toBe('2 requests: 2 done.');
    expect(stepsNeedALook(done)).toBe(false);
    const stopped = [step('A', { state: 'done' }), step('B', { state: 'failed' }), step('C', { state: 'planned' })];
    expect(stepsOutcomeText(stopped)).toBe('3 requests: 1 done, 1 failed, 1 not sent.');
    expect(stepsNeedALook(stopped)).toBe(true);
    expect(stepsNeedALook([step('A', { state: 'unknown' })])).toBe(true);
    await show(<StepsFold title="The requests" summary={stepsOutcomeText(stopped)} steps={stopped} open={stepsNeedALook(stopped)} />);
    expect(host.querySelector<HTMLDetailsElement>('details.pd-steps-fold')!.open).toBe(true);
  });

  it('Sync all on the list starts every sync and says how many and who was left out; it waits while any is syncing', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveOn, {
      '/admin/upstreams/sync-all': { started: 2, already: 0, skipped: [{ id: 'gamma-1', name: 'Gamma', why: 'it is not connected: press Connect first' }] },
    }));
    await page('/admin/providers/list');
    await click(button('Sync all'));
    expect(calls('/admin/upstreams/sync-all')[0]?.[1]).toMatchObject({ method: 'POST' });
    expect(host.textContent).toContain('Syncing 2 providers, two at a time. Left out: Gamma: it is not connected: press Connect first.');

    vi.mocked(portalApi).mockReset().mockImplementation(api(liveOn, { '/admin/upstreams': [{ ...upstream, syncing: true }, { ...beta, syncing: true }] }));
    await act(async () => { void client.invalidateQueries(); });
    await flush();
    expect(host.querySelector('.pd-progress-line')?.textContent).toBe('Sync all: 0 of 2 synced, two at a time');
    const busy = button('Syncing 2…');
    expect(busy.disabled).toBe(true);
    expect(busy.title).toBe('Each provider shows when its sync ends.');
  });
});

describe('progress of a change or test being sent', () => {
  it('counts the steps over, and the requests before the one in flight', () => {
    expect(progressOf(undefined)).toEqual({ fraction: null, head: 'Starting…' });
    const sending = [step('Make a key', { state: 'done' }), step('Send 4 requests', { state: 'sent', progress: { sent: 3, total: 4 } }), step('Delete the key', { state: 'planned' })];
    expect(progressOf(sending)).toEqual({ fraction: (1 + 2 / 4) / 3, head: 'Step 2 of 3 · request 3 of 4', detail: 'Send 4 requests' });
    // A step with no request count (a change on your Sub2API) counts once it is over.
    expect(progressOf([step('Read the group', { state: 'done' }), step('Write the routing', { state: 'sent' })])).toEqual({ fraction: 0.5, head: 'Step 2 of 2', detail: 'Write the routing' });
    // Between two steps, the next one is named; a step not needed counts as over.
    expect(progressOf([step('Make a key', { state: 'done' }), step('Make the account', { state: 'planned' })])).toEqual({ fraction: 0.5, head: 'Step 2 of 2', detail: 'Make the account' });
    expect(progressOf([step('Make a key', { state: 'failed' }), step('Delete it', { state: 'planned', notNeeded: true })])).toEqual({ fraction: 1, head: 'Working out the result…' });
  });

  it('says the time since Send against the plan’s guess', () => {
    expect(elapsedText(4)).toBe('4 s');
    expect(elapsedText(4, 12.4)).toBe('4 s of about 12 s');
    expect(elapsedText(15, 12)).toBe('15 s (about 12 s was expected)');
  });
});
