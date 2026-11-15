import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaygroundClient, readCapabilities, Sub2ApiClient } from '@kineticrouter/sub2api-client';
import type { AnalyticsBootstrap, PlaygroundTurnInput } from '@kineticrouter/portal-contract';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { MAX_SAVED_CHATS, MemoryConversationStore } from '../apps/bff/src/conversations';
import { MemoryAnalyticsStore } from '../apps/bff/src/analytics/memory-store';
import { MemoryPlaygroundSettingsStore } from '../apps/bff/src/playground-settings';
import { createSession } from '../apps/bff/src/session-store';

const owner = { id: '42', label: 'fixture@example.com' };
const rawKey = { id: 7, user_id: 42, name: 'Test key', key: 'sk-customer-fixture', status: 'active', group_id: 4, expires_at: null };
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\r\n\r\n`;
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

/** A portal whose model replies start with one word and then stay open until cancelled. */
async function portal() {
  const accountFetch = vi.fn(async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/keys/7')) return Response.json({ code: 0, data: rawKey });
    if (path.endsWith('/user/profile')) return Response.json({ code: 0, data: { id: 42, username: 'Customer', email: owner.label, role: 'user', status: 'active' } });
    return Response.json({ code: 0, data: {} });
  });
  const gatewayFetch = vi.fn(async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/models')) return Response.json({ data: [{ id: 'gpt-test' }] });
    if (path.endsWith('/chat/completions')) {
      const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(frame({ choices: [{ index: 0, delta: { content: 'Partial' } }] }))); } });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    }
    throw new Error(`Unexpected gateway fixture path ${path}`);
  });
  const settings = new MemoryPlaygroundSettingsStore();
  await settings.save({ revision: 0, enabledModelIds: ['gpt-test'], modelIdentities: [] });
  const history = new MemoryConversationStore();
  const instance = createApp(undefined, {
    conversationStore: history, playgroundSettingsStore: settings, analyticsEnabled: false,
    client: new Sub2ApiClient('https://account.invalid/api/v1', accountFetch as typeof fetch),
    playgroundClient: new PlaygroundClient('https://gateway.invalid/v1', gatewayFetch as typeof fetch),
  });
  closers.push(() => instance.store.close());
  const session = createSession({
    user: { id: owner.id, username: 'Customer', email: owner.label, role: 'user', status: 'active', balance: '10', concurrency: 1, avatarUrl: null },
    capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
    tokens: { accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000 },
  });
  await instance.store.set(session);
  const headers = { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' };
  const post = (path: string, body: unknown) => instance.app.request(`/portal/v1${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  /** Starts a reply in a new chat and reads it up to its first word. */
  const startReply = async () => {
    const input: PlaygroundTurnInput = { conversationId: randomUUID(), revision: 0, clientTurnId: randomUUID(), apiKeyId: '7', model: 'gpt-test', message: 'hello' };
    await history.create(owner, input.conversationId);
    const response = await post('/playground/chat', input);
    if (response.status !== 200) return { input, response, reader: undefined, received: '' };
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    let received = '';
    while (!received.includes('text_delta')) { const part = await reader.read(); if (part.done) break; received += decoder.decode(part.value); }
    return { input, response, reader, received };
  };
  return { ...instance, history, headers, post, startReply };
}

