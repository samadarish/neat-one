import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectTicket, UpstreamInput } from '@kineticrouter/portal-contract/upstreams';
import { logger } from '../apps/bff/src/logger';
import { ADDRESS_CHANGED, CAPTURE_BUDGET_MS, NOT_CONNECTED, SAVE_RETRY_MS, SESSION_ENDED, connectedSummary } from '../apps/bff/src/upstreams/browser-session';
import { CLOUDFLARE_CHALLENGE } from '../apps/bff/src/upstreams/cloudflare';
import { CaptureLimiter, ConnectService } from '../apps/bff/src/upstreams/connect';
import { payloadsFor, templateFor } from '../apps/bff/src/upstreams/fixtures/demo';
import { HttpTransport } from '../apps/bff/src/upstreams/http-transport';
import { NOT_SUB2API, sub2apiSessionClient, type PanelSessionClient } from '../apps/bff/src/upstreams/panel-session';
import type { SafeFetch } from '../apps/bff/src/upstreams/safe-fetch';
import { createCredentialBox } from '../apps/bff/src/upstreams/secrets';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type BrowserSessionAuth, type StoredAuth } from '../apps/bff/src/upstreams/store';
import { runSync } from '../apps/bff/src/upstreams/sync';

/**
 * Connect (connect.ts) and keeping a browser sign-in alive
 * (browser-session.ts), on a fake Sub2API panel: a SafeFetch that answers
 * like Sub2API 0.2.26 (auth/me, auth/refresh with rotation and no grace
 * period, the user endpoints) and records every request. Nothing here
 * reaches a network.
 */

const PANEL = 'https://panel.example.com';
const PORTAL = 'https://console.example.test';
const KEY = 'k'.repeat(24) + '-connect-sealing-key-0001';
const ADMIN = '42';
const DAY = 86_400_000;

