// @vitest-environment jsdom
import { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CapabilityMap, SessionView } from '@kineticrouter/portal-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { portalApi } from './lib/api';
import { applyMetricsAuthorizationState } from './lib/auth-cache';
import { demoMeta, isUpstreamsRead, sampleUpstreams, upstreamsApi } from './providers/test-fixtures';

/** The first test loads the whole console (App and the dashboard pages) in beforeEach, which passed the default 10 s hook limit on a busy machine; the tests themselves wait for lazy pages to load. An explicit limit, not a weaker check: what each test asserts is unchanged. */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const mocks = vi.hoisted(() => ({ auth: {
  loading: false, authenticated: true, playgroundEnabled: false, upstreamsEnabled: true,
  user: { id: '7', role: 'admin', status: 'active', username: 'Owner', runMode: 'normal' },
  capabilities: { subscriptions: true }, logout: vi.fn(),
} }));
vi.mock('./lib/auth', () => ({ useAuth: () => mocks.auth }));
vi.mock('./lib/api', async original => ({ ...await original<typeof import('./lib/api')>(), portalApi: vi.fn() }));
vi.mock('./lib/support-context', () => ({
  SupportProvider: ({ children }: PropsWithChildren) => children,
  useSupport: () => ({ presence: { status: 'offline' }, connection: 'unavailable', unreadCount: 0 }),
}));
vi.mock('./lib/playground-context', () => ({
  PlaygroundProvider: ({ children }: PropsWithChildren) => children,
  PlaygroundGate: ({ children }: PropsWithChildren) => children,
}));
vi.mock('@kineticrouter/brand-ui', async original => ({ ...await original<typeof import('@kineticrouter/brand-ui')>(), LanguageSelector: () => null }));
vi.mock('./pages/DashboardPage', () => ({ DashboardPage: () => <h1>Dashboard</h1> }));

let client: QueryClient;
let root: Root;
let host: HTMLDivElement;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
const providersLink = () => host.querySelector<HTMLAnchorElement>('nav[aria-label="Customer portal"] a[href="/admin/providers"]');

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(mocks.auth, { upstreamsEnabled: true });
  Object.assign(mocks.auth.user, { role: 'admin', status: 'active' });
  vi.mocked(portalApi).mockReset().mockImplementation(upstreamsApi());
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await Promise.all([import('./pages/DashboardPage'), import('./providers/pages/ProvidersLayout'), import('./providers/pages/ProvidersPage'), import('./providers/pages/ProviderDetailPage')]);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  vi.unstubAllGlobals();
});

async function render(path: string) {
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /></MemoryRouter></QueryClientProvider>));
  for (let attempt = 0; attempt < 10 && host.querySelector('.route-loading'); attempt += 1) await flush();
  await flush();
}

