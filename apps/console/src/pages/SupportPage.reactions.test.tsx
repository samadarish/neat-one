// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { SupportDetail, SupportMessage, SupportReaction, SupportTicket, SupportTicketPage } from '@kineticrouter/portal-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { portalApi } from '../lib/api';
import type { SupportReactionEvent } from '../lib/support-context';
import { groupSupportReactions, setSupportReaction, withSupportReactions } from '../lib/support-reactions';
import { SupportMessageBubble, SupportPage } from './SupportPage';

const state = vi.hoisted(() => ({ admin: false, listeners: new Set<(event: SupportReactionEvent) => void>() }));
vi.mock('../lib/api', async importOriginal => ({ ...await importOriginal<typeof import('../lib/api')>(), portalApi: vi.fn() }));
vi.mock('../lib/auth', () => ({ useAuth: () => ({ user: { id: 'reaction-test', role: state.admin ? 'admin' : 'user', status: 'active' } }) }));
vi.mock('../lib/support-context', () => ({ useSupport: () => ({
  presence: { status: 'online', mode: 'automatic' }, connection: 'connected', unreadCount: 0,
  soundEnabled: true, desktopEnabled: false, toggleSound: vi.fn(), enableDesktop: vi.fn(), testSound: vi.fn(), testReactionSound: vi.fn(), setPresence: vi.fn(),
  subscribeReactions: (listener: (event: SupportReactionEvent) => void) => { state.listeners.add(listener); return () => state.listeners.delete(listener); },
}) }));

const ticketId = '11111111-1111-4111-8111-111111111111';
const ticket: SupportTicket = {
  id: ticketId, subject: '429 errors', preferredLanguage: 'en', status: 'open', createdAt: '2026-11-16T10:00:00Z', updatedAt: '2026-11-16T10:10:00Z',
  lastMessage: 'Roughly how many requests?', lastSender: 'admin', messageCount: 2, unreadCount: 0,
};
const question: SupportMessage = { id: '22222222-2222-4222-8222-222222222222', ticketId, sequence: 1, sender: 'customer', body: 'Requests return 429.', createdAt: '2026-11-16T10:00:00Z' };
const answer: SupportMessage = { id: '33333333-3333-4333-8333-333333333333', ticketId, sequence: 2, sender: 'admin', body: 'Roughly how many requests run at once?', createdAt: '2026-11-16T10:10:00Z', reactions: [{ emoji: 'bulb', sender: 'admin' }] };
let host: HTMLDivElement, root: Root;
const clients: QueryClient[] = [];

beforeEach(() => {
  vi.clearAllMocks(); sessionStorage.clear(); state.admin = false; state.listeners.clear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); clients.splice(0).forEach(value => value.clear()); host.remove(); vi.unstubAllGlobals(); });

async function render(detail: SupportDetail = { ticket, messages: [question, answer], nextBefore: null }) {
  const admin = state.admin;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity }, mutations: { retry: false } } });
  client.setQueryData<SupportTicketPage>(['support', 'tickets', admin, 'open', '', 1], { items: [detail.ticket], total: 1, unreadCount: 0 });
  client.setQueryData<SupportDetail>(['support', 'detail', admin, ticketId], detail);
  clients.push(client);
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[`${admin ? '/admin/support' : '/support'}?ticket=${ticketId}`]}><SupportPage admin={admin} /></MemoryRouter></QueryClientProvider>));
}
async function until(check: () => void) {
  await vi.waitFor(async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); check(); });
}
const message = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
const textarea = () => host.querySelector<HTMLTextAreaElement>('[aria-label="Your message"]')!;
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea(), value);
    textarea().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const posts = () => vi.mocked(portalApi).mock.calls.filter(([, init]) => init?.method === 'POST');

