// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SiteNoticeProvider, useSiteNotice } from '../apps/site/components/site-notices';

function NoticeTrigger() {
  const notify = useSiteNotice();
  return <button onClick={() => notify('Copied')}>Copy ID</button>;
}

const state = vi.hoisted(() => ({
  session: { user: { id: 'customer-1' }, supportNotifications: { csrfToken: 'csrf' } } as { user: { id: string }; supportNotifications: { csrfToken: string } } | null,
  signedOut: vi.fn(), sounds: [] as Array<{ notify: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }>,
}));
vi.mock('../apps/site/components/use-public-session', () => ({ usePublicSession: () => ({ session: state.session, consoleOrigin: 'https://console.example.test', signedOut: state.signedOut }) }));
vi.mock('@kineticrouter/portal-contract/support-client', async importOriginal => ({
  ...await importOriginal<object>(),
  SupportSoundController: class {
    notify = vi.fn(() => this.options.onState({ ready: false, blocked: true })); close = vi.fn();
    constructor(private options: { onState(state: { ready: boolean; blocked: boolean }): void }) { state.sounds.push(this); }
    start() {} connect() { return Promise.resolve(); } activate() { return Promise.resolve(); }
  },
}));
afterEach(() => { vi.unstubAllGlobals(); state.sounds.length = 0; state.session = { user: { id: 'customer-1' }, supportNotifications: { csrfToken: 'csrf' } }; });

describe('public-page notification UI', () => {
  it('renders a streamed reply on any public page, links its chat, and triggers shared sound', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let stream: ReadableStreamDefaultController<Uint8Array>;
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; controller.enqueue(new TextEncoder().encode('data: {"type":"ready","preferences":{"sound":true,"initialized":true}}\n\n')); } })));
    vi.stubGlobal('fetch', fetchImpl);
    const host = document.createElement('div'); document.body.appendChild(host); const root = createRoot(host);
    try {
      const renderPage = () => act(async () => root.render(<SiteNoticeProvider><NoticeTrigger /></SiteNoticeProvider>));
      await renderPage();
      const message = { id: 'reply-1', ticketId: 'ticket-1', sequence: 2, sender: 'admin', body: 'Hello from support', createdAt: new Date().toISOString() };
      await act(async () => { stream!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'message', message })}\n\n`)); await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(host.querySelector('.public-support-notice')?.textContent).toContain('Hello from support');
      expect(host.querySelector('a')?.href).toBe('https://console.example.test/support?ticket=ticket-1');
      await act(async () => host.querySelector('button')!.click());
      expect(host.querySelectorAll('.public-notices .public-notice')).toHaveLength(2);
      expect(host.querySelector('.public-notice:last-child')?.textContent).toContain('Copied');
      await act(async () => host.querySelector<HTMLButtonElement>('.public-notice:last-child button')!.click());
      expect(host.querySelectorAll('.public-notice')).toHaveLength(1);
      expect(host.querySelector('.public-support-notice')?.textContent).toContain('Hello from support');
      expect(state.sounds[0]!.notify).toHaveBeenCalledExactlyOnceWith('reply-1');
      expect(host.textContent).not.toContain('Enable sound');
      expect(host.textContent).not.toContain('Activate message sounds');
      expect(fetchImpl).toHaveBeenCalledWith('https://console.example.test/portal/v1/support/events', expect.objectContaining({ credentials: 'include' }));
      state.session = null;
      await renderPage();
      expect(host.querySelector('.public-support-notice')).toBeNull();
      expect(state.sounds[0]!.close).toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); host.remove(); }
  });
});
