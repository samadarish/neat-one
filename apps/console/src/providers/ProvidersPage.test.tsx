// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { portalApi } from '../lib/api';
import { ProvidersLayout } from './pages/ProvidersLayout';
import { ProvidersPage } from './pages/ProvidersPage';
import { ProviderDetailPage } from './pages/ProviderDetailPage';
import { demoMeta, isUpstreamsRead, upstreamsApi } from './test-fixtures';

const mocks = vi.hoisted(() => ({ auth: { user: { id: '7', role: 'admin', status: 'active' }, upstreamsEnabled: true } }));
vi.mock('../lib/api', async importOriginal => ({ ...await importOriginal<object>(), portalApi: vi.fn() }));
vi.mock('../lib/auth', () => ({ useAuth: () => mocks.auth }));

let client: QueryClient, root: Root, host: HTMLDivElement;
let go: (to: string) => void = () => undefined;
function Navigator() { const navigate = useNavigate(); go = to => { void navigate(to); }; return null; }
function Broken(): never { throw new Error('This section broke.'); }
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });

async function render(path: string) {
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}>
    <Navigator />
    <Routes>
      <Route path="/admin/providers" element={<ProvidersLayout />}>
        <Route index element={<ProvidersPage view="overview" />} />
        <Route path="list" element={<ProvidersPage view="list" />} />
        <Route path="compare" element={<ProvidersPage view="compare" />} />
        <Route path="broken" element={<Broken />} />
        <Route path=":id" element={<ProviderDetailPage />} />
      </Route>
    </Routes>
  </MemoryRouter></QueryClientProvider>));
  await flush();
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.auth.upstreamsEnabled = true;
  vi.mocked(portalApi).mockReset().mockImplementation(upstreamsApi());
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); client.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('provider dashboard in the console', () => {
  it('shows the section tabs and the providers, kept in English in every language', async () => {
    await render('/admin/providers/list');
    const frame = host.querySelector('.pd-root');
    expect(frame?.getAttribute('translate')).toBe('no');
    const tabs = [...host.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Provider dashboard sections"] a')];
    expect(tabs.map(tab => tab.getAttribute('href'))).toEqual(['/admin/providers', '/admin/providers/list', '/admin/providers/compare', '/admin/providers/margins', '/admin/providers/health']);
    ['Overview', 'Providers', 'Prices', 'My groups', 'Health'].forEach((label, index) => expect(tabs[index]?.textContent).toContain(label));
    expect(host.querySelector('nav[aria-label="Provider dashboard sections"] a[aria-current="page"]')?.getAttribute('href')).toBe('/admin/providers/list');
    const table = host.querySelector('.pd-providers-table');
    expect(table?.textContent).toContain('Alpha Relay');
    expect(table?.textContent).toContain('Beta Cloud');
    expect(host.querySelector('.pd-demo-pill')?.textContent).toContain('Demo · sample data, no real panels are contacted');
    expect(portalApi).toHaveBeenCalledWith('/admin/upstreams', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(portalApi).toHaveBeenCalledWith('/admin/upstreams/meta', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('drops the sample-data banner when the server reads real panels', async () => {
    vi.mocked(portalApi).mockImplementation(upstreamsApi({ ...demoMeta, mode: 'live' }));
    await render('/admin/providers/list');
    expect(host.querySelector('.pd-providers-table')?.textContent).toContain('Alpha Relay');
    expect(host.querySelector('.pd-demo-pill')).toBeNull();
  });

  it('says the dashboard is switched off, and reads nothing, when the server has it off', async () => {
    mocks.auth.upstreamsEnabled = false;
    await render('/admin/providers/list');
    expect(host.querySelector('.pd-root')?.getAttribute('translate')).toBe('no');
    expect(host.textContent).toContain('The provider dashboard is switched off');
    expect(host.querySelector('.pd-page')).toBeNull();
    expect(vi.mocked(portalApi).mock.calls.filter(isUpstreamsRead)).toEqual([]);
  });

  it('keeps the page mounted between sections, and clears a broken section when you leave it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await render('/admin/providers/list');
    const page = host.querySelector('.pd-page');
    expect(page).not.toBeNull();

    await act(async () => go('/admin/providers/compare')); await flush();
    expect(host.querySelector('.pd-page')).toBe(page);
    expect(host.querySelector('nav[aria-label="Provider dashboard sections"] a[aria-current="page"]')?.getAttribute('href')).toBe('/admin/providers/compare');

    await act(async () => go('/admin/providers/broken')); await flush();
    expect(host.textContent).toContain('This section broke.');
    expect(host.querySelector('.pd-demo-pill')).not.toBeNull();

    await act(async () => go('/admin/providers/list')); await flush();
    expect(host.textContent).not.toContain('This section broke.');
    expect(host.querySelector('.pd-providers-table')?.textContent).toContain('Beta Cloud');
  });

  it('opens a provider page at its own address', async () => {
    await render('/admin/providers/alpha-1a2b3c');
    expect(portalApi).toHaveBeenCalledWith('/admin/upstreams/alpha-1a2b3c', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(host.querySelector('.pd-root')?.getAttribute('translate')).toBe('no');
  });
});
