import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCapabilities, Sub2ApiClient } from '@kineticrouter/sub2api-client';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { createSession } from '../apps/bff/src/session-store';
import { payloadsFor, templateFor } from '../apps/bff/src/upstreams/fixtures/demo';
import { DemoOwnGateway } from '../apps/bff/src/upstreams/own-gateway';
import { UpstreamsError } from '../apps/bff/src/upstreams/errors';
import type { UpstreamParts } from '../apps/bff/src/upstreams/index';
import { offlineSessionClient } from '../apps/bff/src/upstreams/panel-session';

vi.mock('@hono/node-server/conninfo', () => ({ getConnInfo: () => ({ remote: { address: '127.0.0.1' } }) }));

const base = '/portal/v1/admin/upstreams';
const secrets = ['demo-password', 'expired-password', 'nap_demo_9f2c41d7e8a0', '3f9a1c0e5b7d42e8a6c1f0b9d2e4a7c3'];
const profile = (role: string, status: string) => ({ id: '42', role, status, username: 'Administrator', email: 'admin@example.test', avatarUrl: null, balance: '0', concurrency: 1 });
const newProvider = {
  name: 'Fresh Relay', platform: 'newapi', baseUrl: 'https://fresh-relay.example',
  auth: { method: 'access_token', userId: '7', accessToken: 'fixture-token-1234' },
  funding: { unit: 'USD', purchases: [{ paid: { amount: 5, currency: 'USD' }, received: 5 }] },
};

const instances: Array<ReturnType<typeof createApp>> = [];
afterEach(async () => {
  for (const instance of instances.splice(0)) {
    await Promise.all([instance.store.close(), instance.analytics.close(), instance.websiteSettings.close(), instance.playgroundSettings.close(), instance.conversations.close(), instance.authFlows.close(), instance.upstreams.close()]);
  }
});

type Options = { role?: string; status?: string; verification?: 'ok' | 'offline'; enabled?: boolean };
async function fixture({ role = 'admin', status = 'active', verification = 'ok', enabled = true }: Options = {}) {
  const requests: string[] = [];
  const client = new Sub2ApiClient('https://account.test/api/v1', async input => {
    const path = new URL(String(input)).pathname.replace('/api/v1/', '');
    requests.push(path);
    let data: unknown;
    if (path === 'user/profile') { if (verification === 'offline') throw new Error('offline'); data = profile(role, status); }
    else if (path === 'settings/public') data = {};
    else if (path === 'auth/login') data = { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 600, user: { ...profile(role, status), id: 42 } };
    else throw new Error(`Unexpected upstream request: ${path}`);
    return new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
  });
  // The sample panels answer at once in tests; the running BFF keeps their realistic delays.
  const instance = createApp(undefined, { client, analyticsEnabled: false, upstreams: { enabled, mode: 'demo', instant: true } });
  instances.push(instance);
  const session = createSession({
    user: profile(role, status),
    tokens: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000 },
    capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
  });
  await instance.store.set(session);
  const headers = { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' };
  const request = (path: string, init: RequestInit = {}) => instance.app.request(path, { ...init, headers: { ...headers, ...init.headers as Record<string, string> } });
  return { ...instance, requests, headers, request, setProfileRole: (next: string) => { role = next; } };
}

const errorOf = async (response: Response) => ((await response.json()) as { error: { code: string; message: string } }).error;

