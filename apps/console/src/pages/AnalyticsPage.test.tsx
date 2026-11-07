// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnalyticsPage } from './AnalyticsPage';
import { portalApi } from '../lib/api';

vi.mock('../lib/api', async importOriginal => ({ ...await importOriginal<object>(), portalApi: vi.fn() }));
const live = {
  generatedAt: new Date().toISOString(), activeWindowSeconds: 90, visitors: 2, customers: 1, activeTabs: 2, total: 2, page: 1, pageSize: 25,
  items: [
    { id: 'user:customer-1', userId: 'customer-1', label: 'taylor@example.test', authenticated: true, surface: 'site', path: '/docs', device: 'Desktop', lastSeen: new Date().toISOString(), tabs: 1 },
    { id: 'visitor:anonymous', label: 'Visitor anonymous', authenticated: false, surface: 'site', path: '/', device: 'Desktop', lastSeen: new Date().toISOString(), tabs: 1 },
  ], pages: [], health: { collected: 2, rejected: 0, dropped: 0, storageAvailable: true },
};
let client: QueryClient, root: Root, host: HTMLDivElement;
function Destination() { const location = useLocation(); return <p data-destination>{location.pathname + location.search}</p>; }
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(portalApi).mockReset().mockImplementation(async path => path.startsWith('/admin/analytics/live') ? live : { serverTimezone: 'Asia/Kolkata' });
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['config'], { serverTimezone: 'Asia/Kolkata' }); client.setQueryData(['analytics', 'live', 'all', 1], live);
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/analytics']}><Routes><Route path="/analytics" element={<AnalyticsPage />} /><Route path="/admin/support" element={<Destination />} /></Routes></MemoryRouter></QueryClientProvider>));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); client.clear(); vi.unstubAllGlobals(); });
describe('analytics support shortcut', () => {
  it('offers chat only for a verified signed-in customer and opens the returned conversation', async () => {
    const buttons = host.querySelectorAll<HTMLButtonElement>('button[aria-label^="Chat with"]');
    expect(buttons).toHaveLength(1);
    vi.mocked(portalApi).mockResolvedValueOnce({ ticket: { id: 'selected-ticket' }, created: false });
    await act(async () => buttons[0]!.click()); await flush();
    expect(portalApi).toHaveBeenCalledWith('/admin/support/customers/customer-1/chat', expect.objectContaining({ method: 'POST', body: '{}' }));
    expect(host.querySelector('[data-destination]')?.textContent).toBe('/admin/support?ticket=selected-ticket&compose=1');
  });
  it('keeps failures on the visitor row and allows retry without navigating', async () => {
    vi.mocked(portalApi).mockRejectedValueOnce(new Error('Customer is no longer online.'));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label^="Chat with"]')!.click()); await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Customer is no longer online.');
    expect(host.querySelector('[data-destination]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('button[aria-label^="Chat with"]')?.disabled).toBe(false);
  });
});
