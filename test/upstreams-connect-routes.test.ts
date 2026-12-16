import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_CONNECT_EXTENSION_ID, type ConnectTicket } from '@kineticrouter/portal-contract/upstreams';
import { readCapabilities, Sub2ApiClient } from '@kineticrouter/sub2api-client';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { logger } from '../apps/bff/src/logger';
import { createSession } from '../apps/bff/src/session-store';
import { payloadsFor, templateFor } from '../apps/bff/src/upstreams/fixtures/demo';
import type { UpstreamParts } from '../apps/bff/src/upstreams/index';
import { sub2apiSessionClient } from '../apps/bff/src/upstreams/panel-session';
import type { SafeFetch } from '../apps/bff/src/upstreams/safe-fetch';

/**
 * Connect's routes in a whole BFF: the admin routes behind the admin
 * middleware, and the public capture route, where the ticket's secret is the
 * only authority. Live mode on fakes: a fake Sub2API panel answers auth/me
 * and auth/refresh; nothing here reaches a network.
 */

vi.mock('@hono/node-server/conninfo', () => ({ getConnInfo: () => ({ remote: { address: '127.0.0.1' } }) }));

const base = '/portal/v1/admin/upstreams';
const PANEL = 'https://captcha-relay.example';
const KEY = 'k'.repeat(24) + '-connect-routes-sealing-key';
const EXTENSION = `chrome-extension://${PROVIDER_CONNECT_EXTENSION_ID}`;
const profile = { id: '42', role: 'admin', status: 'active', username: 'Administrator', email: 'admin@example.test', avatarUrl: null, balance: '0', concurrency: 1 };
const provider = {
  name: 'Captcha Relay', platform: 'sub2api', baseUrl: PANEL, auth: { method: 'browser_session' },
  funding: { unit: 'USD', purchases: [{ paid: { amount: 5, currency: 'USD' }, received: 5 }] },
};
const hex = (value: number) => value.toString(16).padStart(64, '0');
const jwt = (label: string) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(label).toString('base64url')}.c2lnbmF0dXJl`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const instances: Array<ReturnType<typeof createApp>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const instance of instances.splice(0)) {
    await Promise.all([instance.store.close(), instance.analytics.close(), instance.websiteSettings.close(), instance.playgroundSettings.close(), instance.conversations.close(), instance.authFlows.close(), instance.upstreams.close()]);
  }
});

const errorOf = async (response: Response) => ((await response.json()) as { error: { code: string; message: string } }).error;
const dataOf = async <T = any>(response: Response) => ((await response.json()) as { data: T }).data; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A fake Sub2API panel for the session calls: the browser's pair, then the server's after each refresh. */
function panel() {
  const calls: Array<{ method: string; path: string }> = [];
  const access = new Set([jwt('browser')]);
  const refresh = new Set([`rt_${hex(1)}`]);
  let issued = 0;
  const fetch: SafeFetch = async (url, init = {}) => {
    const parsed = new URL(url);
    expect(parsed.origin).toBe(PANEL);
    const path = parsed.pathname.replace('/api/v1/', '');
    calls.push({ method: (init.method ?? 'GET').toUpperCase(), path });
    if (path === 'auth/refresh') {
      const token = JSON.parse(String(init.body)).refresh_token;
      if (!refresh.delete(token)) return json({ code: 401, message: 'invalid refresh token', reason: 'REFRESH_TOKEN_INVALID' }, 401);
      issued++;
      access.add(jwt(`server-${issued}`));
      refresh.add(`rt_${hex(0xa000 + issued)}`);
      return json({ code: 0, data: { access_token: jwt(`server-${issued}`), refresh_token: `rt_${hex(0xa000 + issued)}`, expires_in: 86_400, token_type: 'Bearer' } });
    }
    const token = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
    if (!access.has(token)) return json({ code: 'INVALID_TOKEN', message: 'Invalid token' }, 401);
    if (path === 'auth/me') return json({ code: 0, data: { id: 7, email: 'owner@example.com' } });
    return json({ code: 404, message: 'not found' }, 404);
  };
  return { fetch, calls, browser: { access: jwt('browser'), refresh: `rt_${hex(1)}` } };
}

async function server(options: { mode?: 'live' | 'demo'; enabled?: boolean } = {}) {
  const fake = panel();
  const reads: string[] = [];
  const client = new Sub2ApiClient('https://account.test/api/v1', async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/api/v1/', '');
    // Each administrator's session reads their own profile.
    const id = new Headers(init?.headers).get('authorization') === 'Bearer admin-two' ? '43' : '42';
    if (path === 'user/profile') return json({ code: 0, data: { ...profile, id } });
    throw new Error(`Unexpected request to Sub2API: ${path}`);
  });
  const parts: Partial<UpstreamParts> = {
    transport: { async readAll({ record }, _adapter, now) { reads.push(record.id); return payloadsFor(templateFor(record.platform, record.id), now); } },
    icons: { async get(url) { return { status: 404, contentType: 'text/plain', body: new Uint8Array(), url }; } },
    prober: { async ping() { return { ok: true, ms: 40 }; } },
    gateway: () => ({ async read() { throw new Error('Your Sub2API is not read in these tests.'); } }),
    sessions: sub2apiSessionClient(fake.fetch),
  };
  const mode = options.mode ?? 'live';
  const instance = createApp(undefined, {
    client, analyticsEnabled: false,
    upstreams: mode === 'live' ? { enabled: options.enabled ?? true, mode, writes: false, encryptionKey: KEY, parts } : { enabled: options.enabled ?? true, mode, writes: false, instant: true },
  });
  instances.push(instance);
  const sessions = new Map<string, Record<string, string>>();
  for (const [name, id] of [['admin-one', '42'], ['admin-two', '43']] as const) {
    const session = createSession({
      user: { ...profile, id },
      tokens: { accessToken: name, refreshToken: `${name}-refresh`, expiresAt: Date.now() + 3_600_000 },
      capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
    });
    await instance.store.set(session);
    sessions.set(name, { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' });
  }
  const request = (path: string, init: RequestInit & { as?: string } = {}) => instance.app.request(`${base}${path}`, { ...init, headers: { ...sessions.get(init.as ?? 'admin-one'), ...init.headers as Record<string, string> } });
  /** The extension's post: no cookie, no CSRF token. */
  const capture = (ticketId: string, body: unknown, headers: Record<string, string> = {}) => instance.app.request(`/portal/v1/upstreams-connect/${ticketId}`, {
    method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', origin: EXTENSION, ...headers },
  });
  return { ...instance, request, capture, sessions, fake, reads };
}

async function connectable() {
  const f = await server();
  const created = await f.request('', { method: 'POST', body: JSON.stringify(provider) });
  expect(created.status).toBe(201);
  const { id, auth } = await dataOf<{ id: string; auth: unknown }>(created);
  expect(auth).toEqual({ method: 'browser_session', account: null, connectedAt: null, state: 'needs_connect', reason: expect.stringContaining('Press Connect') });
  const minted = await f.request(`/${id}/connect`, { method: 'POST' });
  expect(minted.status).toBe(201);
  return { ...f, id, ticket: await dataOf<ConnectTicket>(minted) };
}

const captureBody = (ticket: ConnectTicket, session: { access: string; refresh: string }) => ({
  secret: ticket.secret, panelOrigin: ticket.panelOrigin, session: { accessToken: session.access, refreshToken: session.refresh, expiresAt: Date.now() + 3_600_000 },
});

describe('Connect routes', () => {
  it('answers 409 CONNECT_LIVE_ONLY in demo mode', async () => {
    const f = await server({ mode: 'demo' });
    const minted = await f.request('/lumen-api/connect', { method: 'POST' });
    expect(minted.status).toBe(409);
    expect(await errorOf(minted)).toMatchObject({ code: 'CONNECT_LIVE_ONLY' });
  });

  it('mints, shows the status only to its administrator, takes the sign-in over once, and never echoes a token', async () => {
    const logged: unknown[] = [];
    for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const) {
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => { logged.push(args); }) as never);
    }
    const f = await connectable();
    const { id, ticket } = f;
    expect(ticket.captureUrl).toBe(`${config.portalOrigin}/portal/v1/upstreams-connect/${ticket.ticketId}`);
    expect(ticket).toMatchObject({ panelOrigin: PANEL, panelLoginUrl: `${PANEL}/login`, providerName: 'Captcha Relay' });
    // A provider waiting for Connect is not synced: the panel is not called.
    const sync = await f.request(`/${id}/sync`, { method: 'POST' });
    expect(sync.status).toBe(409);
    expect(await errorOf(sync)).toMatchObject({ code: 'CONNECT_REQUIRED' });
    expect(f.reads).toEqual([]);

    expect((await f.request(`/${id}/connect/${ticket.ticketId}`, { as: 'admin-two' })).status).toBe(404);
    expect(await dataOf(await f.request(`/${id}/connect/${ticket.ticketId}`))).toEqual({ state: 'waiting', account: null, message: null });

    // An administrator's session cookie is no authority here: only the secret is.
    const withCookie = await f.capture(ticket.ticketId, { ...captureBody(ticket, f.fake.browser), secret: 'A'.repeat(43) }, { ...f.sessions.get('admin-one'), origin: EXTENSION });
    expect(withCookie.status).toBe(403);
    expect(await errorOf(withCookie)).toMatchObject({ code: 'CONNECT_SECRET_INVALID' });
    const noSecret = await f.capture(ticket.ticketId, { panelOrigin: PANEL, session: captureBody(ticket, f.fake.browser).session }, { ...f.sessions.get('admin-one'), origin: EXTENSION });
    expect(noSecret.status).toBe(400);
    expect(f.fake.calls).toEqual([]);

    const captured = await f.capture(ticket.ticketId, captureBody(ticket, f.fake.browser));
    expect(captured.status).toBe(200);
    expect(captured.headers.get('access-control-allow-origin')).toBe(EXTENSION);
    const text = await captured.text();
    expect(JSON.parse(text)).toMatchObject({ ok: true, data: { state: 'connected', account: 'owner@example.com' } });
    expect(f.fake.calls.map(call => `${call.method} ${call.path}`)).toEqual(['GET auth/me', 'POST auth/refresh']);

    const again = await f.capture(ticket.ticketId, captureBody(ticket, f.fake.browser));
    expect(again.status).toBe(409);
    expect(await errorOf(again)).toMatchObject({ code: 'CONNECT_TICKET_USED' });
    expect(await dataOf(await f.request(`/${id}/connect/${ticket.ticketId}`))).toEqual({ state: 'connected', account: 'owner@example.com', message: null });
    const detail = await f.request(`/${id}`);
    const detailText = await detail.text();
    expect(JSON.parse(detailText).data.upstream.auth).toMatchObject({ method: 'browser_session', account: 'owner@example.com', state: 'connected', reason: null });
    // Connect starts a sync, which now reads the panel.
    await vi.waitFor(() => expect(f.reads).toEqual([id]));
    const list = await (await f.request('')).text();
    const shown = [text, detailText, list, JSON.stringify(logged)].join('\n');
    for (const secret of [f.fake.browser.access, f.fake.browser.refresh, jwt('server-1'), `rt_${hex(0xa001)}`, ticket.secret]) expect(shown).not.toContain(secret);
  });

  it('checks the capture body: size, form and shape, and never repeats what was sent', async () => {
    const f = await connectable();
    const { ticket } = f;
    const large = await f.capture(ticket.ticketId, { ...captureBody(ticket, f.fake.browser), padding: 'x'.repeat(17 * 1024) });
    expect(large.status).toBe(413);
    expect(large.headers.get('access-control-allow-origin')).toBe(EXTENSION);
    expect((await f.capture(ticket.ticketId, '{"secret":')).status).toBe(400);
    const badRefresh = 'rt_not-a-refresh-token-value';
    const shaped = await f.capture(ticket.ticketId, { ...captureBody(ticket, f.fake.browser), session: { accessToken: f.fake.browser.access, refreshToken: badRefresh } });
    expect(shaped.status).toBe(400);
    const error = await errorOf(shaped);
    expect(error).toEqual({ code: 'VALIDATION_ERROR', message: 'The refresh token is not in the expected form.' });
    expect(JSON.stringify(error)).not.toContain(badRefresh);
    const badAccess = await f.capture(ticket.ticketId, { ...captureBody(ticket, f.fake.browser), session: { accessToken: 'not a jwt', refreshToken: f.fake.browser.refresh } });
    expect(JSON.stringify(await errorOf(badAccess))).not.toContain('not a jwt');
    const nullExpiry = await f.capture(ticket.ticketId, { ...captureBody(ticket, f.fake.browser), session: { ...captureBody(ticket, f.fake.browser).session, expiresAt: null } });
    expect(nullExpiry.status).toBe(400);
    expect((await f.capture('00000000-0000-4000-8000-000000000000', captureBody(ticket, f.fake.browser))).status).toBe(404);
    // None of these used the ticket up or reached the panel.
    expect(f.fake.calls).toEqual([]);
    expect((await f.capture(ticket.ticketId, captureBody(ticket, f.fake.browser))).status).toBe(200);
  });

  it('answers the extension’s preflight, and no other origin’s', async () => {
    const f = await connectable();
    const preflight = await f.app.request(`/portal/v1/upstreams-connect/${f.ticket.ticketId}`, {
      method: 'OPTIONS', headers: { origin: EXTENSION, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(EXTENSION);
    expect(preflight.headers.get('access-control-allow-methods')).toBe('POST');
    expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();
    const other = await f.app.request(`/portal/v1/upstreams-connect/${f.ticket.ticketId}`, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(other.status).toBe(403);
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
    const fromPage = await f.capture(f.ticket.ticketId, { secret: 'x' }, { origin: 'https://evil.example' });
    expect(fromPage.status).toBe(403);
    expect(fromPage.headers.get('access-control-allow-origin')).toBeNull();
    const body = captureBody(f.ticket, f.fake.browser);
    expect((await f.capture(f.ticket.ticketId, body, { 'content-type': 'text/plain' })).status).toBe(400);
    expect((await f.capture(f.ticket.ticketId, body, { 'content-length': '2' })).status).toBe(400);
    expect(f.fake.calls).toEqual([]);
    expect((await f.capture(f.ticket.ticketId, body, { 'content-type': 'application/json; charset=utf-8' })).status).toBe(200);
  });

  it('limits captures per caller address', async () => {
    const f = await connectable();
    for (let attempt = 0; attempt < 20; attempt++) expect((await f.capture(f.ticket.ticketId, { secret: 'x' })).status).toBe(400);
    const limited = await f.capture(f.ticket.ticketId, captureBody(f.ticket, f.fake.browser));
    expect(limited.status).toBe(429);
    expect(await errorOf(limited)).toMatchObject({ code: 'RATE_LIMITED' });
    expect(f.fake.calls).toEqual([]);
  });

  it('limits how often an administrator mints tickets', async () => {
    const f = await connectable();
    for (let attempt = 1; attempt < 12; attempt++) expect((await f.request(`/${f.id}/connect`, { method: 'POST' })).status).toBe(201);
    const limited = await f.request(`/${f.id}/connect`, { method: 'POST' });
    expect(limited.status).toBe(429);
  });

  it('has no capture route while the dashboard is off', async () => {
    const f = await server({ enabled: false });
    const response = await f.capture('00000000-0000-4000-8000-000000000000', { secret: 'x' });
    expect(response.status).toBe(404);
  });

  it('tests a browser sign-in with auth/me only, and says when there is none yet', async () => {
    const f = await connectable();
    const before = await f.request('/test-connection', { method: 'POST', body: JSON.stringify({ ...provider, id: f.id }) });
    expect(await dataOf(before)).toMatchObject({ ok: false, message: expect.stringContaining('Press Connect') });
    expect((await f.capture(f.ticket.ticketId, captureBody(f.ticket, f.fake.browser))).status).toBe(200);
    f.fake.calls.length = 0;
    const after = await f.request('/test-connection', { method: 'POST', body: JSON.stringify({ ...provider, id: f.id }) });
    expect(await dataOf(after)).toMatchObject({ ok: true, account: 'owner@example.com' });
    expect(f.fake.calls.map(call => call.path)).toEqual(['auth/me']);
  });
});
