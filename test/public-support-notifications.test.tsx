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
  it('keeps replies through navigation and session refresh, without replaying sound or marking the ticket read', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    let stream: ReadableStreamDefaultController<Uint8Array>;
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } })));
    vi.stubGlobal('fetch', fetchImpl);
    const host = document.createElement('div'); document.body.appendChild(host);
    const root = createRoot(host);
    const render = (page: string) => act(async () => root.render(<SiteNoticeProvider><main key={page}>{page}</main></SiteNoticeProvider>));
    const send = (sequence: number) => act(async () => {
      const message = { id: String(sequence), ticketId: 'ticket-1', sequence, sender: 'admin', body: `Reply ${sequence}`, createdAt: new Date().toISOString() };
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'message', message })}\n\n`));
      await vi.advanceTimersByTimeAsync(1);
    });
    try {
      await render('Home');
      await send(1); await send(2); await send(2); await send(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      await render('Models');
      expect(host.querySelectorAll('.public-support-notice')).toHaveLength(1);
      expect(host.textContent).toContain('3 new messages');
      expect(host.textContent).toContain('Reply 3');
      expect(state.sounds[0]!.notify).toHaveBeenCalledTimes(3);
      state.session!.supportNotifications.csrfToken = 'refreshed';
      await render('Pricing');
      expect(host.textContent).toContain('Reply 3');
      expect(state.sounds[1]!.notify).not.toHaveBeenCalled();
      const beforeDismiss = fetchImpl.mock.calls.length;
      await act(async () => host.querySelector<HTMLButtonElement>('.kr-pill-dismiss')!.click());
      expect(host.querySelector('.public-support-notice')).toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(beforeDismiss);
      await send(4);
      expect(host.textContent).toContain('New support message');
      await act(async () => { window.dispatchEvent(new Event('portal:signing-out')); });
      expect(host.querySelector('.public-support-notice')).toBeNull();
    } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
  });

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
