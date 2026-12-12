import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCapabilities, Sub2ApiClient } from '@kineticrouter/sub2api-client';
import { newApiAdapter, oneApiAdapter, sub2apiAdapter } from '@kineticrouter/upstream-client';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { createSession } from '../apps/bff/src/session-store';
import { payloadsFor, templateFor } from '../apps/bff/src/upstreams/fixtures/demo';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import { HttpTransport, PAGING, sessionOf, type PanelSession } from '../apps/bff/src/upstreams/http-transport';
import { SafeFetchError, type SafeFetch } from '../apps/bff/src/upstreams/safe-fetch';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type StoredAuth, type UpstreamRecord } from '../apps/bff/src/upstreams/store';
import { TransportError, type TransportTarget } from '../apps/bff/src/upstreams/transport';
import { WireError } from '../apps/bff/src/upstreams/ops';
import { UpstreamsError } from '../apps/bff/src/upstreams/errors';

/**
 * Live reads of provider panels, on fake panels built from the demo's
 * fixture replies: nothing here reaches a network. Each fake panel is a
 * SafeFetch that answers by path and records every request it was sent.
 */

vi.mock('@hono/node-server/conninfo', () => ({ getConnInfo: () => ({ remote: { address: '127.0.0.1' } }) }));

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const BASE = 'https://panel.example.com';
const funding = { unit: 'USD' as const, unitsPerRawUnit: 1, basis: 'average' as const, purchases: [{ paid: { amount: 5, currency: 'USD' as const }, received: 5 }] };

type Call = { method: string; path: string; query: Record<string, string>; authorization: string | null; user: string | null; language: string | null; body: unknown; options: Parameters<SafeFetch>[2] };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function recordOf(platform: UpstreamRecord['platform'], extra: Partial<UpstreamRecord> = {}): UpstreamRecord {
  return {
    id: `p-${platform}`, name: 'Panel', platform, baseUrl: BASE, website: '', icon: null, iconCheckedAt: null, routes: [], routeTests: [], preferredRoute: null,
    errorLogRead: false, auth: platform === 'sub2api' ? { method: 'password', login: 'ops@example.com' } : { method: 'access_token', userId: '7', tokenHint: '…' },
    funding, notes: '', createdAt: new Date(NOW - 30 * DAY).toISOString(), lastSync: { status: 'never', at: null, message: null, dataFrom: null }, credentialsRejected: false, ...extra,
  };
}

/** A fake panel: `route` answers each request; every request is recorded. */
function panel(route: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: SafeFetch = async (url, init = {}, options) => {
    const parsed = new URL(url);
    expect(parsed.origin).toBe(BASE);
    const headers = new Headers(init.headers);
    const call: Call = {
      method: (init.method ?? 'GET').toUpperCase(), path: parsed.pathname, query: Object.fromEntries(parsed.searchParams),
      authorization: headers.get('authorization'), user: headers.get('new-api-user'), language: headers.get('accept-language'), body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined, options,
    };
    calls.push(call);
    return route(call);
  };
  return { fetch, calls };
}

const transport = (fetch: SafeFetch, waits: number[] = []) => new HttpTransport(fetch, { providersAtOnce: 4, wait: async ms => { waits.push(ms); } });
const failureOf = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error as TransportError; }
  throw new Error('Expected the read to fail.');
};

// ---------------------------------------------------------------- New API

/** Consumption rows, newest first, one every `stepMs`, shaped like the fixture's own rows. */
function newApiRows(count: number, stepMs: number, type = 2) {
  const sample = (payloadsFor(templateFor('newapi', 'rows'), NOW).logs as { data: { items: Array<Record<string, unknown>> } }).data.items[0]!;
  return Array.from({ length: count }, (_, index) => ({ ...sample, id: 500_000 - index, request_id: `req-${type}-${index}`, type, created_at: Math.floor((NOW - index * stepMs) / 1000) }));
}

function newApiPanel(options: { logs?: unknown[]; errors?: unknown[] | 'off'; token?: string; route?: (call: Call) => Response | undefined } = {}) {
  const payloads = payloadsFor(templateFor('newapi', 'transport'), NOW);
  const token = options.token ?? 'nap_token_1234567890';
  const logs = options.logs ?? newApiRows(30, 3_600_000);
  return panel(call => {
    const special = options.route?.(call);
    if (special) return special;
    if (call.path === '/api/status') return json(payloads.status);
    if (call.authorization !== `Bearer ${token}` || call.user !== '7') return json({ success: false, message: '无权进行此操作，access token 无效' });
    if (call.path === '/api/user/self') return json(payloads.self);
    if (call.path === '/api/user/self/groups') return json(payloads.groups);
    if (call.path === '/api/pricing') return json(payloads.pricing);
    if (call.path === '/api/log/self') {
      if (call.query.type === '5' && options.errors === 'off') return json({ success: false, message: '错误日志未开启' });
      const rows = call.query.type === '5' ? (options.errors ?? []) : logs;
      const page = Number(call.query.p), size = Number(call.query.page_size);
      return json({ success: true, message: '', data: { page, page_size: size, total: rows.length, items: rows.slice((page - 1) * size, page * size) } });
    }
    return json({ success: false, message: 'not found' }, 404);
  });
}

const tokenTarget = (platform: 'newapi' | 'oneapi', extra: Partial<UpstreamRecord> = {}, token = 'nap_token_1234567890'): TransportTarget => ({
  record: recordOf(platform, extra), auth: { method: 'access_token', ...(platform === 'newapi' ? { userId: '7' } : {}), accessToken: token },
});