describe('support reaction helpers', () => {
  it('groups by emoji in first-added order and sets one side at a time', () => {
    const reactions: SupportReaction[] = [{ emoji: 'check', sender: 'admin' }, { emoji: 'bulb', sender: 'customer' }, { emoji: 'check', sender: 'customer' }];
    expect(groupSupportReactions(reactions)).toEqual([{ emoji: 'check', senders: ['admin', 'customer'] }, { emoji: 'bulb', senders: ['customer'] }]);
    expect(groupSupportReactions([{ emoji: 'eyes' as never, sender: 'admin' }])).toEqual([]);
    expect(setSupportReaction(reactions, 'check', 'admin', false)).toEqual([{ emoji: 'bulb', sender: 'customer' }, { emoji: 'check', sender: 'customer' }]);
    expect(setSupportReaction([], 'handshake', 'admin', true)).toEqual([{ emoji: 'handshake', sender: 'admin' }]);
    expect(withSupportReactions(answer, [])).not.toHaveProperty('reactions');
  });
});

describe('support quotes and reaction badges', () => {
  it('shows a quote and badges with the viewer’s own reaction marked, and no actions outside a conversation', () => {
    const reply: SupportMessage = { ...question, id: 'reply', sequence: 3, replyTo: { id: answer.id, sequence: 2, sender: 'admin', body: '<b>Roughly</b> how many?' }, reactions: [{ emoji: 'check', sender: 'customer' }, { emoji: 'check', sender: 'admin' }] };
    const html = renderToStaticMarkup(<SupportMessageBubble message={reply} admin={false} />);
    expect(html).toContain('class="support-quote"');
    expect(html).toContain('kineticRouter Support');
    expect(html).toContain('&lt;b&gt;Roughly&lt;/b&gt; how many?');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('You and kineticRouter Support reacted with ✅ Done');
    expect(html).toMatch(/<button[^>]*class="support-reaction"[^>]*disabled/);
    expect(html).not.toContain('support-message-actions');
    expect(html).not.toContain('support-reaction-add');
  });
});