describe('provider dashboard access', () => {
  it('needs a signed-in, active, verified administrator', async () => {
    const admin = await fixture();
    expect((await admin.app.request(base)).status).toBe(401);
    expect(await errorOf(await admin.app.request(`${base}/meta`))).toMatchObject({ code: 'AUTH_REQUIRED' });

    const customer = await fixture({ role: 'user' });
    expect((await customer.request(base)).status).toBe(403);
    expect((await customer.request(`${base}/meta`)).status).toBe(403);

    const disabled = await fixture({ status: 'disabled' });
    expect((await disabled.request(base)).status).toBe(403);

    const offline = await fixture({ verification: 'offline' });
    const response = await offline.request(base);
    expect(response.status).toBe(503);
    expect(await errorOf(response)).toMatchObject({ code: 'ADMIN_VERIFICATION_UNAVAILABLE' });
  });

  it('checks the current role again on the next dashboard read, even on the same session', async () => {
    const f = await fixture();
    expect((await f.request(`${base}/meta`)).status).toBe(200);
    f.setProfileRole('user');
    const denied = await f.request(base);
    expect(denied.status).toBe(403);
    expect(denied.headers.get('cache-control')).toContain('no-store');
    expect(await errorOf(denied)).toMatchObject({ code: 'ADMIN_REQUIRED' });
  });

  it('keeps session checks on non-extension routes and methods', async () => {
    const f = await fixture();
    for (const [method, path] of [['GET', 'upstreams-relay/poll'], ['POST', 'upstreams-connect/other/path'], ['POST', 'upstreams-relay/other']]) {
      expect((await f.app.request(`/portal/v1/${path}`, { method })).status).toBe(401);
    }
  });

  it('checks the extension origin before buffering a request without a declared length', async () => {
    const f = await fixture();
    for (const path of ['upstreams-connect/ticket', 'upstreams-relay/poll', 'upstreams-relay/result']) {
      const response = await f.app.request(`/portal/v1/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ' '.repeat(150_000),
      });
      expect(response.status).toBe(403);
      expect(await errorOf(response)).toMatchObject({ code: 'ORIGIN_INVALID' });
    }
  });

  it('only defaults an empty address test to quick mode, not invalid JSON or null', async () => {
    const f = await fixture();
    for (const body of ['{', 'null']) {
      const response = await f.request(`${base}/lumen-api/routes/test`, { method: 'POST', body });
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    expect((await f.request(`${base}/lumen-api/routes/test`, { method: 'POST' })).status).toBe(200);
  });

  it('refuses a write without the console Origin or the CSRF token, and changes nothing', async () => {
    const f = await fixture();
    const before = (await (await f.request(`${base}/own/log`)).json()).data;
    const withoutOrigin = await f.app.request(`${base}/own/refresh`, { method: 'POST', headers: { ...f.headers, origin: '' } });
    expect(withoutOrigin.status).toBe(403);
    expect(await errorOf(withoutOrigin)).toMatchObject({ code: 'ORIGIN_INVALID' });
    const otherOrigin = await f.request(`${base}`, { method: 'POST', headers: { origin: 'https://evil.invalid' }, body: JSON.stringify(newProvider) });
    expect(otherOrigin.status).toBe(403);
    const withoutCsrf = await f.request(base, { method: 'POST', headers: { 'x-csrf-token': '' }, body: JSON.stringify(newProvider) });
    expect(withoutCsrf.status).toBe(403);
    expect(await errorOf(withoutCsrf)).toMatchObject({ code: 'CSRF_INVALID' });
    const list = (await (await f.request(base)).json()).data as Array<{ name: string }>;
    expect(list.some(item => item.name === newProvider.name)).toBe(false);
    expect((await (await f.request(`${base}/own/log`)).json()).data).toEqual(before);
  });

  it('answers 404 from every route when the dashboard is off', async () => {
    const f = await fixture({ enabled: false });
    for (const path of [base, `${base}/meta`, `${base}/harbor-relay`]) {
      const response = await f.request(path);
      expect(response.status).toBe(404);
      expect(await errorOf(response)).toMatchObject({ code: 'NOT_FOUND' });
    }
    expect((await f.request(base, { method: 'POST', body: JSON.stringify(newProvider) })).status).toBe(404);
    expect(f.upstreams.meta()).toEqual({ enabled: false, mode: 'demo', writes: false, background: false });
  });
});

describe('provider dashboard routes', () => {
  it('answers /meta itself, not as a provider called "meta"', async () => {
    const f = await fixture();
    const response = await f.request(`${base}/meta`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, data: { enabled: true, mode: 'demo', writes: false, background: false } });
    expect(typeof body.requestId).toBe('string');
  });

  it('answers /summary itself with the tabs’ counts, for administrators only', async () => {
    const f = await fixture();
    const response = await f.request(`${base}/summary`);
    expect(response.status).toBe(200);
    const summary = (await response.json()).data as { providers: number; urgent: Array<{ key: string; kind: string }>; own: { groups: number } };
    const providers = (await (await f.request(base)).json()).data as unknown[];
    expect(summary.providers).toBe(providers.length);
    expect(summary.own.groups).toBeGreaterThan(0);
    expect(summary.urgent.length).toBeGreaterThan(0);
    expect((await (await fixture({ role: 'user' })).request(`${base}/summary`)).status).toBe(403);
    expect((await f.app.request(`${base}/summary`)).status).toBe(401);
  });

  it('keeps the compact Overview reports admin-only and leaves details on the full endpoints', async () => {
    const f = await fixture(), denied = await fixture({ role: 'user' });
    const comparison = `${base}/compare?view=overview`;
    expect((await denied.request(comparison)).status).toBe(403);
    const prices = await f.request(comparison);
    expect(prices.status).toBe(200);
    expect(prices.headers.get('cache-control')).toContain('no-store');
    expect(Object.keys((await prices.json()).data).sort()).toEqual(['charged', 'marketplaces', 'moves', 'unmatched', 'unmatchedTotal']);
    for (const [name, field] of Object.entries({
      health: 'uptime', errors: 'recent', verdicts: 'cautions', margins: 'unmatchedAccounts', own: 'groups', 'own/log': 'steps',
    })) {
      const path = `${base}/${name}`;
      const compact = path + '?view=overview';
      expect((await denied.request(compact)).status).toBe(403);
      const response = await f.request(compact);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      const slim = JSON.stringify((await response.json()).data);
      const full = JSON.stringify((await (await f.request(path)).json()).data);
      expect(full).toContain(`"${field}"`);
      expect(slim).not.toContain(`"${field}"`);
      expect(slim.length).toBeLessThan(full.length);
    }
  });

  it('serves the sample providers, and only ever asks the account service who is signed in', async () => {
    const f = await fixture();
    const response = await f.request(base);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const providers = (await response.json()).data as Array<{ id: string }>;
    expect(providers.map(item => item.id)).toEqual(expect.arrayContaining(['harbor-relay', 'lumen-api', 'orbit-gate', 'cobalt-hub', 'pine-proxy']));
    expect(f.requests.every(path => path === 'user/profile' || path === 'settings/public')).toBe(true);
  });

  it('starts Sync all for administrators only, as a write, a few times a minute at most', async () => {
    const customer = await fixture({ role: 'user' });
    expect((await customer.request(`${base}/sync-all`, { method: 'POST' })).status).toBe(403);
    const f = await fixture();
    expect((await f.request(`${base}/sync-all`, { method: 'POST', headers: { 'x-csrf-token': '' } })).status).toBe(403);
    const started = await f.request(`${base}/sync-all`, { method: 'POST' });
    expect(started.status).toBe(200);
    expect((await started.json()).data).toMatchObject({ started: expect.any(Number), already: expect.any(Number), skipped: expect.arrayContaining([expect.objectContaining({ id: 'pine-proxy' })]) });
    const settled = () => vi.waitFor(async () => expect(((await (await f.request(base)).json()).data as Array<{ syncing: boolean }>).some(item => item.syncing)).toBe(false));
    await settled();
    // (A second one while it runs answers 409: upstreams-sync-all.test.ts, where the panels can be held.)
    for (let count = 0; count < 2; count++) {
      expect((await f.request(`${base}/sync-all`, { method: 'POST' })).status).toBe(200);
      await settled();
    }
    const limited = await f.request(`${base}/sync-all`, { method: 'POST' });
    expect(limited.status).toBe(429);
    expect(await errorOf(limited)).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('keeps its own error codes and messages', async () => {
    const f = await fixture();
    const response = await f.request(`${base}/no-such-provider`);
    expect(response.status).toBe(404);
    expect(await errorOf(response)).toEqual({ code: 'UPSTREAM_NOT_FOUND', message: 'This provider no longer exists.' });
    // A Sub2API name in a dashboard message is not rewritten to kineticRouter.
    const sub2api = await f.request(base, { method: 'POST', body: JSON.stringify({ ...newProvider, platform: 'sub2api', baseUrl: 'https://another-relay.example' }) });
    expect(sub2api.status).toBe(400);
    expect(await errorOf(sub2api)).toEqual({ code: 'AUTH_METHOD_UNSUPPORTED', message: 'Sub2API has no user access tokens. Sign in with the email and password, or connect from the browser.' });
  });

  it('answers a form error with its first message, and an unreadable body plainly', async () => {
    const f = await fixture();
    const invalid = await f.request(base, { method: 'POST', body: JSON.stringify({ ...newProvider, name: '   ' }) });
    expect(invalid.status).toBe(400);
    expect(await errorOf(invalid)).toEqual({ code: 'VALIDATION_ERROR', message: 'Enter a name' });
    const address = await f.request(`${base}/route-test`, { method: 'POST', body: JSON.stringify({ baseUrl: 'http://public.example.com', routes: [] }) });
    expect(await errorOf(address)).toEqual({ code: 'VALIDATION_ERROR', message: 'Use an HTTPS address without a path query or credentials' });
    const unreadable = await f.request(base, { method: 'POST', body: '{"name":' });
    expect(unreadable.status).toBe(400);
    expect(await errorOf(unreadable)).toEqual({ code: 'VALIDATION_ERROR', message: 'Check the highlighted fields and try again.' });
  });

  it('limits how often an administrator can test a connection', async () => {
    const f = await fixture();
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await f.request(`${base}/test-connection`, { method: 'POST', body: JSON.stringify(newProvider) });
      expect(response.status).toBe(200);
      expect((await response.json()).data).toMatchObject({ ok: true });
    }
    const limited = await f.request(`${base}/test-connection`, { method: 'POST', body: JSON.stringify(newProvider) });
    expect(limited.status).toBe(429);
    expect(await errorOf(limited)).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('limits a connection test per provider for every administrator together, as well as per administrator', async () => {
    const f = await fixture();
    const hits = vi.spyOn(f.store, 'hitRateLimit');
    const first = await f.request(`${base}/test-connection`, { method: 'POST', body: JSON.stringify(newProvider) });
    expect(first.status).toBe(200);
    expect(hits.mock.calls.filter(call => call[0].startsWith('upstreams:'))).toEqual([['upstreams:test-connection:42', 5, 60], ['upstreams:test-connection-provider:https://fresh-relay.example', 5, 60]]);
    // Other administrators tested the same panel four times just now: this one has tests left, the panel has none.
    for (let other = 0; other < 4; other++) await f.store.hitRateLimit('upstreams:test-connection-provider:https://fresh-relay.example', 5, 60);
    const limited = await f.request(`${base}/test-connection`, { method: 'POST', body: JSON.stringify(newProvider) });
    expect(limited.status).toBe(429);
    expect(await errorOf(limited)).toEqual({ code: 'RATE_LIMITED', message: 'This provider was tested many times just now. Try again shortly.' });
    // Another panel is counted on its own.
    const other = await f.request(`${base}/test-connection`, { method: 'POST', body: JSON.stringify({ ...newProvider, baseUrl: 'https://other-relay.example' }) });
    expect(other.status).toBe(200);
  });

  it('counts provider edits, settings saves and address tests, which had no limit', async () => {
    const f = await fixture();
    const [provider] = (await (await f.request(base)).json()).data as Array<{ id: string }>;
    const used = async (name: string, count: number) => { for (let call = 0; call < count; call++) await f.store.hitRateLimit(`upstreams:${name}:42`, count, 60); };
    await used('edit', 30);
    const edit = await f.request(`${base}/${provider!.id}`, { method: 'PATCH', body: JSON.stringify(newProvider) });
    expect(edit.status).toBe(429);
    expect(await errorOf(edit)).toMatchObject({ code: 'RATE_LIMITED' });
    await used('route-test', 20);
    const draft = await f.request(`${base}/route-test`, { method: 'POST', body: JSON.stringify({ baseUrl: 'https://fresh-relay.example', routes: [] }) });
    expect(draft.status).toBe(429);
    const quick = await f.request(`${base}/${provider!.id}/routes/test`, { method: 'POST', body: JSON.stringify({ mode: 'quick' }) });
    expect(quick.status).toBe(429);
    await used('settings', 30);
    const settings = (await (await f.request(`${base}/settings`)).json()).data as Record<string, unknown>;
    const saved = await f.request(`${base}/settings`, { method: 'PUT', body: JSON.stringify(settings) });
    expect(saved.status).toBe(429);
  });

  it('makes a change, logs it and undoes it, all on sample data', async () => {
    const f = await fixture();
    const log = (await (await f.request(`${base}/own/log`)).json()).data as Array<{ id: string; undo: { possible: boolean } }>;
    const entry = log.find(item => item.undo.possible)!;
    // An undo is previewed first, and sends exactly what its preview showed.
    const plan = (await (await f.request(`${base}/own/log/${entry.id}/undo/plan`, { method: 'POST' })).json()).data as { hash: string; label: string };
    expect(plan.label).toBe('Undo');
    const undone = await f.request(`${base}/own/log/${entry.id}/undo`, { method: 'POST', body: JSON.stringify({ planHash: plan.hash, clientToken: 'bff-click-00000001' }) });
    expect(undone.status).toBe(200);
    expect((await undone.json()).data).toMatchObject({ id: entry.id, state: 'undone' });
    const again = await f.request(`${base}/own/log/${entry.id}/undo`, { method: 'POST', body: JSON.stringify({ planHash: plan.hash, clientToken: 'bff-click-00000002' }) });
    expect(again.status).toBe(409);
    expect(await errorOf(again)).toMatchObject({ code: 'UNDO_BLOCKED', message: 'Already undone.' });
    // An undo without its preview's hash is refused.
    expect((await f.request(`${base}/own/log/${entry.id}/undo`, { method: 'POST' })).status).toBe(400);
  });

  it('never sends a stored sign-in from any read', async () => {
    const f = await fixture();
    const providers = (await (await f.request(base)).json()).data as Array<{ id: string }>;
    const detail = (await (await f.request(`${base}/harbor-relay`)).json()).data as { prices: Array<{ group: string; model: string }> };
    const price = detail.prices[0]!;
    const paths = [
      base, `${base}/meta`, `${base}/compare`, `${base}/own`, `${base}/own/endpoints`, `${base}/margins`,
      `${base}/health`, `${base}/health?window=7d`, `${base}/errors`, `${base}/errors?window=7d`, `${base}/changes`,
      `${base}/runway`, `${base}/verdicts`, `${base}/summary`, `${base}/own/log`, `${base}/catalog`, `${base}/settings`,
      ...providers.flatMap(({ id }) => [
        `${base}/${id}`, `${base}/${id}/probe`, `${base}/${id}/logs`, `${base}/${id}/logs?derivedOnly=true`, `${base}/changes?upstream=${id}`,
        `${base}/${id}/history?group=${encodeURIComponent(price.group)}&model=${encodeURIComponent(price.model)}`,
      ]),
    ];
    for (const path of paths) {
      const response = await f.request(path);
      expect(response.status, path).toBe(200);
      const body = await response.text();
      for (const secret of secrets) expect(body, `${path} contains a stored sign-in`).not.toContain(secret);
    }

    // A short token: a hint of its first and last characters would be most of it.
    const short = 'qZ8kW7vX';
    const created = await f.request(base, { method: 'POST', body: JSON.stringify({ ...newProvider, auth: { method: 'access_token', userId: '7', accessToken: short } }) });
    expect(created.status).toBe(201);
    const createdBody = await created.text();
    const { id, auth } = JSON.parse(createdBody).data as { id: string; auth: unknown };
    expect(auth).toEqual({ method: 'access_token', userId: '7', tokenHint: '…' });
    const one = await f.request(`${base}/${id}`);
    expect(one.status).toBe(200);
    const bodies = { create: createdBody, list: await (await f.request(base)).text(), detail: await one.text() };
    for (const [read, body] of Object.entries(bodies)) {
      for (const piece of [short.slice(0, 4), short.slice(-4)]) expect(body, `${read} contains part of a short token`).not.toContain(piece);
    }
  });
});

describe('the session tells an administrator whether the dashboard is on', () => {
  it('includes upstreamsEnabled for an active administrator only', async () => {
    const admin = await fixture();
    expect((await (await admin.request('/portal/v1/auth/session')).json()).data).toMatchObject({ authenticated: true, upstreamsEnabled: true });
    const off = await fixture({ enabled: false });
    expect((await (await off.request('/portal/v1/auth/session')).json()).data).toMatchObject({ authenticated: true, upstreamsEnabled: false });
    const customer = await fixture({ role: 'user' });
    const view = (await (await customer.request('/portal/v1/auth/session')).json()).data;
    expect(view.authenticated).toBe(true);
    expect('upstreamsEnabled' in view).toBe(false);
    const anonymous = (await (await admin.app.request('/portal/v1/auth/session')).json()).data;
    expect('upstreamsEnabled' in anonymous).toBe(false);
  });

  it('includes it in the sign-in result next to playgroundEnabled, for an administrator only', async () => {
    const signIn = (f: Awaited<ReturnType<typeof fixture>>) => f.app.request('/portal/v1/auth/password/login', {
      method: 'POST', headers: { origin: config.portalOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.test', password: 'fixture-sign-in' }),
    });
    const admin = await signIn(await fixture());
    expect(admin.status).toBe(200);
    expect((await admin.json()).data).toMatchObject({ requires2fa: false, upstreamsEnabled: true });
    const customer = await signIn(await fixture({ role: 'user' }));
    expect(customer.status).toBe(200);
    const result = (await customer.json()).data;
    expect(result).toHaveProperty('playgroundEnabled');
    expect('upstreamsEnabled' in result).toBe(false);
  });
});

describe('demo mode, walked through the BFF', () => {
  it('lists, opens a provider, shows margins, health and errors, and applies and undoes a change, as before', async () => {
    const f = await fixture();
    const read = async (path: string) => {
      const response = await f.request(`${base}${path}`);
      expect(response.status, path).toBe(200);
      return (await response.json()).data;
    };
    const providers = await read('') as Array<{ id: string; syncing: boolean; lastSync: { status: string } }>;
    expect(providers.map(item => item.id)).toEqual(['harbor-relay', 'lumen-api', 'orbit-gate', 'cobalt-hub', 'pine-proxy']);
    expect(providers.every(item => !item.syncing)).toBe(true);
    expect(providers.find(item => item.id === 'pine-proxy')!.lastSync.status).toBe('error');
    const detail = await read('/lumen-api');
    expect(detail).toMatchObject({ upstream: { id: 'lumen-api', funding: { unit: 'CNY' } }, platformVersion: expect.any(String) });
    expect(detail.prices.length).toBeGreaterThan(5);

    // Reports about your Sub2API say when it was read.
    const own = await read('/own');
    const margins = await read('/margins');
    expect(margins.readAt).toBe(own.syncedAt);
    expect(margins.groups.map((group: { group: { name: string } }) => group.group.name)).toEqual(['claude', 'claude-max', 'codex', 'gemini', 'cn-models']);
    const health = await read('/health');
    expect(health).toMatchObject({ window: '24h', readAt: own.syncedAt });
    expect(health.rows.some((row: { upstreamId: string; status: string }) => row.upstreamId === 'pine-proxy' && row.status === 'down')).toBe(true);
    const errors = await read('/errors?window=7d');
    expect(errors).toMatchObject({ window: '7d', readAt: own.syncedAt });
    expect(errors.issues[0].upstreamId).toBe('pine-proxy');
    expect((await read('/compare')).readAt).toBe(own.syncedAt);
    // Compare prices: each model's cheapest few, one provider's groups, or every one of one model; a too-long filter is refused.
    const compare = await read('/compare');
    expect(compare.filter).toEqual({ model: null, upstreamId: null, shown: 5 });
    const busiest = [...compare.rows].sort((left: { total: number }, right: { total: number }) => right.total - left.total)[0];
    expect(busiest.total).toBeGreaterThan(0);
    const all = await read(`/compare?model=${encodeURIComponent(busiest.catalogModelId)}`);
    expect(all.rows.map((row: { catalogModelId: string }) => row.catalogModelId)).toEqual([busiest.catalogModelId]);
    expect(all.rows[0].sources).toHaveLength(busiest.total);
    const lumen = await read('/compare?provider=lumen-api');
    expect(lumen.filter.upstreamId).toBe('lumen-api');
    expect(lumen.rows.flatMap((row: { sources: Array<{ upstreamId: string; serving?: boolean }> }) => row.sources).every((source: { upstreamId: string; serving?: boolean }) => source.upstreamId === 'lumen-api' || source.serving)).toBe(true);
    expect((await f.request(`${base}/compare?model=${'m'.repeat(201)}`)).status).toBe(400);

    const claude = own.groups.find((group: { name: string }) => group.name === 'claude').id;
    const change = { kind: 'model_routing', groupId: claude, model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }] };
    const preview = (await (await f.request(`${base}/own/plan`, { method: 'POST', body: JSON.stringify(change) })).json()).data as { hash: string };
    const applied = await f.request(`${base}/own/apply`, { method: 'POST', body: JSON.stringify({ request: change, planHash: preview.hash, clientToken: 'bff-click-00000003' }) });
    expect(applied.status).toBe(201);
    const entry = (await applied.json()).data;
    expect(entry).toMatchObject({ kind: 'model_routing', state: 'applied', undo: { possible: true } });
    const row = async () => (await read('/margins')).groups.find((group: { group: { id: string } }) => group.group.id === claude).rows.find((item: { model: string }) => item.model === 'claude-sonnet-5-5');
    expect((await row()).routingMode).toBe('model');
    // Newest first, after the demo's sample entry.
    const log = (await read('/own/log')) as Array<{ id: string; kind: string }>;
    expect(log.map(item => item.id)).toEqual([entry.id, expect.any(String)]);
    expect(log[1]!.kind).toBe('accounts_route');
    const undoPlan = (await (await f.request(`${base}/own/log/${entry.id}/undo/plan`, { method: 'POST' })).json()).data as { hash: string };
    const undone = await f.request(`${base}/own/log/${entry.id}/undo`, { method: 'POST', body: JSON.stringify({ planHash: undoPlan.hash, clientToken: 'bff-click-00000004' }) });
    expect((await undone.json()).data).toMatchObject({ id: entry.id, state: 'undone' });
    expect((await row()).routingMode).toBe('auto');
  });

  it('saves settings only from the revision they were read at', async () => {
    const f = await fixture();
    const settings = (await (await f.request(`${base}/settings`)).json()).data;
    expect(settings.revision).toBe(0);
    const saved = await f.request(`${base}/settings`, { method: 'PUT', body: JSON.stringify({ ...settings, usdPerCny: 7.2 }) });
    expect((await saved.json()).data).toMatchObject({ revision: 1, usdPerCny: 7.2 });
    const stale = await f.request(`${base}/settings`, { method: 'PUT', body: JSON.stringify({ ...settings, usdPerCny: 7.3 }) });
    expect(stale.status).toBe(409);
    expect(await errorOf(stale)).toMatchObject({ code: 'SETTINGS_CHANGED' });
    const missing = await f.request(`${base}/settings`, { method: 'PUT', body: JSON.stringify({ ...settings, revision: undefined }) });
    expect(missing.status).toBe(400);
  });
});

describe('live mode', () => {
  const key = 'l'.repeat(24) + '-live-sealing-key-for-tests';
  const fresh = { ...newProvider, baseUrl: 'https://fresh-live.example' };

  async function live(parts: Partial<UpstreamParts> = {}) {
    const admin: Array<{ path: string; authorization: string | null; adminUi: string | null }> = [];
    const client = new Sub2ApiClient('https://account.test/api/v1', async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname.replace('/api/v1/', '');
      const headers = new Headers(init?.headers);
      let data: unknown;
      if (path === 'user/profile') data = profile('admin', 'active');
      else if (path.startsWith('admin/')) { admin.push({ path: `${path}${url.search}`, authorization: headers.get('authorization'), adminUi: headers.get('x-admin-ui-request') }); data = { read: path }; }
      else throw new Error(`Unexpected upstream request: ${path}`);
      return new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
    });
    const instance = createApp(undefined, { client, analyticsEnabled: false, upstreams: { enabled: true, mode: 'live', encryptionKey: key, parts } });
    instances.push(instance);
    const session = createSession({
      user: profile('admin', 'active'),
      tokens: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000 },
      capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
    });
    await instance.store.set(session);
    const headers = { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' };
    const request = (path: string, init: RequestInit = {}) => instance.app.request(`${base}${path}`, { ...init, headers: { ...headers, ...init.headers as Record<string, string> } });
    return { ...instance, admin, request };
  }

  it('starts with no sample data, and answers 503 from every part not built yet', async () => {
    const f = await live();
    // Stage 3: what this server sends (all when unset), and no trial mode.
    expect((await (await f.request('/meta')).json()).data).toEqual({
      enabled: true, mode: 'live', writes: false, background: false,
      writeKinds: ['accounts_route', 'model_routing', 'setup', 'price_test'], writePlatforms: ['sub2api', 'newapi', 'oneapi'], trial: null,
    });
    expect((await (await f.request('')).json()).data).toEqual([]);
    expect((await (await f.request('/own/log')).json()).data).toEqual([]);
    // Your Sub2API is read on demand with the administrator's own session. This fake one answers nothing useful, so the report is empty.
    const margins = await f.request('/margins');
    expect(margins.status).toBe(200);
    expect((await margins.json()).data).toMatchObject({ groups: [], readAt: expect.any(String) });
    const refresh = await f.request('/own/refresh', { method: 'POST' });
    expect(refresh.status).toBe(200);
    const reads = f.admin.length;
    expect(reads).toBeGreaterThan(0);
    // Adding a provider works; its sync goes through the guarded fetch, which never connects while tests run.
    const created = await f.request('', { method: 'POST', body: JSON.stringify(fresh) });
    expect(created.status).toBe(201);
    const { id } = (await created.json()).data as { id: string };
    await vi.waitFor(async () => expect((await (await f.request(`/${id}`)).json()).data.upstream.lastSync).toMatchObject({ status: 'error', message: 'Outside requests are switched off while tests run.' }));
    // Nothing but reads of your Sub2API's admin pages, and none for the provider.
    expect(f.admin.length).toBe(reads);
    expect(f.admin.every(item => item.path.startsWith('admin/'))).toBe(true);
  });

  it('refuses every change to your Sub2API or a provider’s balance until Stage 3', async () => {
    const f = await live();
    const refused = [
      f.request('/own/apply', { method: 'POST', body: JSON.stringify({ kind: 'model_routing', groupId: '11', model: 'm', sources: null }) }),
      f.request('/own/log/c1/undo', { method: 'POST' }),
      f.request('/any/probe', { method: 'POST', body: JSON.stringify({ items: [{ group: 'g', model: 'm' }], maxSpendUsd: 1, planHash: 'a'.repeat(64), clientToken: 'a-click-token-0001' }) }),
      f.request('/any/routes/test', { method: 'POST', body: JSON.stringify({ mode: 'model' }) }),
    ];
    for (const response of await Promise.all(refused)) {
      expect(response.status).toBe(403);
      expect(await errorOf(response)).toMatchObject({ code: 'UPSTREAM_WRITES_OFF' });
    }
    // The address switch before Stage 3 is gone: it is a change previewed and applied like the others now.
    expect((await f.request('/own/accounts-route', { method: 'PUT', body: JSON.stringify({ accountIds: ['1'], url: 'https://x.example' }) })).status).toBe(404);
    // A free quick speed test is a read: it is not refused.
    expect((await f.request('/any/routes/test', { method: 'POST', body: JSON.stringify({ mode: 'quick' }) })).status).toBe(404);
  });

  it('reads your Sub2API with the signed-in administrator’s own session, one endpoint at a time', async () => {
    const reads: string[] = [];
    const sample = new DemoOwnGateway();
    const gateway: UpstreamParts['gateway'] = read => ({
      async read(endpoint, params) {
        await read!(`admin/${endpoint}`);
        reads.push(endpoint);
        return sample.read(endpoint, params);
      },
    });
    const f = await live({ gateway });
    const refresh = await f.request('/own/refresh', { method: 'POST' });
    expect(refresh.status).toBe(200);
    expect(new Set(reads)).toEqual(new Set(['groups', 'channels', 'accounts', 'billingRates', 'compositeRoutes', 'usage', 'requestErrors', 'upstreamErrors', 'catalogue']));
    // Composite routes once per group; the catalogue once per model only it prices (the three Gemini models).
    expect(reads.filter(endpoint => endpoint === 'compositeRoutes')).toHaveLength(5);
    expect(reads.filter(endpoint => endpoint === 'catalogue')).toHaveLength(3);
    // Besides the gateway's reads, the page reads what your Sub2API says about itself (version, run mode, session binding), once.
    const status = ['settings/public', 'auth/me', 'admin/settings'];
    expect(f.admin.map(item => item.path.split('?')[0]).filter(path => !status.includes(path))).toEqual(reads.map(endpoint => `admin/${endpoint}`));
    expect(f.admin.every(item => item.authorization === 'Bearer fixture-access' && item.adminUi === '1')).toBe(true);
    const margins = (await (await f.request('/margins')).json()).data;
    expect(margins.readAt).toBe((await (await f.request('/own')).json()).data.syncedAt);
    // Live mode starts from no choices: no fixture account groups.
    expect(margins.unmatchedAccounts.length).toBeGreaterThan(3);
  });

  it('syncs through the transport with the sealed sign-in, and never shows it', async () => {
    const seen: Array<{ id: string; auth: unknown }> = [];
    const transport: UpstreamParts['transport'] = {
      async readAll({ record, auth }, _adapter, now) {
        seen.push({ id: record.id, auth });
        return payloadsFor(templateFor('newapi', 'live-test'), now);
      },
    };
    const f = await live({ transport });
    const created = await f.request('', { method: 'POST', body: JSON.stringify(fresh) });
    const { id } = (await created.json()).data as { id: string };
    await vi.waitFor(async () => expect((await (await f.request(`/${id}`)).json()).data.upstream.lastSync.status).toBe('ok'));
    expect(seen[0]).toEqual({ id, auth: fresh.auth });
    const detail = await (await f.request(`/${id}`)).text();
    expect(JSON.parse(detail).data.prices.length).toBeGreaterThan(0);
    expect(detail).not.toContain(fresh.auth.accessToken);
    // Test connection of the saved provider reuses the stored sign-in when the form leaves it out.
    const tested = await f.request('/test-connection', { method: 'POST', body: JSON.stringify({ ...fresh, id, auth: { method: 'access_token', userId: '7' } }) });
    expect((await tested.json()).data).toMatchObject({ ok: true });
    expect(seen.at(-1)!.auth).toEqual(fresh.auth);
  });
});

describe('the dashboard switched off in live mode', () => {
  it('starts the BFF with no key, and answers 404 from every route', async () => {
    const client = new Sub2ApiClient('https://account.test/api/v1', async input => {
      const path = new URL(String(input)).pathname.replace('/api/v1/', '');
      if (path !== 'user/profile') throw new Error(`Unexpected upstream request: ${path}`);
      return new Response(JSON.stringify({ code: 0, data: profile('admin', 'active') }), { headers: { 'content-type': 'application/json' } });
    });
    const instance = createApp(undefined, { client, analyticsEnabled: false, upstreams: { enabled: false, mode: 'live', encryptionKey: undefined } });
    instances.push(instance);
    expect(instance.upstreams.meta()).toEqual({ enabled: false, mode: 'live', writes: false, background: false });
    const session = createSession({
      user: profile('admin', 'active'),
      tokens: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000 },
      capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
    });
    await instance.store.set(session);
    const headers = { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken };
    for (const path of [base, `${base}/meta`, `${base}/margins`]) expect((await instance.app.request(path, { headers })).status, path).toBe(404);
  });
});

describe('readiness and the provider dashboard', () => {
  it('stays ready when the dashboard’s storage fails (Stage 4: /readyz never depends on it)', async () => {
    // Every call of the dashboard's store fails, as when its database is down; only close() answers.
    const store = new Proxy({}, {
      get: (_target, name) => name === 'then' ? undefined : name === 'close' ? async () => undefined : async () => {
        throw new UpstreamsError(503, 'UPSTREAMS_STORAGE_UNAVAILABLE', 'The provider dashboard’s storage is unavailable. Try again shortly.');
      },
    }) as UpstreamParts['store'];
    const client = new Sub2ApiClient('https://account.test/api/v1', async input => {
      const path = new URL(String(input)).pathname.replace('/api/v1/', '');
      let data: unknown;
      if (path === 'settings/public') data = {};
      else if (path === 'user/profile') data = profile('admin', 'active');
      else throw new Error(`Unexpected upstream request: ${path}`);
      return new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
    });
    const instance = createApp(undefined, {
      client, analyticsEnabled: false,
      upstreams: {
        enabled: true, mode: 'live', encryptionKey: 'r'.repeat(24) + '-readiness-sealing-key', background: true,
        parts: { store, transport: { async readAll() { throw new Error('No panel is read.'); } }, icons: { async get(url) { return { status: 404, contentType: 'text/plain', body: new Uint8Array(), url }; } }, prober: { async ping() { return { ok: false, ms: null }; } }, gateway: () => ({ async read() { throw new Error('No read.'); } }), sessions: offlineSessionClient },
      },
    });
    instances.push(instance);
    const ready = await instance.app.request('/readyz');
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ status: 'ready' });

    // The dashboard itself does answer 503 meanwhile.
    const session = createSession({
      user: profile('admin', 'active'),
      tokens: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000 },
      capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
    });
    await instance.store.set(session);
    const headers = { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken };
    expect((await instance.app.request(base, { headers })).status).toBe(503);
  });
});