describe('provider dashboard in the console navigation', () => {
  it('shows Providers to an active admin when the server has the dashboard on', async () => {
    await render('/dashboard');
    expect(providersLink()?.textContent).toBe('Providers');
    expect(vi.mocked(portalApi).mock.calls.filter(isUpstreamsRead)).toEqual([]);
  });

  it.each([
    ['an admin on a server with the dashboard off', { upstreamsEnabled: false }, {}],
    ['a disabled admin', {}, { status: 'disabled' }],
    ['a customer', {}, { role: 'user' }],
  ])('hides Providers from %s', async (_who, auth, user) => {
    Object.assign(mocks.auth, auth);
    Object.assign(mocks.auth.user, user);
    await render('/dashboard');
    expect(host.querySelector('nav[aria-label="Customer portal"]')).not.toBeNull();
    expect(providersLink()).toBeNull();
  });

  it('refuses a customer who opens the address, without reading anything', async () => {
    Object.assign(mocks.auth.user, { role: 'user' });
    await render('/admin/providers/list');
    expect(host.querySelector('main')?.textContent).toContain('Administrator access is required.');
    expect(host.querySelector('.pd-page')).toBeNull();
    expect(vi.mocked(portalApi).mock.calls.filter(isUpstreamsRead)).toEqual([]);
  });

  it('tells an admin the dashboard is switched off when the server has it off', async () => {
    Object.assign(mocks.auth, { upstreamsEnabled: false });
    await render('/admin/providers');
    expect(host.querySelector('main')?.textContent).toContain('The provider dashboard is switched off');
    expect(vi.mocked(portalApi).mock.calls.filter(isUpstreamsRead)).toEqual([]);
  });

  it('keeps the page between dashboard sections, and gives a provider page its own', async () => {
    await render('/admin/providers/list');
    const main = host.querySelector('main');
    const page = host.querySelector('.pd-page');
    expect(page?.textContent).toContain('Alpha Relay');
    expect(providersLink()?.className).toContain('active');
    expect(document.title).toBe('Providers · kineticRouter');

    await act(async () => host.querySelector<HTMLAnchorElement>('nav[aria-label="Provider dashboard sections"] a[href="/admin/providers/compare"]')!.click());
    await flush();
    expect(host.querySelector('main')).toBe(main);
    expect(host.querySelector('.pd-page')).toBe(page);
    expect(providersLink()?.className).toContain('active');

    await act(async () => host.querySelector<HTMLAnchorElement>('nav[aria-label="Provider dashboard sections"] a[href="/admin/providers/list"]')!.click());
    await flush();
    await act(async () => host.querySelector<HTMLTableRowElement>('.pd-providers-table tbody tr')!.click());
    for (let attempt = 0; attempt < 10 && host.querySelector('.route-loading'); attempt += 1) await flush();
    expect(host.querySelector('main')).not.toBe(main);
    expect(portalApi).toHaveBeenCalledWith(`/admin/upstreams/${sampleUpstreams[0]!.id}`, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });
});

describe('provider dashboard data when access ends', () => {
  const capabilities: CapabilityMap = {
    registration: false, passwordReset: false, totp: false, passkeys: false, google: false,
    payments: false, subscriptions: true, subscriptionPurchase: false, modelPlaza: false, availableChannels: false,
    channelMonitor: true, channelMonitorMode: 'v1', affiliate: false, usageErrors: false,
    promoCode: true, keyWrites: false, profileWrites: false, redeemWrites: false, announcementWrites: false,
  };
  const session = (role: string, status = 'active'): SessionView => ({
    authenticated: true, playgroundEnabled: false, upstreamsEnabled: true, capabilities,
    user: { id: '7', role, status, username: 'Owner', email: 'owner@example.test', avatarUrl: null, balance: '0', concurrency: 1 },
  });

  it.each([['a customer', session('user')], ['a disabled admin', session('admin', 'disabled')]])('clears it, and cancels late reads, once the session is %s', async (_who, next) => {
    const cache = new QueryClient();
    cache.setQueryData(['upstreams'], sampleUpstreams);
    cache.setQueryData(['upstreams', 'meta'], demoMeta);
    cache.setQueryData(['dashboard'], { balance: 1 });
    let finish!: (value: unknown) => void;
    const pending = cache.fetchQuery({ queryKey: ['upstreams', 'margins'], queryFn: () => new Promise(resolve => { finish = resolve; }) }).catch(() => undefined);
    await applyMetricsAuthorizationState(cache, next);
    finish({ late: true }); await pending;
    expect(cache.getQueryCache().findAll({ queryKey: ['upstreams'] })).toHaveLength(0);
    expect(cache.getQueryData(['dashboard'])).toEqual({ balance: 1 });
    cache.clear();
  });

  it('keeps it for an active admin', async () => {
    const cache = new QueryClient();
    cache.setQueryData(['upstreams'], sampleUpstreams);
    await applyMetricsAuthorizationState(cache, session('admin'));
    expect(cache.getQueryData(['upstreams'])).toEqual(sampleUpstreams);
    cache.clear();
  });
});