describe('playground replies', () => {
  it('lets an account run three replies at once and frees a slot when one ends', async () => {
    const fx = await portal();
    const running = [await fx.startReply(), await fx.startReply(), await fx.startReply()];
    closers.push(async () => { await Promise.all(running.map(reply => reply.reader?.cancel().catch(() => {}))); });
    for (const reply of running) expect(reply.response.status).toBe(200);

    const fourth = await fx.startReply();
    expect(fourth.response.status).toBe(429);
    expect((await fourth.response.json()).error.code).toBe('RATE_LIMITED');
    // The refused request never created a turn in its chat.
    expect((await fx.history.detail(owner.id, fourth.input.conversationId)).turns).toHaveLength(0);

    await running[0]!.reader!.cancel();
    await vi.waitFor(async () => expect((await fx.history.detail(owner.id, running[0]!.input.conversationId)).conversation.active).toBe(false));
    const next = await fx.startReply();
    running.push(next);
    expect(next.response.status).toBe(200);
  });

  it('gives a slot back when a request is refused before a reply starts', async () => {
    const fx = await portal();
    for (let attempt = 0; attempt < 5; attempt++) {
      const refused = await fx.post('/playground/chat', { conversationId: randomUUID(), revision: 0, clientTurnId: randomUUID(), apiKeyId: '7', model: 'not-enabled', message: 'hello' });
      expect(refused.status).toBe(400);
    }
    const reply = await fx.startReply();
    closers.push(async () => { await reply.reader?.cancel().catch(() => {}); });
    expect(reply.response.status).toBe(200);
  });

  it('on shutdown ends running replies, stores what was received, and refuses new ones', async () => {
    const fx = await portal();
    const reply = await fx.startReply();
    expect(reply.response.status).toBe(200);

    const drained = fx.playground.drain();
    const decoder = new TextDecoder();
    let rest = '';
    for (;;) { const part = await reply.reader!.read(); if (part.done) break; rest += decoder.decode(part.value); }
    await drained;

    expect(rest).toContain('STREAM_INTERRUPTED');
    const saved = await fx.history.detail(owner.id, reply.input.conversationId);
    expect(saved.turns[0]).toMatchObject({ assistantText: 'Partial', state: 'failed' });
    // The chat is usable again at once instead of waiting for its lease to expire.
    expect(saved.conversation.active).toBe(false);

    const refused = await fx.startReply();
    expect(refused.response.status).toBe(503);
    expect((await refused.response.json()).error.code).toBe('SERVICE_RESTARTING');
  });

  it('limits how many replies an account can start in a minute', async () => {
    const fx = await portal();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 21; attempt++) {
      statuses.push((await fx.post('/playground/chat', { conversationId: randomUUID(), revision: 0, clientTurnId: randomUUID(), apiKeyId: '7', model: 'not-enabled', message: 'hello' })).status);
    }
    expect(statuses.slice(0, 20).every(status => status === 400)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});

describe('saved chats', () => {
  it('limits how quickly an account can create and import chats', async () => {
    const fx = await portal();
    const created: number[] = [];
    for (let attempt = 0; attempt < 31; attempt++) created.push((await fx.post('/playground/conversations', { id: randomUUID() })).status);
    expect(created.slice(0, 30).every(status => status === 200)).toBe(true);
    expect(created[30]).toBe(429);

    const imported: number[] = [];
    const messages = [{ role: 'user', content: 'Saved question' }, { role: 'assistant', content: 'Saved answer', model: 'gpt-test' }];
    for (let attempt = 0; attempt < 11; attempt++) imported.push((await fx.post('/playground/conversations/import', { id: randomUUID(), messages })).status);
    expect(imported.slice(0, 10).every(status => status === 200)).toBe(true);
    expect(imported[10]).toBe(429);
  });

  it('caps the chats one account can keep and lets a deleted chat make room', async () => {
    const history = new MemoryConversationStore();
    const ids: string[] = [];
    for (let index = 0; index < MAX_SAVED_CHATS; index++) { const id = randomUUID(); ids.push(id); await history.create(owner, id); }
    await expect(history.create(owner, randomUUID())).rejects.toMatchObject({ status: 409, code: 'CHAT_LIMIT_REACHED' });
    // Repeating the request for a chat that already exists is not a new chat.
    await expect(history.create(owner, ids[0]!)).resolves.toMatchObject({ id: ids[0] });
    // Another account is unaffected, and deleting a chat frees a place.
    await expect(history.create({ id: '43', label: 'other@example.com' }, randomUUID())).resolves.toBeDefined();
    await history.remove(owner.id, ids[1]!);
    await expect(history.create(owner, randomUUID())).resolves.toBeDefined();
  });

  it('erases deleted chats after thirty days and unused empty chats after seven, and nothing else', async () => {
    const history = new MemoryConversationStore();
    const day = 86_400_000;
    const used = async () => {
      const id = randomUUID(); await history.create(owner, id);
      const begun = await history.begin(owner.id, { conversationId: id, revision: 0, clientTurnId: randomUUID(), apiKeyId: '7', model: 'gpt-test', message: 'Keep this' });
      await history.write(begun.turn, { assistantText: 'Answer', usage: null, firstTextMs: 1, durationMs: 2, limited: false, state: 'complete' });
      return id;
    };
    const deleted = await used(), kept = await used(), empty = randomUUID();
    await history.create(owner, empty);
    await history.remove(owner.id, deleted);

    // Nothing is old enough yet.
    expect(await history.sweep(Date.now() + 6 * day)).toEqual({ deleted: 0, empty: 0 });
    // After a week the unused chat goes; the deleted one is still recoverable by an administrator.
    expect(await history.sweep(Date.now() + 8 * day)).toEqual({ deleted: 0, empty: 1 });
    await expect(history.detail(null, deleted)).resolves.toBeDefined();
    // After thirty days the deleted chat and its messages are gone for everyone.
    expect(await history.sweep(Date.now() + 31 * day)).toEqual({ deleted: 1, empty: 0 });
    await expect(history.detail(null, deleted)).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });
    expect((await history.detail(owner.id, kept)).turns).toHaveLength(1);
  });
});

describe('analytics visits', () => {
  it('stops starting new visits for an address that opens too many in a minute, without failing the page', async () => {
    let now = Date.parse('2026-09-14T05:29:30Z');
    const storage = new MemoryAnalyticsStore();
    const instance = createApp(undefined, { analyticsEnabled: true, analyticsStore: storage, analyticsNow: () => now });
    closers.push(async () => { await instance.analytics.close(); await instance.store.close(); });
    const visit = async (cookie = '') => {
      const response = await instance.app.request('/portal/v1/analytics/bootstrap', {
        method: 'POST', headers: { origin: config.publicSiteOrigins[0]!, cookie, 'content-type': 'text/plain', 'user-agent': 'Mozilla/5.0 Chrome/120' },
        body: JSON.stringify({ tabId: randomUUID(), referrer: '' }),
      });
      const visitor = response.headers.getSetCookie().map(value => value.split(';')[0]!).find(value => value.startsWith('kr_analytics_visitor='));
      return { status: response.status, data: (await response.json() as { data: AnalyticsBootstrap }).data, visitor };
    };

    const first = await visit();
    expect(first.data.enabled).toBe(true);
    // A returning visitor reuses its visit and does not use up the allowance.
    for (let repeat = 0; repeat < 20; repeat++) expect((await visit(first.visitor)).data.enabled).toBe(true);
    for (let opened = 1; opened < 10; opened++) expect((await visit()).data.enabled).toBe(true);
    expect(storage.sessions.size).toBe(10);

    // Further visits from this address are answered normally but nothing is written or issued.
    for (let extra = 0; extra < 25; extra++) {
      const refused = await visit();
      expect(refused.status).toBe(200);
      expect(refused.data.enabled).toBe(false);
      expect(refused.visitor).toBeUndefined();
    }
    expect(storage.sessions.size).toBe(10);

    // The allowance returns with the next minute.
    now += 61_000;
    expect((await visit()).data.enabled).toBe(true);
    expect(storage.sessions.size).toBe(11);
  });
});