type Call = { method: string; path: string; query: Record<string, string>; authorization: string | null; body: Record<string, unknown> | undefined };
type Reply = (call: Call) => Response | undefined | Promise<Response | undefined>;
type FakePanel = ReturnType<typeof sub2apiPanel>;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const ok = (data: unknown) => json({ code: 0, message: 'success', data });
const hex = (value: number) => value.toString(16).padStart(64, '0');
const jwt = (label: string) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(label).toString('base64url')}.c2lnbmF0dXJl`;
/** Sub2API middleware refusals: `{ code: "<CODE>", message }`. Service refusals: `{ code: <status>, message, reason }`. */
const refusedBy = (code: string, status = 401) => json({ code, message: 'refused' }, status);
const refusedWith = (reason: string, status = 401) => json({ code: status, message: 'refused', reason }, status);
/** A firewall or proxy in front of the panel refusing with its own web page: the panel never sees the request. */
const firewallPage = (status: number, server: string) => new Response(`<html><head><title>${status} Forbidden</title></head><body><center><h1>${status} Forbidden</h1></center><hr><center>${server}</center></body></html>`, { status, headers: { 'content-type': 'text/html', server } });

/** Every fake panel made in a test: none may ever be asked to sign in with a password, or to sign out. */
const panels: FakePanel[] = [];
afterEach(() => {
  for (const panel of panels.splice(0)) {
    expect(panel.calls.filter(call => /auth\/(login|logout|revoke)/.test(call.path))).toEqual([]);
  }
  vi.restoreAllMocks();
});

function sub2apiPanel(email = 'owner@example.com') {
  const calls: Call[] = [];
  const state = {
    email,
    issued: 0,
    browsers: 0,
    /** Access tokens the panel accepts, and whether each has expired. */
    access: new Map<string, 'ok' | 'expired'>(),
    /** Refresh tokens not used up yet: each works once. */
    refresh: new Set<string>(),
    /** Answers before the panel does, when it returns a reply. */
    reply: undefined as Reply | undefined,
    /** Refreshes wait for this, when set. */
    gate: undefined as Promise<void> | undefined,
  };
  const payloads = payloadsFor(templateFor('sub2api', 'connect'), Date.now());
  const sample = (payloads.usage as { data: { items: Array<Record<string, unknown>> } }).data.items[0]!;
  const usage = Array.from({ length: 5 }, (_, index) => ({ ...sample, id: 90_000 - index, created_at: new Date(Date.now() - index * 3_600_000).toISOString() }));
  /** A pair the panel hands the server on a refresh. */
  const issue = () => {
    state.issued++;
    const pair = { access: jwt(`server-${state.issued}`), refresh: `rt_${hex(0xa000 + state.issued)}` };
    state.access.set(pair.access, 'ok');
    state.refresh.add(pair.refresh);
    return pair;
  };
  /** A sign-in the owner made by hand in the browser tab. */
  const browser = () => {
    state.browsers++;
    const pair = { access: jwt(`browser-${state.browsers}`), refresh: `rt_${hex(state.browsers)}` };
    state.access.set(pair.access, 'ok');
    state.refresh.add(pair.refresh);
    return pair;
  };
  const fetch: SafeFetch = async (url, init = {}) => {
    const parsed = new URL(url);
    expect(parsed.origin).toBe(PANEL);
    const headers = new Headers(init.headers);
    const call: Call = {
      method: (init.method ?? 'GET').toUpperCase(), path: parsed.pathname.replace('/api/v1/', ''), query: Object.fromEntries(parsed.searchParams),
      authorization: headers.get('authorization'), body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const special = await state.reply?.(call);
    if (special) return special;
    if (call.path === 'auth/refresh') {
      if (state.gate) await state.gate;
      // Used up before the answer, with no grace period: a second use is refused.
      if (!state.refresh.delete(String(call.body?.refresh_token))) return refusedWith('REFRESH_TOKEN_INVALID');
      const pair = issue();
      return ok({ access_token: pair.access, refresh_token: pair.refresh, expires_in: 86_400, token_type: 'Bearer' });
    }
    if (call.path === 'auth/login' || call.path === 'auth/logout') return ok({});
    const access = state.access.get(call.authorization?.replace(/^Bearer /, '') ?? '');
    if (!access) return refusedBy('INVALID_TOKEN');
    if (access === 'expired') return refusedBy('TOKEN_EXPIRED');
    if (call.path === 'auth/me') return ok({ id: 7, email: state.email, username: 'owner', role: 'user', status: 'active', run_mode: 'standard' });
    if (call.path === 'user/profile') return ok((payloads.profile as { data: unknown }).data);
    if (call.path === 'groups/available') return ok((payloads.groups as { data: unknown }).data);
    if (call.path === 'groups/rates') return ok((payloads.rates as { data: unknown }).data);
    if (call.path === 'model-plaza') return ok((payloads.plaza as { data: unknown }).data);
    if (call.path === 'usage' || call.path === 'usage/errors') {
      const rows = call.path === 'usage' ? usage : [];
      const page = Number(call.query.page), size = Number(call.query.page_size);
      return ok({ items: rows.slice((page - 1) * size, page * size), total: rows.length, page, page_size: size, pages: Math.max(1, Math.ceil(rows.length / size)) });
    }
    return json({ code: 404, message: 'not found' }, 404);
  };
  const fake = {
    fetch, calls, state, issue, browser,
    paths: () => calls.map(call => `${call.method} ${call.path}`),
    refreshes: () => calls.filter(call => call.path === 'auth/refresh').length,
  };
  panels.push(fake);
  return fake;
}

const funding = { unit: 'USD' as const, unitsPerRawUnit: 1, basis: 'average' as const, purchases: [{ paid: { amount: 5, currency: 'USD' as const }, received: 5 }] };
const sub2apiInput = (extra: Partial<UpstreamInput> = {}): UpstreamInput => ({
  name: 'Captcha Relay', platform: 'sub2api', baseUrl: PANEL, website: '', routes: [], preferredRoute: null,
  auth: { method: 'browser_session' }, funding, notes: '', ...extra,
});

/** A live-mode service on the fake panel: memory store, real sealing, the HTTP transport and session calls over the fake fetch. Retries of failed writes do not wait. */
function live(panel: FakePanel, store = new MemoryUpstreamStore(), now?: () => number, sessions: PanelSessionClient = sub2apiSessionClient(panel.fetch)) {
  const credentials = createCredentialBox({ mode: 'live', encryptionKey: KEY });
  const transport = new HttpTransport(panel.fetch, { providersAtOnce: 4, wait: async () => {} });
  const service = new UpstreamService(store, transport,
    { async get(url) { return { status: 404, contentType: 'text/plain', body: new Uint8Array(), url }; } },
    { async ping() { return { ok: true, ms: 40 }; } },
    { credentials, sessions, wait: async () => {} });
  const connect = new ConnectService(service, { live: true, portalOrigin: PORTAL, ...(now ? { now } : {}) });
  const stored = async (id: string): Promise<StoredAuth | undefined> => {
    const sealed = await store.readCredentials(id);
    return sealed ? credentials.open(sealed, { providerId: id, origin: PANEL }) : undefined;
  };
  return { store, credentials, transport, service, connect, stored };
}
type Live = ReturnType<typeof live>;

/** A provider waiting for Connect, with its background icon and address checks finished. */
async function added(env: Live, input = sub2apiInput()) {
  const { id } = await env.service.create(input);
  await vi.waitFor(async () => expect((await env.store.getProvider(id))!.routeTests.length).toBeGreaterThan(0));
  return id;
}

/** A provider already connected, with a pair the panel issued; `bundle` overrides its fields. */
async function connected(env: Live, panel: FakePanel, bundle: Partial<BrowserSessionAuth> = {}) {
  const id = await added(env);
  const pair = panel.issue();
  const auth: BrowserSessionAuth = { method: 'browser_session', accessToken: pair.access, refreshToken: pair.refresh, accessExpiresAt: Date.now() + DAY, account: panel.state.email, renewedAt: Date.now(), ...bundle };
  await env.service.edit(id, current => { current.auth = connectedSummary(panel.state.email, new Date().toISOString()); }, () => env.credentials.seal({ providerId: id, origin: PANEL, auth }));
  panel.calls.length = 0;
  return { id, pair };
}

const body = (ticket: Pick<ConnectTicket, 'secret' | 'panelOrigin'>, session: { access: string; refresh: string }, extra: Record<string, unknown> = {}) => ({
  secret: ticket.secret, panelOrigin: ticket.panelOrigin,
  session: { accessToken: session.access, refreshToken: session.refresh, expiresAt: Date.now() + DAY, user: { email: 'whatever' } }, ...extra,
});
const failureOf = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error as { status: number; code: string; message: string }; }
  throw new Error('Expected it to fail.');
};

// ---------------------------------------------------------------- Tickets

describe('Connect tickets', () => {
  it('binds a ticket to the provider, its panel origin and the administrator, and keeps only the SHA-256 of its secret', async () => {
    const env = live(sub2apiPanel());
    const id = await added(env);
    const ticket = await env.connect.mint(id, ADMIN);
    expect(ticket).toMatchObject({
      captureUrl: `${PORTAL}/portal/v1/upstreams-connect/${ticket.ticketId}`, panelLoginUrl: `${PANEL}/login`, panelOrigin: PANEL, providerName: 'Captcha Relay',
    });
    expect(ticket.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(ticket.expiresAt) - Date.now()).toBeGreaterThan(9.9 * 60_000);
    const kept = (await env.store.readConnectTicket(ticket.ticketId))!;
    expect(kept).toMatchObject({ upstreamId: id, adminId: ADMIN, panelOrigin: PANEL, state: 'waiting', usedAt: null });
    expect(JSON.stringify(kept)).not.toContain(ticket.secret);
    expect(kept.secretHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('answers 409 CONNECT_LIVE_ONLY in demo mode, and refuses a provider that is not on Sub2API', async () => {
    const env = live(sub2apiPanel());
    const id = await added(env);
    const demo = new ConnectService(env.service, { live: false, portalOrigin: PORTAL });
    expect(await failureOf(demo.mint(id, ADMIN))).toMatchObject({ status: 409, code: 'CONNECT_LIVE_ONLY' });
    await env.store.saveProvider({ ...(await env.store.getProvider(id))!, id: 'newapi-one', platform: 'newapi', auth: { method: 'access_token', tokenHint: '…' } });
    expect(await failureOf(env.connect.mint('newapi-one', ADMIN))).toMatchObject({ status: 400, code: 'CONNECT_SUB2API_ONLY' });
    expect(await failureOf(env.connect.mint('missing', ADMIN))).toMatchObject({ status: 404 });
  });

  it('refuses a wrong secret and a wrong panel without using the ticket up, then serves exactly one capture', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const id = await added(env);
    const ticket = await env.connect.mint(id, ADMIN);
    const signIn = panel.browser();
    expect(await failureOf(env.connect.capture(ticket.ticketId, body({ ...ticket, secret: 'x'.repeat(43) }, signIn)))).toMatchObject({ status: 403, code: 'CONNECT_SECRET_INVALID' });
    expect(await failureOf(env.connect.capture(ticket.ticketId, body(ticket, signIn, { panelOrigin: 'https://other.example.com' })))).toMatchObject({ status: 400, code: 'CONNECT_WRONG_PANEL' });
    expect(await failureOf(env.connect.capture('00000000-0000-4000-8000-000000000000', body(ticket, signIn)))).toMatchObject({ status: 404, code: 'CONNECT_TICKET_NOT_FOUND' });
    expect(panel.calls).toEqual([]);
    expect(await env.connect.capture(ticket.ticketId, body(ticket, signIn))).toEqual({ state: 'connected', account: 'owner@example.com' });
    expect(await failureOf(env.connect.capture(ticket.ticketId, body(ticket, panel.browser())))).toMatchObject({ status: 409, code: 'CONNECT_TICKET_USED' });
    expect(panel.refreshes()).toBe(1);
  });

  it('lets only one of two captures at once claim the ticket', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const id = await added(env);
    const ticket = await env.connect.mint(id, ADMIN);
    const signIn = panel.browser();
    const results = await Promise.allSettled([env.connect.capture(ticket.ticketId, body(ticket, signIn)), env.connect.capture(ticket.ticketId, body(ticket, signIn))]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'CONNECT_TICKET_USED' } });
    expect(panel.refreshes()).toBe(1);
  });

  it('expires after 10 minutes, says so, and is removed an hour later', async () => {
    let clock = Date.now();
    const panel = sub2apiPanel();
    const env = live(panel, new MemoryUpstreamStore(), () => clock);
    const id = await added(env);
    const ticket = await env.connect.mint(id, ADMIN);
    expect(await env.connect.status(id, ticket.ticketId, ADMIN)).toEqual({ state: 'waiting', account: null, message: null });
    clock += 10 * 60_000 + 1;
    expect(await env.connect.status(id, ticket.ticketId, ADMIN)).toMatchObject({ state: 'expired', account: null });
    expect(await failureOf(env.connect.capture(ticket.ticketId, body(ticket, panel.browser())))).toMatchObject({ status: 409, code: 'CONNECT_TICKET_EXPIRED' });
    expect(panel.calls).toEqual([]);
    clock += 61 * 60_000;
    await env.connect.mint(id, ADMIN);
    expect(await env.store.readConnectTicket(ticket.ticketId)).toBeUndefined();
  });

  it('shows a ticket only to the administrator who made it, on its own provider', async () => {
    const env = live(sub2apiPanel());
    const id = await added(env);
    const other = await added(env, sub2apiInput({ name: 'Other', baseUrl: 'https://other-panel.example.com' }));
    const ticket = await env.connect.mint(id, ADMIN);
    expect(await failureOf(env.connect.status(id, ticket.ticketId, 'another-admin'))).toMatchObject({ status: 404, code: 'CONNECT_TICKET_NOT_FOUND' });
    expect(await failureOf(env.connect.status(other, ticket.ticketId, ADMIN))).toMatchObject({ status: 404 });
    expect(await failureOf(env.connect.status(id, 'not-a-ticket', ADMIN))).toMatchObject({ status: 404 });
  });

  it('goes with its provider when that is removed', async () => {
    const env = live(sub2apiPanel());
    const id = await added(env);
    const ticket = await env.connect.mint(id, ADMIN);
    await env.service.remove(id);
    expect(await env.store.readConnectTicket(ticket.ticketId)).toBeUndefined();
  });
});

describe('the limit on captures per caller address', () => {
  it('keeps at most the limit per address however many refused captures follow, and lifts a window after the counted ones', () => {
    const WINDOW = 10 * 60_000;
    let now = 1_000_000;
    const limiter = new CaptureLimiter(20, WINDOW, () => now);
    const kept = (key: string) => (limiter as unknown as { hits: Map<string, number[]> }).hits.get(key)?.length ?? 0;
    for (let attempt = 0; attempt < 20; attempt++) expect(limiter.hit('203.0.113.9')).toBe(false);
    // A flood from one address: 10,000 refusals over 500 s, none of them counted.
    for (let attempt = 0; attempt < 10_000; attempt++) {
      now += 50;
      expect(limiter.hit('203.0.113.9')).toBe(true);
    }
    expect(kept('203.0.113.9')).toBe(20);
    // Another address is not held back.
    expect(limiter.hit('198.51.100.4')).toBe(false);
    // Refusals carry on, yet the limit lifts a window after the 20 it counted.
    now = 1_000_000 + WINDOW - 1;
    expect(limiter.hit('203.0.113.9')).toBe(true);
    now = 1_000_000 + WINDOW + 1;
    expect(limiter.hit('203.0.113.9')).toBe(false);
    expect(kept('203.0.113.9')).toBe(1);
  });
});

// ---------------------------------------------------------------- Taking a sign-in over

describe('taking over a sign-in made in the browser', () => {
  it('asks auth/me, renews at once, and stores the new pair sealed: no token in the reply, the record or a log', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const logged: unknown[] = [];
    for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const) {
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => { logged.push(args); }) as never);
    }
    const id = await added(env);
    const ticket = await env.connect.mint(id, ADMIN);
    const signIn = panel.browser();
    panel.calls.length = 0;
    const result = await env.connect.capture(ticket.ticketId, body(ticket, signIn));
    expect(result).toEqual({ state: 'connected', account: 'owner@example.com' });
    // auth/me with the tab's access token, then the refresh with the tab's refresh token, in that order.
    expect(panel.calls.slice(0, 2).map(call => [call.method, call.path])).toEqual([['GET', 'auth/me'], ['POST', 'auth/refresh']]);
    expect(panel.calls[0]!.authorization).toBe(`Bearer ${signIn.access}`);
    expect(panel.calls[1]!.body).toEqual({ refresh_token: signIn.refresh });
    // The server owns a pair the browser never saw; the tab's refresh token is used up.
    const kept = await env.stored(id) as BrowserSessionAuth;
    expect(kept).toMatchObject({ method: 'browser_session', accessToken: jwt('server-1'), refreshToken: `rt_${hex(0xa001)}`, account: 'owner@example.com' });
    expect(panel.state.refresh.has(signIn.refresh)).toBe(false);
    const sealed = (await env.store.readCredentials(id))!;
    expect(sealed.startsWith('v1.')).toBe(true);
    const record = (await env.store.getProvider(id))!;
    expect(record.auth).toMatchObject({ method: 'browser_session', account: 'owner@example.com', state: 'connected', reason: null });
    expect(await env.connect.status(id, ticket.ticketId, ADMIN)).toEqual({ state: 'connected', account: 'owner@example.com', message: null });
    // The sync Connect starts in the background reads the panel with the server's own pair.
    await vi.waitFor(async () => expect((await env.store.getProvider(id))!.lastSync.status).toBe('ok'));
    const visible = JSON.stringify([result, record, await env.service.detail(id), await env.service.list(), await env.store.readConnectTicket(ticket.ticketId), logged]);
    for (const secret of [signIn.access, signIn.refresh, kept.accessToken, kept.refreshToken, ticket.secret]) {
      expect(sealed.includes(secret)).toBe(false);
      expect(visible.includes(secret)).toBe(false);
    }
  });

  it('renews first when the tab’s access token already expired, and asks auth/me with the new one', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const id = await added(env);
    const ticket = await env.connect.mint(id, ADMIN);
    const signIn = panel.browser();
    panel.state.access.set(signIn.access, 'expired');
    panel.calls.length = 0;
    expect(await env.connect.capture(ticket.ticketId, body(ticket, signIn))).toEqual({ state: 'connected', account: 'owner@example.com' });
    expect(panel.calls.slice(0, 3).map(call => call.path)).toEqual(['auth/me', 'auth/refresh', 'auth/me']);
    expect(panel.calls[2]!.authorization).toBe(`Bearer ${jwt('server-1')}`);
    expect(panel.refreshes()).toBe(1);
    expect(await env.stored(id)).toMatchObject({ accessToken: jwt('server-1'), refreshToken: `rt_${hex(0xa001)}` });
  });

  it.each<[string, () => Response, number, string]>([
    ['session binding', () => refusedBy('SESSION_BINDING_MISMATCH'), 409, 'ties each sign-in to one browser (session binding)'],
    ['a revoked sign-in', () => refusedBy('TOKEN_REVOKED'), 409, 'password was changed'],
    ['Cloudflare’s check', () => new Response('<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>', { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }), 502, CLOUDFLARE_CHALLENGE],
    ['an address that is not Sub2API', () => new Response('<html>not here</html>', { status: 404, headers: { 'content-type': 'text/html' } }), 502, NOT_SUB2API],
  ])('refuses a sign-in when auth/me meets %s, says why, and uses the ticket up', async (_name, reply, status, words) => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const id = await added(env);
    const ticket = await env.connect.mint(id, ADMIN);
    panel.state.reply = call => call.path === 'auth/me' ? reply() : undefined;
    const failure = await failureOf(env.connect.capture(ticket.ticketId, body(ticket, panel.browser())));
    expect(failure.status).toBe(status);
    expect(failure.message).toContain(words);
    // Never advice the dashboard cannot follow: it has no place for a Sub2API key.
    expect(failure.message).not.toMatch(/API key/i);
    expect(panel.refreshes()).toBe(0);
    expect(await env.connect.status(id, ticket.ticketId, ADMIN)).toMatchObject({ state: 'failed', message: failure.message });
    expect((await env.store.getProvider(id))!.auth).toMatchObject({ state: 'needs_connect' });
    expect(await env.store.readCredentials(id)).toBeUndefined();
  });

  it('says plainly when the panel will not renew the sign-in it was sent', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const id = await added(env);
    const ticket = await env.connect.mint(id, ADMIN);
    const signIn = panel.browser();
    panel.state.refresh.delete(signIn.refresh);
    expect(await failureOf(env.connect.capture(ticket.ticketId, body(ticket, signIn)))).toMatchObject({ status: 409, code: 'CONNECT_REFUSED', message: expect.stringContaining('would not renew') });
    expect(await env.store.readCredentials(id)).toBeUndefined();
  });

  it('drops a stored password when the provider connects instead, and warns when the account is not the saved one', async () => {
    const panel = sub2apiPanel('owner@example.com');
    const env = live(panel);
    const id = await added(env);
    await env.service.edit(id, current => { current.auth = { method: 'password', login: 'saved@example.com' }; },
      () => env.credentials.seal({ providerId: id, origin: PANEL, auth: { method: 'password', login: 'saved@example.com', password: 'not-used-password' } }));
    const ticket = await env.connect.mint(id, ADMIN);
    await env.connect.capture(ticket.ticketId, body(ticket, panel.browser()));
    expect(await env.connect.status(id, ticket.ticketId, ADMIN)).toEqual({
      state: 'connected', account: 'owner@example.com', message: expect.stringContaining('not saved@example.com'),
    });
    expect(await env.stored(id)).toMatchObject({ method: 'browser_session', account: 'owner@example.com' });
    expect(JSON.stringify(await env.stored(id))).not.toContain('not-used-password');
  });

  it('stores the taken-over sign-in again when a write fails once, since the browser’s refresh token is used up by then', async () => {
    const panel = sub2apiPanel();
    const store = new MemoryUpstreamStore();
    const env = live(panel, store);
    const id = await added(env);
    const ticket = await env.connect.mint(id, ADMIN);
    const save = store.saveProvider.bind(store);
    let failures = 0;
    vi.spyOn(store, 'saveProvider').mockImplementation(async (record, credentials) => {
      if (typeof credentials === 'string' && failures < 1) { failures++; throw new Error('The storage is down.'); }
      return save(record, credentials);
    });
    expect(await env.connect.capture(ticket.ticketId, body(ticket, panel.browser()))).toEqual({ state: 'connected', account: 'owner@example.com' });
    expect(failures).toBe(1);
    expect(await env.stored(id)).toMatchObject({ accessToken: jwt('server-1'), refreshToken: `rt_${hex(0xa001)}` });
    expect((await store.getProvider(id))!.auth).toMatchObject({ state: 'connected' });
  });

  it('gives each panel call only what is left of the capture’s time, so the extension hears back before it stops waiting', async () => {
    const panel = sub2apiPanel();
    const real = sub2apiSessionClient(panel.fetch);
    const limits: Array<[string, number | undefined]> = [];
    const sessions: PanelSessionClient = {
      me: (origin, token, timeoutMs) => { limits.push(['me', timeoutMs]); return real.me(origin, token, timeoutMs); },
      refresh: (origin, token, timeoutMs) => { limits.push(['refresh', timeoutMs]); return real.refresh(origin, token, timeoutMs); },
    };
    const env = live(panel, undefined, undefined, sessions);
    const id = await added(env);
    const ticket = await env.connect.mint(id, ADMIN);
    const signIn = panel.browser();
    panel.state.access.set(signIn.access, 'expired');
    await env.connect.capture(ticket.ticketId, body(ticket, signIn));
    expect(limits.map(([call]) => call)).toEqual(['me', 'refresh', 'me']);
    for (const [, timeoutMs] of limits) {
      expect(timeoutMs).toBeGreaterThan(0);
      expect(timeoutMs).toBeLessThanOrEqual(CAPTURE_BUDGET_MS);
    }
    expect(CAPTURE_BUDGET_MS).toBeLessThan(25_000);
  });
});

// ---------------------------------------------------------------- Keeping it alive

const nearExpiry = () => ({ accessExpiresAt: Date.now() + 60_000, renewedAt: Date.now() - DAY });

describe('keeping a browser sign-in alive', () => {
  it('renews an access token that expires within 10 minutes before using it, and stores the new pair first', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const { id } = await connected(env, panel, { accessExpiresAt: Date.now() + 5 * 60_000, renewedAt: Date.now() - DAY });
    let storedAtFirstRead: string | undefined;
    panel.state.reply = async call => {
      if (call.path === 'user/profile' && storedAtFirstRead === undefined) storedAtFirstRead = (await env.stored(id) as BrowserSessionAuth).accessToken;
      return undefined;
    };
    await runSync(env.service, env.transport, id, Date.now());
    expect(panel.paths()[0]).toBe('POST auth/refresh');
    const renewed = jwt('server-2');
    expect(storedAtFirstRead).toBe(renewed);
    expect(panel.calls.filter(call => call.path !== 'auth/refresh').every(call => call.authorization === `Bearer ${renewed}`)).toBe(true);
    expect((await env.store.getProvider(id))!.lastSync).toMatchObject({ status: 'ok' });
    expect(panel.refreshes()).toBe(1);
  });

  it('renews once on 401 TOKEN_EXPIRED and reads on with the new token', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const { id, pair } = await connected(env, panel);
    panel.state.access.set(pair.access, 'expired');
    await runSync(env.service, env.transport, id, Date.now());
    expect(panel.paths().slice(0, 3)).toEqual(['GET user/profile', 'POST auth/refresh', 'GET user/profile']);
    expect((await env.store.getProvider(id))!.lastSync).toMatchObject({ status: 'ok' });
    expect(await env.stored(id)).toMatchObject({ accessToken: jwt('server-2') });
    expect(panel.refreshes()).toBe(1);
  });

  it('shares one renewal between reads at the same time', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const { id } = await connected(env, panel, nearExpiry());
    let release!: () => void;
    panel.state.gate = new Promise<void>(resolve => { release = resolve; });
    // Two transports, so nothing but the session keeper puts the reads in order; and a Test connection besides.
    const second = new HttpTransport(panel.fetch, { providersAtOnce: 4, wait: async () => {} });
    const reads = Promise.all([
      runSync(env.service, env.transport, id, Date.now()),
      runSync(env.service, second, id, Date.now()),
      env.service.testConnection(sub2apiInput(), id),
    ]);
    await vi.waitFor(() => expect(panel.refreshes()).toBe(1));
    release();
    const [, , test] = await reads;
    expect(test).toMatchObject({ ok: true, account: 'owner@example.com' });
    expect(panel.refreshes()).toBe(1);
    const record = (await env.store.getProvider(id))!;
    expect(record.lastSync).toMatchObject({ status: 'ok' });
    expect(record.auth).toMatchObject({ state: 'connected' });
  });

  it('stores the renewed pair again when a write fails once, and reads on with it', async () => {
    const panel = sub2apiPanel();
    const store = new MemoryUpstreamStore();
    const env = live(panel, store);
    const { id } = await connected(env, panel, nearExpiry());
    const save = store.saveProvider.bind(store);
    let failures = 0;
    vi.spyOn(store, 'saveProvider').mockImplementation(async (record, credentials) => {
      if (typeof credentials === 'string' && failures < 1) { failures++; throw new Error('The storage is down.'); }
      return save(record, credentials);
    });
    await runSync(env.service, env.transport, id, Date.now());
    expect(failures).toBe(1);
    const record = (await store.getProvider(id))!;
    expect(record.auth).toMatchObject({ state: 'connected' });
    expect(record.lastSync).toMatchObject({ status: 'ok' });
    expect(await env.stored(id)).toMatchObject({ accessToken: jwt('server-2'), refreshToken: `rt_${hex(0xa002)}` });
    expect(panel.refreshes()).toBe(1);
  });

  it('leaves a clear needs_connect when the renewed pair cannot be stored however often it is tried', async () => {
    const panel = sub2apiPanel();
    const store = new MemoryUpstreamStore();
    const env = live(panel, store);
    const { id } = await connected(env, panel, nearExpiry());
    const save = store.saveProvider.bind(store);
    let failures = 0;
    // Every write of a new pair fails; the write that ends the sign-in (no pair) gets through.
    vi.spyOn(store, 'saveProvider').mockImplementation(async (record, credentials) => {
      if (typeof credentials === 'string') { failures++; throw new Error('The storage is down.'); }
      return save(record, credentials);
    });
    await runSync(env.service, env.transport, id, Date.now());
    expect(failures).toBe(1 + SAVE_RETRY_MS.length);
    const record = (await store.getProvider(id))!;
    expect(record.auth).toMatchObject({ method: 'browser_session', state: 'needs_connect', reason: SESSION_ENDED.save_failed, account: 'owner@example.com' });
    expect(record.lastSync).toMatchObject({ status: 'error', message: SESSION_ENDED.save_failed });
    expect(record.credentialsRejected).toBe(false);
    expect(await store.readCredentials(id)).toBeUndefined();
    // Only the refresh reached the panel: nothing used the pair that was lost.
    expect(panel.paths()).toEqual(['POST auth/refresh']);
  });

  it.each<[string, () => Partial<BrowserSessionAuth>, (panel: FakePanel) => Reply, string]>([
    ['401 SESSION_BINDING_MISMATCH on a read', () => ({}), () => call => call.path === 'user/profile' ? refusedBy('SESSION_BINDING_MISMATCH') : undefined, SESSION_ENDED.binding],
    ['401 TOKEN_REVOKED on a read', () => ({}), () => call => call.path === 'user/profile' ? refusedBy('TOKEN_REVOKED') : undefined, SESSION_ENDED.revoked],
    ['401 USER_INACTIVE on a read', () => ({}), () => call => call.path === 'user/profile' ? refusedBy('USER_INACTIVE') : undefined, SESSION_ENDED.disabled],
    ['401 REFRESH_TOKEN_INVALID on a renewal', nearExpiry, panel => call => { if (call.path === 'auth/refresh') panel.state.refresh.clear(); return undefined; }, SESSION_ENDED.expired],
    ['401 SESSION_BINDING_MISMATCH on a renewal', nearExpiry, () => call => call.path === 'auth/refresh' ? refusedWith('SESSION_BINDING_MISMATCH') : undefined, SESSION_ENDED.binding],
    ['403 from a panel in backend mode on a renewal', nearExpiry, () => call => call.path === 'auth/refresh' ? json({ code: 403, message: 'Backend mode is active. Only admin login is allowed.' }, 403) : undefined, SESSION_ENDED.backend],
    ['a 401 right after a renewal', nearExpiry, () => call => call.path === 'user/profile' ? refusedBy('INVALID_TOKEN') : undefined, SESSION_ENDED.after_refresh],
  ])('marks needs_connect on %s, drops the pair, and calls the panel no more', async (_name, bundle, reply, reason) => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const { id } = await connected(env, panel, bundle());
    panel.state.reply = reply(panel);
    await runSync(env.service, env.transport, id, Date.now());
    const record = (await env.store.getProvider(id))!;
    expect(reason).not.toMatch(/API key/i);
    // connectedAt stays: the page says "Sign in again" rather than "Not connected yet".
    expect(record.auth).toEqual({ method: 'browser_session', account: 'owner@example.com', connectedAt: expect.any(String), state: 'needs_connect', reason });
    expect(record.lastSync).toMatchObject({ status: 'error', message: reason });
    expect(record.credentialsRejected).toBe(false);
    expect(await env.store.readCredentials(id)).toBeUndefined();
    expect((await env.service.detail(id)).upstream.auth).toMatchObject({ state: 'needs_connect', reason });
    expect((await env.service.list()).find(item => item.id === id)!.auth).toMatchObject({ state: 'needs_connect', reason });
    // Nothing calls the panel until the owner connects again.
    const before = panel.calls.length;
    expect(await failureOf(env.service.sync(id))).toMatchObject({ status: 409, code: 'CONNECT_REQUIRED', message: reason });
    await runSync(env.service, env.transport, id, Date.now());
    expect(await env.service.testConnection(sub2apiInput(), id)).toEqual({ ok: false, message: reason });
    expect(panel.calls.length).toBe(before);
  });

  it.each<[string, () => Partial<BrowserSessionAuth>, Reply]>([
    ['a renewal (nginx 403)', nearExpiry, call => call.path === 'auth/refresh' ? firewallPage(403, 'nginx') : undefined],
    ['a read (Tengine 401)', () => ({}), call => call.path === 'user/profile' ? firewallPage(401, 'Tengine') : undefined],
  ])('keeps the sign-in when a firewall in front of the panel refuses %s with its own web page', async (_name, bundle, reply) => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const { id, pair } = await connected(env, panel, bundle());
    panel.state.reply = reply;
    await runSync(env.service, env.transport, id, Date.now());
    const record = (await env.store.getProvider(id))!;
    expect(record.auth).toMatchObject({ state: 'connected', reason: null });
    expect(record.lastSync).toMatchObject({ status: 'error', message: expect.stringContaining('in front of the panel') });
    expect(record.credentialsRejected).toBe(false);
    expect(await env.stored(id)).toMatchObject({ refreshToken: pair.refresh });
    // The panel never saw it: the next read goes ahead with the same pair.
    panel.state.reply = undefined;
    await runSync(env.service, env.transport, id, Date.now());
    expect((await env.store.getProvider(id))!.lastSync).toMatchObject({ status: 'ok' });
  });

  it('keeps the sign-in when a firewall answers Test connection’s auth/me with its own web page', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const { id, pair } = await connected(env, panel);
    panel.state.reply = call => call.path === 'auth/me' ? firewallPage(403, 'Tengine') : undefined;
    expect(await env.service.testConnection(sub2apiInput(), id)).toEqual({ ok: false, message: expect.stringContaining('in front of the panel') });
    expect((await env.store.getProvider(id))!.auth).toMatchObject({ state: 'connected' });
    expect(await env.stored(id)).toMatchObject({ refreshToken: pair.refresh });
  });

  it('keeps the stored pair when a renewal fails because the panel is limiting', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const { id, pair } = await connected(env, panel, nearExpiry());
    panel.state.reply = call => call.path === 'auth/refresh' ? json({ code: 429, message: 'slow down' }, 429) : undefined;
    await runSync(env.service, env.transport, id, Date.now());
    const record = (await env.store.getProvider(id))!;
    expect(record.auth).toMatchObject({ state: 'connected' });
    expect(record.lastSync).toMatchObject({ status: 'error' });
    expect(await env.stored(id)).toMatchObject({ refreshToken: pair.refresh });
  });

  it('tests the connection with auth/me only, renewing first when needed', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const { id } = await connected(env, panel, nearExpiry());
    expect(await env.service.testConnection(sub2apiInput(), id)).toEqual({ ok: true, message: expect.any(String), account: 'owner@example.com' });
    expect(panel.paths()).toEqual(['POST auth/refresh', 'GET auth/me']);
    expect(await env.service.testConnection(sub2apiInput())).toMatchObject({ ok: false, message: expect.stringContaining('Save the provider') });
  });
});

// ---------------------------------------------------------------- The provider form

describe('the provider form with a browser sign-in', () => {
  it('adds a Sub2API provider that waits for Connect, reading nothing', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const id = await added(env);
    const record = (await env.store.getProvider(id))!;
    expect(record.auth).toEqual({ method: 'browser_session', account: null, connectedAt: null, state: 'needs_connect', reason: NOT_CONNECTED });
    expect(record.lastSync.status).toBe('never');
    expect(await env.store.readCredentials(id)).toBeUndefined();
    expect(panel.calls).toEqual([]);
    expect(await failureOf(env.service.create(sub2apiInput({ platform: 'newapi', baseUrl: 'https://newapi.example.com' })))).toMatchObject({ status: 400, code: 'AUTH_METHOD_UNSUPPORTED' });
  });

  it('keeps the pair while the panel origin stays, and drops it when the origin changes', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const { id } = await connected(env, panel);
    const sealed = await env.store.readCredentials(id);
    await env.service.update(id, sub2apiInput({ name: 'Renamed' }));
    expect(await env.store.readCredentials(id)).toBe(sealed);
    expect((await env.store.getProvider(id))!.auth).toMatchObject({ state: 'connected' });
    await env.service.update(id, sub2apiInput({ baseUrl: 'https://moved-panel.example.com' }));
    expect(await env.store.readCredentials(id)).toBeUndefined();
    expect((await env.store.getProvider(id))!.auth).toMatchObject({ state: 'needs_connect', reason: ADDRESS_CHANGED, account: 'owner@example.com' });
  });

  it('drops a stored password when the form switches to the browser sign-in', async () => {
    const panel = sub2apiPanel();
    const env = live(panel);
    const id = await added(env);
    await env.service.edit(id, current => { current.auth = { method: 'password', login: 'saved@example.com' }; current.credentialsRejected = true; },
      () => env.credentials.seal({ providerId: id, origin: PANEL, auth: { method: 'password', login: 'saved@example.com', password: 'secret-password' } }));
    const view = await env.service.update(id, sub2apiInput());
    expect(view.auth).toEqual({ method: 'browser_session', account: 'saved@example.com', connectedAt: null, state: 'needs_connect', reason: NOT_CONNECTED });
    expect(await env.store.readCredentials(id)).toBeUndefined();
    expect((await env.store.getProvider(id))!.credentialsRejected).toBe(false);
    expect(panel.calls).toEqual([]);
  });
});