describe('replying and reacting in a conversation', () => {
  it('replies to a message, sends the quoted ID, and lets Esc cancel', async () => {
    await render();
    let saved: SupportDetail = { ticket, messages: [question, answer], nextBefore: null };
    vi.mocked(portalApi).mockImplementation(async (path, init) => {
      if (init?.method !== 'POST') return (path.includes('?') ? { items: [saved.ticket], total: 1, unreadCount: 0 } : saved) as never;
      const body = JSON.parse(String(init.body));
      const sent: SupportMessage = { ...question, id: 'sent', sequence: 3, body: body.message, replyTo: { id: answer.id, sequence: 2, sender: 'admin', body: answer.body } };
      saved = { ticket: { ...ticket, messageCount: 3 }, messages: [question, answer, sent], nextBefore: null };
      return { ticket: saved.ticket, message: sent } as never;
    });
    await act(async () => message(answer.id).querySelector<HTMLButtonElement>('[aria-label="Reply"]')!.click());
    expect(host.querySelector('.support-reply-preview')?.textContent).toContain('Replying to kineticRouter Support');
    await act(async () => textarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await until(() => expect(host.querySelector('.support-reply-preview')).toBeNull());
    await act(async () => message(answer.id).querySelector<HTMLButtonElement>('[aria-label="Reply"]')!.click());
    await type('About 12 at peak.');
    await act(async () => host.querySelector<HTMLButtonElement>('.support-compose-row button')!.click());
    await until(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]![0]).toBe(`/support/tickets/${ticketId}/messages`);
    expect(JSON.parse(String(posts()[0]![1]!.body))).toMatchObject({ message: 'About 12 at peak.', replyToMessageId: answer.id });
    await until(() => expect(host.querySelector('.support-reply-preview')).toBeNull());
    await until(() => expect(message('sent').querySelector('.support-quote')?.textContent).toContain(answer.body));
  });

  it('adds a reaction at once, keeps the server result, and puts it back when saving fails', async () => {
    await render();
    let fail = false;
    vi.mocked(portalApi).mockImplementation(async (_path, init) => {
      if (fail) throw new Error('Support is temporarily unavailable.');
      const { emoji, active } = JSON.parse(String(init?.body));
      return { ticketId, messageId: answer.id, reactions: setSupportReaction(answer.reactions, emoji, 'customer', active) } as never;
    });
    await act(async () => message(answer.id).querySelector<HTMLButtonElement>('[aria-label="Add reaction"]')!.click());
    const picker = document.querySelector<HTMLElement>('.support-reaction-picker')!;
    expect(picker.querySelectorAll('.support-reaction-option')).toHaveLength(6);
    await act(async () => picker.querySelector<HTMLButtonElement>('[aria-label="Thank you"]')!.click());
    expect(message(answer.id).querySelector('.support-reaction[aria-pressed="true"]')?.textContent).toContain('🤝');
    await until(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]![0]).toBe(`/support/tickets/${ticketId}/messages/${answer.id}/reactions`);
    expect(JSON.parse(String(posts()[0]![1]!.body))).toEqual({ emoji: 'handshake', active: true });
    // Choosing someone else's badge adds yours to it.
    fail = true;
    const bulb = [...message(answer.id).querySelectorAll<HTMLButtonElement>('.support-reaction')].find(button => button.textContent?.includes('💡'))!;
    await act(async () => bulb.click());
    await until(() => expect(host.textContent).toContain('Your reaction was not saved.'));
    const restored = [...message(answer.id).querySelectorAll<HTMLButtonElement>('.support-reaction')].find(button => button.textContent?.includes('💡'))!;
    expect(restored.getAttribute('aria-pressed')).toBe('false');
    expect(restored.textContent).toContain('1');
  });

  it('applies live reaction changes from the other side to the open conversation', async () => {
    await render();
    await act(async () => { for (const listener of state.listeners) listener({ ticketId, messageId: question.id, reactions: [{ emoji: 'thumbs_up', sender: 'admin' }] }); });
    const badge = message(question.id).querySelector<HTMLButtonElement>('.support-reaction')!;
    expect(badge.textContent).toContain('👍');
    expect(badge.getAttribute('aria-pressed')).toBe('false');
    expect(badge.getAttribute('aria-label')).toBe('kineticRouter Support reacted with 👍 Sounds good');
    await act(async () => { for (const listener of state.listeners) listener({ ticketId: 'another', messageId: question.id, reactions: [] }); });
    expect(message(question.id).querySelector('.support-reaction')).not.toBeNull();
  });

  it('keeps reactions visible but unchangeable for a customer once the ticket is resolved', async () => {
    await render({ ticket: { ...ticket, status: 'resolved' }, messages: [question, answer], nextBefore: null });
    expect(message(answer.id).querySelector<HTMLButtonElement>('.support-reaction')!.disabled).toBe(true);
    expect(message(answer.id).querySelector('[aria-label="Add reaction"]')).toBeNull();
    expect(message(answer.id).querySelector('[aria-label="Reply"]')).toBeNull();
    expect(message(answer.id).querySelector('[aria-label="Copy text"]')).not.toBeNull();
  });

  it('lets an administrator react and reply on a resolved ticket', async () => {
    state.admin = true;
    await render({ ticket: { ...ticket, status: 'resolved', ownerLabel: 'Northwind Labs' }, messages: [question, answer], nextBefore: null });
    expect(message(question.id).querySelector('[aria-label="Add reaction"]')).not.toBeNull();
    expect(message(question.id).querySelector('[aria-label="Reply"]')).not.toBeNull();
    await act(async () => message(question.id).querySelector<HTMLButtonElement>('[aria-label="Reply"]')!.click());
    expect(host.querySelector('.support-reply-preview')?.textContent).toContain('Replying to Northwind Labs');
  });
});