describe('New API panels', () => {
  it('reads every endpoint with the token, pages the logs 100 at a time, and stops 8 days back', async () => {
    // 450 rows, one every 40 minutes: 12.5 days, of which the newest 289 are inside 8 days.
    const fake = newApiPanel({ logs: newApiRows(450, 40 * 60_000) });
    const payloads = await transport(fake.fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW);
    expect(Object.keys(payloads).sort()).toEqual(['errors', 'groups', 'logs', 'pricing', 'self', 'status']);
    const logCalls = fake.calls.filter(call => call.path === '/api/log/self' && call.query.type === '2');
    expect(logCalls.map(call => [call.query.p, call.query.page_size])).toEqual([['1', '100'], ['2', '100'], ['3', '100']]);
    const merged = payloads.logs as { success: boolean; data: { items: unknown[]; total: number } };
    expect(merged.success).toBe(true);
    expect(merged.data.items).toHaveLength(289);
    expect(merged.data.total).toBe(289);
    // The status is public: read without the token. Everything else carries it, with the user id.
    expect(fake.calls.find(call => call.path === '/api/status')).toMatchObject({ authorization: null, user: null });
    expect(fake.calls.filter(call => call.path !== '/api/status').every(call => call.authorization === 'Bearer nap_token_1234567890' && call.user === '7')).toBe(true);
    expect(fake.calls.every(call => call.method === 'GET' && call.options?.timeoutMs === 15_000 && !call.options?.allowRedirects)).toBe(true);
    // The adapter reads the merged reply like the fixture's.
    const sync = newApiAdapter.normalize(payloads, 'p-newapi');
    expect(sync.logs).toHaveLength(289);
    expect(sync.groups.length).toBeGreaterThan(0);
    expect(sync.display?.unit).toBe('USD');
  });

  it('keeps each request once when a panel that numbers rows by position gets a new one between two pages', async () => {
    // As a6api: a row's id is its position in the reply, 1 = newest. A request arrives after page 1 is read, so page 2 starts with page 1's last row.
    let rows = newApiRows(150, 60_000);
    const positional = () => rows.map((row, index) => ({ ...row, id: index + 1 }));
    const fake = newApiPanel({
      route: call => {
        if (call.path !== '/api/log/self' || call.query.type !== '2') return undefined;
        const page = Number(call.query.p), size = Number(call.query.page_size);
        const items = positional().slice((page - 1) * size, page * size);
        const total = rows.length;
        if (page === 1) rows = [{ ...rows[0]!, request_id: 'req-arrived', created_at: Math.floor(NOW / 1000) + 1 }, ...rows];
        return json({ success: true, message: '', data: { page, page_size: size, total, items } });
      },
    });
    const payloads = await transport(fake.fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW + 1_000);
    const items = (payloads.logs as { data: { items: Array<Record<string, unknown>> } }).data.items;
    expect(items).toHaveLength(150);
    expect(new Set(items.map(item => item.request_id)).size).toBe(150);
    expect(new Set(newApiAdapter.normalize(payloads, 'p-newapi').logs.map(log => log.id)).size).toBe(150);
  });

  it('keeps each failed attempt of a request, which all carry its request_id, once, when rows shift between two pages', async () => {
    // New API writes an error row for each channel it tried; here two attempts per request, in the same second, on channels 10 and 11.
    let errors = newApiRows(150, 60_000, 5).map((row, index) => ({ ...row, request_id: `req-5-${Math.floor(index / 2)}`, channel: 10 + (index % 2), created_at: Math.floor((NOW - Math.floor(index / 2) * 60_000) / 1000) }));
    const fake = newApiPanel({
      route: call => {
        if (call.path !== '/api/log/self' || call.query.type !== '5') return undefined;
        const page = Number(call.query.p), size = Number(call.query.page_size);
        const items = errors.map((row, index) => ({ ...row, id: index + 1 })).slice((page - 1) * size, page * size);
        const total = errors.length;
        if (page === 1) errors = [{ ...errors[0]!, request_id: 'req-arrived', created_at: Math.floor(NOW / 1000) + 1 }, ...errors];
        return json({ success: true, message: '', data: { page, page_size: size, total, items } });
      },
    });
    const payloads = await transport(fake.fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW + 1_000);
    const items = (payloads.errors as { data: { items: Array<Record<string, unknown>> } }).data.items;
    expect(items).toHaveLength(150);
    expect(new Set(items.map(item => item.request_id)).size).toBe(75);
    const kept = newApiAdapter.normalize(payloads, 'p-newapi').errors!;
    expect(new Set(kept.map(log => log.id)).size).toBe(150);
    expect(kept.filter(log => log.id.startsWith('p-newapi:err:r:req-5-0:')).map(log => log.channel?.id).sort()).toEqual(['10', '11']);
  });

  it('stops at the page cap', async () => {
    const fake = newApiPanel({ logs: newApiRows(6_000, 60_000) });
    const payloads = await transport(fake.fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW);
    expect(fake.calls.filter(call => call.path === '/api/log/self' && call.query.type === '2')).toHaveLength(PAGING.newapi.logs.pages);
    expect((payloads.logs as { data: { items: unknown[] } }).data.items).toHaveLength(PAGING.newapi.logs.pages * 100);
  });

  it('reads the error log only as far back as what is stored', async () => {
    // 250 errors, one every 10 minutes; the newest stored one is row 120.
    const errors = newApiRows(250, 10 * 60_000, 5);
    const fake = newApiPanel({ errors });
    const since = new Date(NOW - 120 * 10 * 60_000).toISOString();
    const payloads = await transport(fake.fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW, { since: { errors: since } });
    expect(fake.calls.filter(call => call.path === '/api/log/self' && call.query.type === '5').map(call => call.query.p)).toEqual(['1', '2']);
    // Rows at the same time as the newest stored one are read again: they merge by id.
    expect((payloads.errors as { data: { items: unknown[] } }).data.items).toHaveLength(121);
  });

  it('leaves out an error log the panel keeps off', async () => {
    const payloads = await transport(newApiPanel({ errors: 'off' }).fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW);
    expect(payloads.errors).toBeUndefined();
    expect(newApiAdapter.normalize(payloads, 'p').errors).toBeUndefined();
  });

  it('turns a refused token into AUTH_REJECTED, whether the panel says it with a status or in the reply', async () => {
    const refusedInReply = await failureOf(transport(newApiPanel({ token: 'another-token-0000' }).fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW));
    expect(refusedInReply).toBeInstanceOf(TransportError);
    expect(refusedInReply).toMatchObject({ code: 'AUTH_REJECTED', message: 'Access token rejected: it may have expired or lack the needed scopes.' });
    const fake = newApiPanel({ route: call => call.path === '/api/user/self' ? json({ success: false, message: 'Unauthorized' }, 401) : undefined });
    expect(await failureOf(transport(fake.fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW))).toMatchObject({ code: 'AUTH_REJECTED' });
  });

  it('says plainly when the reply is not New API data', async () => {
    const wrongEnvelope = newApiPanel({ route: call => call.path === '/api/user/self' ? json({ code: 0, data: { quota: 1 } }) : undefined });
    expect(await failureOf(transport(wrongEnvelope.fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW))).toMatchObject({
      code: 'UNEXPECTED_REPLY', message: 'The panel’s reply to /api/user/self is not in the New API format. Check the platform chosen for this provider.',
    });
    const page = newApiPanel({ route: call => call.path === '/api/pricing' ? new Response('<!doctype html><title>Panel</title>', { headers: { 'content-type': 'text/html' } }) : undefined });
    expect(await failureOf(transport(page.fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW))).toMatchObject({ code: 'UNEXPECTED_REPLY', message: 'The panel answered with a web page instead of data. Check the address and the platform.' });
    const refused = newApiPanel({ route: call => call.path === '/api/pricing' ? json({ success: false, message: '模型广场已关闭\n' }) : undefined });
    expect((await failureOf(transport(refused.fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW))).message).toBe('The panel refused /api/pricing: “模型广场已关闭”');
  });

  it('maps a timeout and a refused address to their own codes', async () => {
    const slow = newApiPanel({ route: call => { if (call.path === '/api/user/self') throw new SafeFetchError('TIMEOUT', 'Timed out after 15 s'); return undefined; } });
    expect(await failureOf(transport(slow.fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW))).toMatchObject({ code: 'TIMEOUT', message: 'The panel took too long to answer (timed out after 15 s).' });
    const refused = newApiPanel({ route: () => { throw new SafeFetchError('ADDRESS_REFUSED', 'panel.example.com points to a private or reserved address, which the dashboard never contacts.'); } });
    expect(await failureOf(transport(refused.fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW))).toMatchObject({ code: 'UNREACHABLE', message: expect.stringContaining('private or reserved') });
  });

  it('waits and tries again after 429, twice at most', async () => {
    let limited = 0;
    const waits: number[] = [];
    const fake = newApiPanel({ route: call => call.path === '/api/user/self' && limited++ < 2 ? json({ success: false, message: 'slow down' }, 429, limited === 1 ? { 'retry-after': '3' } : {}) : undefined });
    await transport(fake.fetch, waits).readAll(tokenTarget('newapi'), newApiAdapter, NOW);
    expect(waits).toEqual([3_000, 6_000]);
    const always = newApiPanel({ route: call => call.path === '/api/user/self' ? json({}, 429) : undefined });
    expect(await failureOf(transport(always.fetch).readAll(tokenTarget('newapi'), newApiAdapter, NOW))).toMatchObject({ code: 'UNEXPECTED_REPLY', message: 'The panel is limiting requests. The next sync tries again.' });
  });

  it('does not sign in with a password yet, and sends nothing', async () => {
    const fake = newApiPanel();
    await expect(transport(fake.fetch).readAll({ record: recordOf('newapi'), auth: { method: 'password', login: 'ops', password: 'p' } }, newApiAdapter, NOW)).rejects.toMatchObject({ code: 'AUTH_METHOD_UNSUPPORTED' });
    expect(fake.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------- One API

describe('One API panels', () => {
  it('sends the token as it is, and pages 10 at a time from page 0 until a short page', async () => {
    const payloads = payloadsFor(templateFor('oneapi', 'transport'), NOW);
    const rows = (payloads.logs as { data: Array<Record<string, unknown>> }).data;
    const recent = Array.from({ length: 35 }, (_, index) => ({ ...rows[0], id: 9_000 - index, created_at: Math.floor((NOW - index * 3_600_000) / 1000) }));
    const fake = panel(call => {
      if (call.authorization !== 'one-api-token-123') return json({ success: false, message: '无权进行此操作，未登录且未提供 access token' }, 401);
      if (call.path === '/api/user/self') return json(payloads.self);
      if (call.path === '/api/user/available_models') return json(payloads.models);
      const page = Number(call.query.p);
      return json({ success: true, message: '', data: recent.slice(page * 10, page * 10 + 10) });
    });
    const read = await transport(fake.fetch).readAll(tokenTarget('oneapi', {}, 'one-api-token-123'), oneApiAdapter, NOW);
    expect(fake.calls.filter(call => call.path === '/api/log/self').map(call => call.query.p)).toEqual(['0', '1', '2', '3']);
    expect((read.logs as { success: boolean; data: unknown[] }).data).toHaveLength(35);
    expect(oneApiAdapter.normalize(read, 'p').logs).toHaveLength(35);
  });
});

// ---------------------------------------------------------------- Sub2API

type Sub2ApiOptions = {
  password?: string; settings?: Record<string, unknown>; twoStep?: boolean; refresh?: 'ok' | 'refused';
  usage?: unknown[]; errors?: 'forbidden' | unknown[]; plaza?: 'off'; expiresIn?: number; reject?: (call: Call) => boolean;
};

function sub2apiPanel(options: Sub2ApiOptions = {}) {
  const payloads = payloadsFor(templateFor('sub2api', 'transport'), NOW);
  const state = { issued: 0, password: options.password ?? 'right-password' };
  const sample = (payloads.usage as { data: { items: Array<Record<string, unknown>> } }).data.items[0]!;
  const usage = options.usage ?? Array.from({ length: 40 }, (_, index) => ({ ...sample, id: 70_000 - index, created_at: new Date(NOW - index * 3_600_000).toISOString() }));
  const valid = new Set<string>();
  const issue = () => {
    state.issued++;
    const tokens = { access_token: `access-${state.issued}`, refresh_token: `refresh-${state.issued}`, expires_in: options.expiresIn ?? 3_600, token_type: 'Bearer' };
    valid.add(tokens.access_token);
    return tokens;
  };
  const ok = (data: unknown) => json({ code: 0, message: 'success', data });
  const fake = panel(call => {
    const path = call.path.replace('/api/v1/', '');
    if (path === 'settings/public') return ok(options.settings ?? { turnstile_enabled: false, totp_enabled: true });
    if (path === 'auth/login') {
      const body = call.body as { email: string; password: string };
      if (body.password !== state.password) return json({ code: 'INVALID_CREDENTIALS', message: 'invalid email or password' }, 401);
      if (options.twoStep) return ok({ requires_2fa: true, temp_token: 'temp-1234', user_email_masked: 'o***@example.com' });
      return ok({ ...issue(), user: { id: 311, email: body.email, status: 'active', role: 'user', username: 'ops' } });
    }
    if (path === 'auth/refresh') return options.refresh === 'refused' ? json({ code: 'INVALID_REFRESH_TOKEN', message: 'invalid' }, 401) : ok(issue());
    if (path === 'auth/logout') return ok({});
    if (!call.authorization || !valid.has(call.authorization.replace('Bearer ', '')) || options.reject?.(call)) return json({ code: 'UNAUTHORIZED', message: 'token expired' }, 401);
    if (path === 'user/profile') return ok((payloads.profile as { data: unknown }).data);
    if (path === 'groups/available') return ok((payloads.groups as { data: unknown }).data);
    if (path === 'groups/rates') return ok((payloads.rates as { data: unknown }).data);
    if (path === 'model-plaza') return options.plaza === 'off' ? json({ code: 404, message: 'model plaza is disabled' }, 404) : ok((payloads.plaza as { data: unknown }).data);
    if (path === 'usage' || path === 'usage/errors') {
      if (path === 'usage/errors' && options.errors === 'forbidden') return json({ code: 'FORBIDDEN', message: 'not allowed' }, 403);
      const rows = path === 'usage' ? usage : Array.isArray(options.errors) ? options.errors : [];
      const page = Number(call.query.page), size = Number(call.query.page_size);
      return ok({ items: rows.slice((page - 1) * size, page * size), total: rows.length, page, page_size: size, pages: Math.max(1, Math.ceil(rows.length / size)) });
    }
    return json({ code: 404, message: 'not found' }, 404);
  });
  return { ...fake, state, valid };
}

const passwordAuth = (password = 'right-password', session?: PanelSession): StoredAuth => ({ method: 'password', login: 'ops@example.com', password, ...(session ? { session } : {}) } as StoredAuth);

describe('Sub2API panels', () => {
  it('signs in, keeps the session sealed, pages usage 500 at a time, and reads a plaza that is off as none', async () => {
    const sample = (payloadsFor(templateFor('sub2api', 'x'), NOW).usage as { data: { items: Array<Record<string, unknown>> } }).data.items[0]!;
    const usage = Array.from({ length: 1_200 }, (_, index) => ({ ...sample, id: 80_000 - index, created_at: new Date(NOW - index * 3 * 60_000).toISOString() }));
    const fake = sub2apiPanel({ usage, errors: 'forbidden', plaza: 'off' });
    const saved: StoredAuth[] = [];
    const payloads = await transport(fake.fetch).readAll({ record: recordOf('sub2api'), auth: passwordAuth(), saveAuth: async auth => { saved.push(auth); } }, sub2apiAdapter, NOW);
    expect(fake.calls.map(call => call.path.replace('/api/v1/', ''))).toEqual([
      'settings/public', 'auth/login', 'user/profile', 'groups/available', 'groups/available', 'groups/rates', 'model-plaza', 'channels/available', 'usage', 'usage', 'usage', 'usage/errors',
    ]);
    // Groups in English, as every read, then again untranslated: Sub2API's group check of a key answers with a group's own name.
    expect(fake.calls.filter(call => call.path === '/api/v1/groups/available').map(call => call.language)).toEqual(['en', '']);
    expect(Object.keys(payloads)).toContain('groupNames');
    expect(fake.calls.filter(call => call.path === '/api/v1/usage').map(call => [call.query.page, call.query.page_size])).toEqual([['1', '500'], ['2', '500'], ['3', '500']]);
    expect(fake.calls.filter(call => call.method === 'GET').every(call => call.query.timezone === 'UTC')).toBe(true);
    expect(fake.calls.slice(2).every(call => call.authorization === 'Bearer access-1')).toBe(true);
    expect(payloads.plaza).toEqual({ code: 404, message: 'Not available on this panel.' });
    // The channel list is read too (9 Dec 2026); a panel without it gives nothing and the sync goes on.
    expect(sub2apiAdapter.normalize(payloads, 'x').unpricedModels.every(item => typeof item.model === 'string')).toBe(true);
    expect(payloads.errors).toBeUndefined();
    expect((payloads.usage as { data: { items: unknown[]; pages: number } }).data).toMatchObject({ pages: 1 });
    expect((payloads.usage as { data: { items: unknown[] } }).data.items).toHaveLength(1_200);
    // The new session is kept with the password; no sign-out, since it may be kept.
    expect(saved).toHaveLength(1);
    expect(sessionOf(saved[0]!)).toMatchObject({ accessToken: 'access-1', refreshToken: 'refresh-1' });
    expect(fake.calls.some(call => call.path.endsWith('auth/logout'))).toBe(false);
    const sync = sub2apiAdapter.normalize(payloads, 'p');
    expect(sync.logs).toHaveLength(1_200);
    expect(sync.listed).toEqual([]);
    expect(sync.balanceRaw).toBe(120);
  });

  it('reuses a stored session, renews it with the refresh token, and uses the password only when renewing is refused', async () => {
    // Still valid: no sign-in at all.
    const live = sub2apiPanel();
    live.valid.add('kept-access');
    const kept: PanelSession = { accessToken: 'kept-access', refreshToken: 'kept-refresh', expiresAt: Date.now() + 3_600_000 };
    await transport(live.fetch).readAll({ record: recordOf('sub2api'), auth: passwordAuth('right-password', kept), saveAuth: async () => {} }, sub2apiAdapter, NOW);
    expect(live.calls.some(call => call.path.includes('/auth/'))).toBe(false);

    // Expired: refreshed, and the renewed session kept.
    const expiring = sub2apiPanel();
    const saved: StoredAuth[] = [];
    await transport(expiring.fetch).readAll({ record: recordOf('sub2api'), auth: passwordAuth('right-password', { ...kept, expiresAt: Date.now() - 1 }), saveAuth: async auth => { saved.push(auth); } }, sub2apiAdapter, NOW);
    expect(expiring.calls.filter(call => call.path.includes('/auth/')).map(call => call.path)).toEqual(['/api/v1/auth/refresh']);
    expect(expiring.calls.find(call => call.path.endsWith('auth/refresh'))!.body).toEqual({ refresh_token: 'kept-refresh' });
    expect(sessionOf(saved[0]!)?.accessToken).toBe('access-1');

    // Refused by the panel mid-read (401): renewed once, and the read goes on.
    const revoked = sub2apiPanel();
    await transport(revoked.fetch).readAll({ record: recordOf('sub2api'), auth: passwordAuth('right-password', { ...kept, accessToken: 'revoked-access' }), saveAuth: async () => {} }, sub2apiAdapter, NOW);
    expect(revoked.calls.slice(0, 3).map(call => call.path)).toEqual(['/api/v1/user/profile', '/api/v1/auth/refresh', '/api/v1/user/profile']);

    // The refresh token refused too: then, and only then, the password.
    const refused = sub2apiPanel({ refresh: 'refused' });
    await transport(refused.fetch).readAll({ record: recordOf('sub2api'), auth: passwordAuth('right-password', { ...kept, expiresAt: 0 }), saveAuth: async () => {} }, sub2apiAdapter, NOW);
    expect(refused.calls.filter(call => call.path.includes('/auth/') || call.path.includes('/settings/')).map(call => call.path)).toEqual(['/api/v1/auth/refresh', '/api/v1/settings/public', '/api/v1/auth/login']);
  });

  it('says plainly when a captcha or a two-step code stands in the way, without trying to sign in past it', async () => {
    const captcha = sub2apiPanel({ settings: { turnstile_enabled: true, turnstile_site_key: 'k' } });
    expect(await failureOf(transport(captcha.fetch).readAll({ record: recordOf('sub2api'), auth: passwordAuth() }, sub2apiAdapter, NOW))).toMatchObject({
      code: 'UNEXPECTED_REPLY', message: 'This panel asks for a captcha (Turnstile) at sign-in, so the dashboard cannot sign in to it by itself. Choose Sign in through your browser for this provider (Edit → Sign-in), then press Connect.',
    });
    expect(captcha.calls.map(call => call.path)).toEqual(['/api/v1/settings/public']);
    const tencent = sub2apiPanel({ settings: { tencent_captcha_enabled: true } });
    expect((await failureOf(transport(tencent.fetch).readAll({ record: recordOf('sub2api'), auth: passwordAuth() }, sub2apiAdapter, NOW))).message).toContain('(Tencent)');
    const twoStep = sub2apiPanel({ twoStep: true });
    const refusal = await failureOf(transport(twoStep.fetch).readAll({ record: recordOf('sub2api'), auth: passwordAuth() }, sub2apiAdapter, NOW));
    expect(refusal).toMatchObject({ code: 'AUTH_REJECTED', message: expect.stringContaining('two-step code') });
    // Connect is the way past it; turning two-step sign-in off is never suggested.
    expect(refusal.message).toContain('Choose Sign in through your browser for this provider (Edit → Sign-in), then press Connect.');
    expect(refusal.message).not.toMatch(/turn two-step sign-in off/i);
  });

  it('turns a refused password into AUTH_REJECTED, never a Sub2ApiError', async () => {
    const fake = sub2apiPanel({ password: 'changed' });
    const error = await failureOf(transport(fake.fetch).readAll({ record: recordOf('sub2api'), auth: passwordAuth() }, sub2apiAdapter, NOW));
    expect(error).toBeInstanceOf(TransportError);
    expect(error).toMatchObject({ code: 'AUTH_REJECTED', message: 'Sign-in rejected: check the sign-in name and password.' });
    expect(error.constructor.name).not.toBe('Sub2ApiError');
  });

  it('maps a timeout through Sub2ApiClient to TIMEOUT', async () => {
    const fake = sub2apiPanel();
    const slow: SafeFetch = async (url, init, options) => {
      if (url.includes('/auth/login')) throw new SafeFetchError('TIMEOUT', 'Timed out after 15 s');
      return fake.fetch(url, init, options);
    };
    expect(await failureOf(transport(slow).readAll({ record: recordOf('sub2api'), auth: passwordAuth() }, sub2apiAdapter, NOW))).toMatchObject({ code: 'TIMEOUT' });
  });

  it('signs out a session nothing may keep (Test connection)', async () => {
    const fake = sub2apiPanel();
    await transport(fake.fetch).readAll({ record: recordOf('sub2api'), auth: passwordAuth() }, sub2apiAdapter, NOW);
    const logout = fake.calls.at(-1)!;
    expect(logout).toMatchObject({ method: 'POST', path: '/api/v1/auth/logout', body: { refresh_token: 'refresh-1' } });
    // Even when the read fails after signing in.
    const failing = sub2apiPanel({ reject: call => call.path.endsWith('/groups/available') });
    await failureOf(transport(failing.fetch).readAll({ record: recordOf('sub2api'), auth: passwordAuth() }, sub2apiAdapter, NOW));
    expect(failing.calls.at(-1)!.path).toBe('/api/v1/auth/logout');
  });
});

// ---------------------------------------------------------------- Limits

describe('how many requests at once', () => {
  it('reads one provider one request at a time, and at most 4 providers at once', async () => {
    const payloads = payloadsFor(templateFor('newapi', 'busy'), NOW);
    let inFlight = 0, most = 0;
    const perHost = new Map<string, number>();
    let mostPerHost = 0;
    const fetch: SafeFetch = async url => {
      const { host, pathname, searchParams } = new URL(url);
      inFlight++; most = Math.max(most, inFlight);
      perHost.set(host, (perHost.get(host) ?? 0) + 1); mostPerHost = Math.max(mostPerHost, perHost.get(host)!);
      await new Promise(resolve => setTimeout(resolve, 2));
      inFlight--; perHost.set(host, perHost.get(host)! - 1);
      const key = pathname === '/api/status' ? 'status' : pathname === '/api/user/self' ? 'self' : pathname === '/api/user/self/groups' ? 'groups' : pathname === '/api/pricing' ? 'pricing' : searchParams.get('type') === '5' ? 'errors' : 'logs';
      return json(payloads[key]);
    };
    const shared = new HttpTransport(fetch);
    const targets = Array.from({ length: 6 }, (_, index) => tokenTarget('newapi', { id: `p${index}`, baseUrl: `https://panel${index}.example.com` }));
    await Promise.all([...targets, targets[0]!].map(target => shared.readAll(target, newApiAdapter, NOW)));
    expect(mostPerHost).toBe(1);
    expect(most).toBe(4);
  });
});

// ---------------------------------------------------------------- Through the service

const icons = new FixtureIconFetcher(() => 0);
const prober = new FixtureRouteProber(0);
const sub2apiInput = (extra: Record<string, unknown> = {}) => ({
  name: 'Live Panel', platform: 'sub2api' as const, baseUrl: BASE, website: '', routes: [], preferredRoute: null,
  auth: { method: 'password' as const, login: 'ops@example.com', password: 'right-password' }, funding, notes: '', ...extra,
});

async function liveService(fake: { fetch: SafeFetch }) {
  const service = new UpstreamService(new MemoryUpstreamStore(), transport(fake.fetch), icons, prober);
  return service;
}

const settled = async (service: UpstreamService, id: string) => {
  await vi.waitFor(async () => expect((await service.detail(id)).upstream.syncing).toBe(false));
  await vi.waitFor(async () => expect((await service.detail(id)).upstream.lastSync.status).not.toBe('never'));
  return service.detail(id);
};

describe('live sign-ins through the service', () => {
  it('stops signing in after a refusal, until Test connection tries again', async () => {
    const fake = sub2apiPanel({ password: 'not-yet' });
    const service = await liveService(fake);
    const { id } = await service.create(sub2apiInput());
    const first = await settled(service, id);
    expect(first.upstream.lastSync).toMatchObject({ status: 'error', message: 'Sign-in rejected: check the sign-in name and password.' });
    expect((await service.store.getProvider(id))!.credentialsRejected).toBe(true);
    expect(fake.calls.filter(call => call.path.endsWith('/auth/login'))).toHaveLength(1);

    // Syncing again sends nothing at all.
    const before = fake.calls.length;
    await service.sync(id);
    expect(fake.calls.length).toBe(before);
    expect((await service.detail(id)).upstream.lastSync.message).toBe('The panel refused this sign-in before, so the dashboard does not sign in again by itself. Enter the password again, or press Test connection.');

    // Test connection always signs in. Refused again: still stopped.
    const stored = { ...sub2apiInput(), auth: { method: 'password' as const, login: 'ops@example.com' } };
    expect(await service.testConnection(stored, id)).toEqual({ ok: false, message: 'Sign-in rejected: check the sign-in name and password.' });
    expect(fake.calls.filter(call => call.path.endsWith('/auth/login'))).toHaveLength(2);
    expect((await service.store.getProvider(id))!.credentialsRejected).toBe(true);

    // The panel takes the stored password again (the owner fixed it there): Test connection succeeds, signs out, and syncs sign in by themselves again.
    fake.state.password = 'right-password';
    expect(await service.testConnection(stored, id)).toMatchObject({ ok: true, account: 'ops@example.com', groupsVisible: 2, balanceRaw: 120 });
    expect(fake.calls.at(-1)!.path).toBe('/api/v1/auth/logout');
    expect((await service.store.getProvider(id))!.credentialsRejected).toBe(false);
    await service.sync(id);
    expect((await service.detail(id)).upstream.lastSync).toMatchObject({ status: 'ok' });
  });

  it('a new secret saved clears the stop, and the next sync keeps its session', async () => {
    const fake = sub2apiPanel({ password: 'new-password' });
    const service = await liveService(fake);
    const { id } = await service.create(sub2apiInput());
    await settled(service, id);
    expect((await service.store.getProvider(id))!.credentialsRejected).toBe(true);
    await service.update(id, sub2apiInput({ auth: { method: 'password', login: 'ops@example.com', password: 'new-password' } }));
    expect((await service.store.getProvider(id))!.credentialsRejected).toBe(false);
    await service.sync(id);
    await service.sync(id);
    // One sign-in for both syncs: the second reused the session kept, sealed, with the password.
    expect(fake.calls.filter(call => call.path.endsWith('/auth/login') && (call.body as { password: string }).password === 'new-password')).toHaveLength(1);
    // Editing something else keeps that session too.
    await service.update(id, sub2apiInput({ notes: 'cheap', auth: { method: 'password', login: 'ops@example.com' } }));
    await service.sync(id);
    expect(fake.calls.filter(call => call.path.endsWith('/auth/login'))).toHaveLength(2);
  });

  it('never sends a stored secret to a new address, and refuses private addresses, before any request', async () => {
    const fake = sub2apiPanel();
    const service = await liveService(fake);
    const { id } = await service.create(sub2apiInput());
    await settled(service, id);
    const before = fake.calls.length;
    const moved = { ...sub2apiInput({ baseUrl: 'https://elsewhere.example.net' }), auth: { method: 'password' as const, login: 'ops@example.com' } };
    await expect(service.testConnection(moved, id)).rejects.toMatchObject({ status: 400, code: 'SECRET_REQUIRED' });
    await expect(service.update(id, moved)).rejects.toMatchObject({ status: 400, code: 'SECRET_REQUIRED' });
    await expect(service.testConnection({ ...moved, baseUrl: 'https://panel.example.com:8443' }, id)).rejects.toMatchObject({ code: 'SECRET_REQUIRED' });
    expect((await service.store.getProvider(id))!.baseUrl).toBe(BASE);
    for (const baseUrl of ['https://10.0.0.5', 'https://portal-redis', 'https://[::1]', 'http://panel.example.com', 'https://169.254.169.254']) {
      await expect(service.create(sub2apiInput({ baseUrl })), baseUrl).rejects.toMatchObject({ status: 400, code: 'ADDRESS_NOT_PUBLIC' });
      await expect(service.testConnection(sub2apiInput({ baseUrl })), baseUrl).rejects.toMatchObject({ status: 400, code: 'ADDRESS_NOT_PUBLIC' });
    }
    await expect(service.update(id, { ...sub2apiInput(), routes: [{ url: 'https://analytics-db', label: '' }] })).rejects.toMatchObject({ code: 'ADDRESS_NOT_PUBLIC' });
    expect(fake.calls.length).toBe(before);
    expect((await service.list()).map(item => item.baseUrl)).toEqual([BASE]);
  });
});

// ---------------------------------------------------------------- Through the BFF

describe('Test connection in the BFF', () => {
  const instances: Array<ReturnType<typeof createApp>> = [];
  afterEach(async () => {
    for (const instance of instances.splice(0)) {
      await Promise.all([instance.store.close(), instance.analytics.close(), instance.websiteSettings.close(), instance.playgroundSettings.close(), instance.conversations.close(), instance.authFlows.close(), instance.upstreams.close()]);
    }
  });

  async function bff(fetch: SafeFetch) {
    const profile = { id: '42', role: 'admin', status: 'active', username: 'Administrator', email: 'admin@example.test', avatarUrl: null, balance: '0', concurrency: 1 };
    const client = new Sub2ApiClient('https://account.test/api/v1', async input => {
      const path = new URL(String(input)).pathname.replace('/api/v1/', '');
      if (path !== 'user/profile') throw new Error(`Unexpected request to Sub2API: ${path}`);
      return new Response(JSON.stringify({ code: 0, data: profile }), { headers: { 'content-type': 'application/json' } });
    });
    const instance = createApp(undefined, {
      client, analyticsEnabled: false,
      upstreams: { enabled: true, mode: 'live', encryptionKey: 't'.repeat(24) + '-transport-sealing-key', parts: { transport: transport(fetch), icons, prober } },
    });
    instances.push(instance);
    const session = createSession({
      user: profile, tokens: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000 },
      capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
    });
    await instance.store.set(session);
    const headers = { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' };
    return (path: string, body: unknown) => instance.app.request(`/portal/v1/admin/upstreams${path}`, { method: 'POST', body: JSON.stringify(body), headers });
  }

  it('answers a provider’s 401 as a failed test, never as this request’s own 401', async () => {
    const newApi = newApiPanel({ route: call => call.path === '/api/user/self' ? json({ success: false, message: 'Unauthorized' }, 401) : undefined });
    const post = await bff(newApi.fetch);
    const tested = await post('/test-connection', { name: 'X', platform: 'newapi', baseUrl: BASE, auth: { method: 'access_token', userId: '7', accessToken: 'nap_token_1234567890' }, funding });
    expect(tested.status).toBe(200);
    expect((await tested.json()).data).toEqual({ ok: false, message: 'Access token rejected: it may have expired or lack the needed scopes.' });

    const sub2api = sub2apiPanel({ password: 'other' });
    const postSub2Api = await bff(sub2api.fetch);
    const signIn = await postSub2Api('/test-connection', { name: 'Y', platform: 'sub2api', baseUrl: BASE, auth: { method: 'password', login: 'ops@example.com', password: 'wrong' }, funding });
    expect(signIn.status).toBe(200);
    expect((await signIn.json()).data).toEqual({ ok: false, message: 'Sign-in rejected: check the sign-in name and password.' });
  });

  it('refuses a private panel address in live mode before any request', async () => {
    const fake = newApiPanel();
    const post = await bff(fake.fetch);
    const response = await post('/test-connection', { name: 'X', platform: 'newapi', baseUrl: 'http://10.0.0.8', auth: { method: 'access_token', userId: '7', accessToken: 'nap_token_1234567890' }, funding });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('ADDRESS_NOT_PUBLIC');
    expect(fake.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------- Changes on panels (Stage 3): the live wire and the provider lock

describe('the live panel wire of a change', () => {
  const sub2apiTarget = (saved: StoredAuth[] = []): TransportTarget => ({
    record: recordOf('sub2api'),
    auth: passwordAuth('right-password', { accessToken: 'access-0', refreshToken: 'refresh-0', expiresAt: Date.now() + 3_600_000 }),
    saveAuth: async auth => { saved.push(auth); },
  });

  /** A Sub2API panel with key routes: `refuseNext` makes the next POST /keys meet the sign-in check's 401. */
  function keysPanel() {
    const valid = new Set(['access-0']);
    let issued = 0;
    const state = { refuseNext: false };
    const ok = (data: unknown) => json({ code: 0, message: 'success', data });
    const fake = panel(call => {
      const path = call.path.replace('/api/v1/', '');
      if (path === 'auth/refresh') { issued++; valid.add(`access-${issued}`); return ok({ access_token: `access-${issued}`, refresh_token: `refresh-${issued}`, expires_in: 3_600, token_type: 'Bearer' }); }
      if (!call.authorization || !valid.has(call.authorization.replace('Bearer ', ''))) return json({ code: 'TOKEN_EXPIRED', message: 'token expired' }, 401);
      if (path === 'keys' && call.method === 'POST') {
        if (state.refuseNext) { state.refuseNext = false; valid.clear(); return json({ code: 'TOKEN_EXPIRED', message: 'token expired' }, 401); }
        return ok({ id: 9, key: `sk-${'f'.repeat(64)}`, name: (call.body as { name: string }).name, group_id: (call.body as { group_id: number }).group_id });
      }
      if (path === 'keys' && call.method === 'GET') return json({ code: 'RATE_LIMITED', message: 'too many requests' }, 429, { 'retry-after': '1' });
      if (path === 'keys/9') return json({ code: 404, message: 'API key not found', reason: 'API_KEY_NOT_FOUND' }, 404);
      return json({ code: 404, message: 'not found' }, 404);
    });
    return { ...fake, state };
  }

  it('sends one attempt with the stored session; a refused sign-in is renewed for the next Retry, never sent again, never a 401', async () => {
    const fake = keysPanel();
    const saved: StoredAuth[] = [];
    const wire = transport(fake.fetch).wire({ id: 'p-sub2api', name: 'Panel', platform: 'sub2api' }, async () => sub2apiTarget(saved));
    expect(await wire.request('POST', '/api/v1/keys', { name: 'kr-a', group_id: 2 }, { 'Idempotency-Key': 'kr-abcde12345-s0' })).toMatchObject({ id: 9, name: 'kr-a', group_id: 2 });
    const post = fake.calls.find(call => call.method === 'POST')!;
    expect(post).toMatchObject({ authorization: 'Bearer access-0', body: { name: 'kr-a', group_id: 2 } });
    expect(post.options).toMatchObject({ timeoutMs: 8_000 });
    fake.state.refuseNext = true;
    const refused = await wire.request('POST', '/api/v1/keys', { name: 'kr-b', group_id: 2 }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(UpstreamsError);
    expect(refused).toMatchObject({ status: 502, code: 'PROVIDER_AUTH_REJECTED', message: 'Panel refused the stored sign-in, so nothing was sent. It is being renewed: press Retry.' });
    expect((refused as Error).name).toBe('UpstreamsError');
    // Renewed with the refresh token and kept; the refused write was not sent again.
    expect(fake.calls.filter(call => call.path === '/api/v1/auth/refresh')).toHaveLength(1);
    expect(saved.at(-1)).toMatchObject({ session: { accessToken: 'access-1' } });
    expect(fake.calls.filter(call => call.method === 'POST' && call.path === '/api/v1/keys')).toHaveLength(2);
  });

  it('never waits on or retries a 429, and keeps the panel’s own word on a failure', async () => {
    const fake = keysPanel();
    const waits: number[] = [];
    const wire = transport(fake.fetch, waits).wire({ id: 'p-sub2api', name: 'Panel', platform: 'sub2api' }, async () => sub2apiTarget());
    const limited = await wire.request('GET', '/api/v1/keys?search=kr-a&page=1&page_size=50').catch((error: unknown) => error);
    expect(limited).toBeInstanceOf(WireError);
    expect(limited).toMatchObject({ kind: 'http', status: 429, reason: 'RATE_LIMITED' });
    expect(waits).toEqual([]);
    expect(fake.calls.filter(call => call.path === '/api/v1/keys' && call.method === 'GET')).toHaveLength(1);
    const gone = await wire.request('GET', '/api/v1/keys/9').catch((error: unknown) => error);
    expect(gone).toMatchObject({ kind: 'http', status: 404, reason: 'API_KEY_NOT_FOUND' });
  });

  it('New API: returns success:false as given, and a refused permission names every one a change needs', async () => {
    const fake = newApiPanel({ route: call => call.method === 'POST' && call.path === '/api/token/' ? json({ success: false, message: '令牌名称过长' })
      : call.method === 'DELETE' ? json({ success: false, code: 'ACCESS_TOKEN_SCOPE_DENIED', message: 'scope denied' }, 403) : undefined });
    const wire = transport(fake.fetch).wire({ id: 'p-newapi', name: 'Panel', platform: 'newapi' }, async () => tokenTarget('newapi'));
    expect(await wire.request('POST', '/api/token/', { name: 'kr-a' })).toEqual({ success: false, message: '令牌名称过长' });
    const post = fake.calls.find(call => call.method === 'POST')!;
    expect(post).toMatchObject({ path: '/api/token/', authorization: 'Bearer nap_token_1234567890', user: '7', body: { name: 'kr-a' } });
    const refused = await wire.request('DELETE', '/api/token/5').catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'PROVIDER_AUTH_REJECTED' });
    for (const scope of ['profile:read', 'usage:read', 'api_key:read', 'api_key:write', 'api_key:reveal']) expect((refused as Error).message).toContain(scope);
  });

  it('sends a key only to an origin sealed with it, with the reply’s headers in lower case', async () => {
    const fake = panel(call => call.path === '/v1/messages' ? json({ usage: { input_tokens: 5, output_tokens: 1 } }, 200, { 'X-Client-Request-ID': 'abc-123' }) : json({}, 404));
    const wire = transport(fake.fetch).wire({ id: 'p-sub2api', name: 'Panel', platform: 'sub2api' }, async () => sub2apiTarget());
    const key = `sk-${'e'.repeat(64)}`;
    const reply = await wire.withKey({ url: `${BASE}/v1/messages`, origins: [BASE], key, method: 'POST', body: { model: 'm', max_tokens: 1 } });
    expect(reply).toMatchObject({ status: 200, headers: { 'x-client-request-id': 'abc-123' }, body: { usage: { input_tokens: 5 } } });
    expect(fake.calls[0]).toMatchObject({ method: 'POST', authorization: `Bearer ${key}`, body: { model: 'm', max_tokens: 1 } });
    await expect(wire.withKey({ url: 'https://added-later.example.com/v1/messages', origins: [BASE], key, method: 'POST' })).rejects.toMatchObject({ code: 'KEY_ADDRESS_REFUSED' });
    expect(fake.calls).toHaveLength(1);
  });

  it('a test request with no first byte in time is cut off, and the timeout says how long it waited', async () => {
    const key = `sk-${'e'.repeat(64)}`;
    const signals: AbortSignal[] = [];
    // A panel that never answers: only the request's own signal ends it.
    const silent: SafeFetch = (_url, init) => new Promise((_resolve, reject) => {
      signals.push(init!.signal!);
      init!.signal!.addEventListener('abort', () => reject(new SafeFetchError('UNREACHABLE', 'The request was cancelled.')));
    });
    const wire = transport(silent).wire({ id: 'p-sub2api', name: 'Panel', platform: 'sub2api' }, async () => sub2apiTarget());
    const waited = await wire.withKey({ url: `${BASE}/v1/messages`, origins: [BASE], key, method: 'POST', body: { model: 'm', max_tokens: 1, stream: true }, timeoutMs: 60_000, firstByteTimeoutMs: 30 }).catch((error: unknown) => error);
    expect(waited).toBeInstanceOf(WireError);
    expect(waited).toMatchObject({ kind: 'timeout', message: 'No reply within 1 s.' });
    expect(signals[0]!.aborted).toBe(true);
    // A first byte came, but the stream did not finish within the request's whole time.
    const slow: SafeFetch = async (_url, _init, call) => { call?.onFirstByte?.(); throw new SafeFetchError('TIMEOUT', 'Timed out after 60 s'); };
    const cut = await transport(slow).wire({ id: 'p-sub2api', name: 'Panel', platform: 'sub2api' }, async () => sub2apiTarget())
      .withKey({ url: `${BASE}/v1/messages`, origins: [BASE], key, method: 'POST', body: {}, timeoutMs: 60_000, firstByteTimeoutMs: 20_000, onFirstByte: () => undefined }).catch((error: unknown) => error);
    expect(cut).toMatchObject({ kind: 'timeout', message: 'The reply did not finish within 60 s.' });
  });

  it('a change waits at most a moment for a sync to let go of a provider, then answers 409 PROVIDER_BUSY before anything is sent', async () => {
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const status = payloadsFor(templateFor('newapi', 'transport'), NOW).status;
    const fake = newApiPanel({ route: call => call.path === '/api/status' ? gate.then(() => json(status)) as unknown as Response : undefined });
    const http = new HttpTransport(fake.fetch, { providersAtOnce: 4, lockWaitMs: 25 });
    const sync = http.readAll(tokenTarget('newapi'), newApiAdapter, NOW);
    await expect(http.hold([{ id: 'p-newapi', name: 'Lumen API' }])).rejects.toMatchObject({ status: 409, code: 'PROVIDER_BUSY', message: 'Lumen API is syncing. Try again in a minute.' });
    open();
    await sync;
    // The waiter that gave up let go at once: the lock is free again.
    const held = await http.hold([{ id: 'p-newapi', name: 'Lumen API' }, { id: 'other', name: 'Other' }]);
    let read = false;
    const next = http.readAll(tokenTarget('newapi'), newApiAdapter, NOW).then(() => { read = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    // A sync waits for the change's run to end.
    expect(read).toBe(false);
    held.release();
    held.release();
    await next;
    expect(read).toBe(true);
  });
});
