// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { portalApi } from '../lib/api';
import { ProvidersLayout } from './pages/ProvidersLayout';
import { ProvidersPage } from './pages/ProvidersPage';
import { ProviderDetailPage } from './pages/ProviderDetailPage';
import { demoMeta, isUpstreamsRead, sampleUpstream, upstreamsApi } from './test-fixtures';

const mocks = vi.hoisted(() => ({ auth: { user: { id: '7', role: 'admin', status: 'active' }, upstreamsEnabled: true } }));
vi.mock('../lib/api', async importOriginal => ({ ...await importOriginal<object>(), portalApi: vi.fn() }));
vi.mock('../lib/auth', () => ({ useAuth: () => mocks.auth }));

let client: QueryClient, root: Root, host: HTMLDivElement;
let go: (to: string) => void = () => undefined;
let here = '';
function Navigator() { const navigate = useNavigate(); const location = useLocation(); go = to => { void navigate(to); }; here = `${location.pathname}${location.search}`; return null; }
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
    const table = host.querySelector('.pd-pcards');
    expect(table?.textContent).toContain('Alpha Relay');
    expect(table?.textContent).toContain('Beta Cloud');
    expect(host.querySelector('.pd-demo-pill')?.textContent).toContain('Demo · sample data, no real panels are contacted');
    expect(portalApi).toHaveBeenCalledWith('/admin/upstreams', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(portalApi).toHaveBeenCalledWith('/admin/upstreams/meta', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('drops the sample-data banner when the server reads real panels', async () => {
    vi.mocked(portalApi).mockImplementation(upstreamsApi({ ...demoMeta, mode: 'live' }));
    await render('/admin/providers/list');
    expect(host.querySelector('.pd-pcards')?.textContent).toContain('Alpha Relay');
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
    expect(host.querySelector('.pd-pcards')?.textContent).toContain('Beta Cloud');
  });

  it('opens a provider page at its own address', async () => {
    await render('/admin/providers/alpha-1a2b3c');
    expect(portalApi).toHaveBeenCalledWith('/admin/upstreams/alpha-1a2b3c', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(host.querySelector('.pd-root')?.getAttribute('translate')).toBe('no');
  });
});

describe('the provider list as cards', () => {
  const now = new Date().toISOString();
  const alpha = sampleUpstream('alpha-1a2b3c', 'Alpha Relay');
  const upstreams = [
    alpha,
    { ...sampleUpstream('beta-4d5e6f', 'Beta Cloud', 'sub2api'), counts: { ...alpha.counts, missing: 4 } },
    { ...sampleUpstream('gamma-7a8b9c', 'Able Gate'), lastSync: { status: 'error' as const, at: now, message: 'Sign-in rejected', dataFrom: null } },
  ];
  const names = () => [...host.querySelectorAll('.pd-pcard .pd-pcard-open')].map(link => link.textContent);
  const chips = () => [...host.querySelectorAll<HTMLButtonElement>('.pd-plist-chips button')];
  const chip = (label: string) => chips().find(button => button.textContent?.startsWith(label))!;
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label)!;
  const search = () => host.querySelector<HTMLInputElement>('input[aria-label="Search providers"]')!;
  const type = async (field: HTMLInputElement | HTMLSelectElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
  const key = async (target: EventTarget, name: string) => act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); });
  beforeEach(() => { vi.mocked(portalApi).mockReset().mockImplementation(upstreamsApi(demoMeta, upstreams)); });

  it('shows each provider as a card with the facts the table had, marks the ones that need you, and opens from anywhere on the card', async () => {
    await render('/admin/providers/list');
    expect(names()).toEqual(['Alpha Relay', 'Beta Cloud', 'Able Gate']);
    const [first, second, third] = [...host.querySelectorAll<HTMLElement>('.pd-pcard')];
    for (const label of ['Balance', 'Worth using?', 'Cost', 'Prices', '2 groups', '12 listed', 'Sign-in', 'owner@example.test', 'alpha-1a2b3c.example.test']) expect(first!.textContent).toContain(label);
    expect(second!.textContent).toContain('4 missing');
    expect([first!.className, third!.className]).toEqual(['pd-pcard', 'pd-pcard pd-pcard-danger']);
    expect(third!.querySelector('button[aria-label="Actions for Able Gate"]')).not.toBeNull();
    expect(third!.querySelector('.pd-pcard-open')?.getAttribute('href')).toBe('/admin/providers/gamma-7a8b9c');
    // The menu opens without opening the provider.
    await act(async () => third!.querySelector<HTMLButtonElement>('button[aria-label="Actions for Able Gate"]')!.click());
    expect(here).toBe('/admin/providers/list');
    await act(async () => second!.querySelector<HTMLElement>('.pd-pcard-facts')!.click());
    expect(here).toBe('/admin/providers/beta-4d5e6f');
  });

  it('filters by what needs you, orders and switches to a table, all kept in the address', async () => {
    await render('/admin/providers/list');
    expect(chips().map(item => [item.textContent, item.disabled])).toEqual([
      ['All 3', false], ['Sign-in or sync failing 1', false], ['Balance running out 0', true], ['Down or degraded 0', true], ['Prices missing 1', false], ['Worth using 0', true],
    ]);
    await act(async () => chip('Prices missing').click());
    expect([names(), here, host.querySelector('.pd-toolbar-note')?.textContent]).toEqual([['Beta Cloud'], '/admin/providers/list?show=prices', '1 of 3 providers']);
    await act(async () => chip('Prices missing').click());
    expect(names()).toHaveLength(3);

    await type(host.querySelector<HTMLSelectElement>('select[aria-label="Order"]')!, 'name');
    expect(names()).toEqual(['Able Gate', 'Alpha Relay', 'Beta Cloud']);
    await type(search(), 'gamma');
    expect([names(), here]).toEqual([['Able Gate'], '/admin/providers/list?sort=name&q=gamma']);
    expect(chip('All').textContent).toBe('All 1');
    await type(search(), 'nothing here');
    expect(host.textContent).toContain('No providers match');
    await act(async () => button('Show all providers').click());
    expect([names(), search().value]).toEqual([['Able Gate', 'Alpha Relay', 'Beta Cloud'], '']);

    await act(async () => button('Table').click());
    expect(host.querySelector('.pd-pcards')).toBeNull();
    expect(host.querySelectorAll('.pd-providers-table thead th')).toHaveLength(9);
    expect(here).toBe('/admin/providers/list?sort=name&view=table');
  });

  it('comes back to the list as it was left: the address carries the search, filter and view', async () => {
    await render('/admin/providers/list?q=beta&view=table');
    expect(search().value).toBe('beta');
    expect([...host.querySelectorAll('.pd-providers-table tbody tr')].map(row => row.querySelector('strong')?.textContent)).toEqual(['Beta Cloud']);
    expect(button('Table').getAttribute('aria-pressed')).toBe('true');
  });

  it('clears only the query, restores focus and preserves filters and order', async () => {
    await render('/admin/providers/list?sort=name&show=prices&q=beta');
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!.click());
    expect(document.activeElement).toBe(search());
    expect(here).toBe('/admin/providers/list?sort=name&show=prices');
    await type(search(), 'abc');
    expect(names()).toEqual([]);
    await key(search(), 'Escape');
    expect(names()).toEqual(['Beta Cloud']);
    expect(here).toBe('/admin/providers/list?sort=name&show=prices');
  });

  it('goes to the search with /, and moves between cards with the arrow keys', async () => {
    await render('/admin/providers/list');
    await key(document.body, '/');
    expect(document.activeElement).toBe(search());
    // Typing a / in the search types it.
    const typed = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
    search().dispatchEvent(typed);
    expect(typed.defaultPrevented).toBe(false);

    const links = [...host.querySelectorAll<HTMLAnchorElement>('.pd-pcard-open')];
    links[0]!.focus();
    await key(links[0]!, 'ArrowRight');
    expect(document.activeElement).toBe(links[1]);
    await key(links[1]!, 'End');
    expect(document.activeElement).toBe(links[2]);
    await key(links[2]!, 'ArrowRight');
    expect(document.activeElement).toBe(links[2]);
    await key(links[2]!, 'Home');
    expect(document.activeElement).toBe(links[0]);
  });
});
