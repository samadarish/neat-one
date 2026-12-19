import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sub2ApiClient, Sub2ApiError, readCapabilities } from '@kineticrouter/sub2api-client';
import { createApp } from '../apps/bff/src/app';
import { LiveTrafficService, type LiveTrafficSource } from '../apps/bff/src/live-traffic';
import { createSession } from '../apps/bff/src/session-store';
import { config } from '../apps/bff/src/config';

const settings = { pollMs: 6000, errorsEvery: 2, backoffMs: 60_000, idleMs: 300_000, maxAccounts: 3 };

function counting(overrides: Partial<Record<keyof LiveTrafficSource, () => Promise<unknown>>> = {}) {
  const calls = { keys: 0, requests: 0, errors: 0 };
  const source: LiveTrafficSource = {
    keys: async () => { calls.keys++; return (await overrides.keys?.() ?? [{ id: '1', name: 'laptop', running: 2 }]) as never; },
    requests: async () => { calls.requests++; return (await overrides.requests?.() ?? []) as never; },
    errors: async () => { calls.errors++; return (await overrides.errors?.() ?? []) as never; },
  };
  return { calls, source };
}

describe('live traffic service', () => {
  it('serves every viewer of an account from one upstream read per poll interval', async () => {
    let now = 1_000_000;
    const service = new LiveTrafficService(settings, () => now);
    const { calls, source } = counting();
    const [first, second] = await Promise.all([service.read('42', source), service.read('42', source)]);
    expect(first).toEqual(second);
    await service.read('42', source);
    expect(calls).toEqual({ keys: 1, requests: 1, errors: 1 });
    expect(first).toMatchObject({ pollMs: 6000, limited: false, keys: [{ id: '1', name: 'laptop', running: 2 }] });
    now += 6000;
    await service.read('42', source);
    expect(calls.requests).toBe(2);
  });

  it('reads failed requests only on every Nth refresh and keeps the last list in between', async () => {
    let now = 0;
    const service = new LiveTrafficService(settings, () => now);
    const { calls, source } = counting({ errors: async () => [{ id: 'e1', createdAt: '', apiKeyName: 'laptop', model: 'm', statusCode: 429, category: 'rate_limit' }] });
    const first = await service.read('42', source);
    now += 6000; const second = await service.read('42', source);
    now += 6000; await service.read('42', source);
    expect(calls).toMatchObject({ requests: 3, errors: 2 });
    expect(second.errors).toEqual(first.errors);
  });

  it('holds the last figures after a 429 from sub2api and tells the console to wait out the hold', async () => {
    let now = 0, limited = false;
    const service = new LiveTrafficService(settings, () => now);
    const { calls, source } = counting({ requests: async () => { if (limited) throw new Sub2ApiError({ status: 429, message: 'slow down' }); return []; } });
    await service.read('42', source);
    limited = true; now += 6000;
    const held = await service.read('42', source);
    expect(held).toMatchObject({ limited: true, pollMs: 60_000, keys: [{ id: '1', name: 'laptop', running: 2 }] });
    now += 30_000;
    expect(await service.read('42', source)).toMatchObject({ limited: true, pollMs: 30_000 });
    expect(calls.requests).toBe(2);
    limited = false; now += 30_000;
    expect(await service.read('42', source)).toMatchObject({ limited: false, pollMs: 6000 });
    expect(calls.requests).toBe(3);
  });

  it('passes other upstream failures through and retries them on the next read', async () => {
    const service = new LiveTrafficService(settings, () => 0);
    const failing = counting({ requests: async () => { throw new Sub2ApiError({ status: 502, message: 'down' }); } });
    await expect(service.read('42', failing.source)).rejects.toMatchObject({ status: 502 });
    const working = counting();
    await expect(service.read('42', working.source)).resolves.toMatchObject({ limited: false });
  });

  it('keeps all slots on a hit and evicts the least recently read account on a miss', async () => {
    const service = new LiveTrafficService(settings, () => 0);
    const { calls, source } = counting();
    for (const id of ['a', 'b', 'c', 'a']) await service.read(id, source);
    expect(service.size).toBe(3);
    for (const id of ['d', 'a', 'c']) await service.read(id, source);
    expect(calls.requests).toBe(4);
    await service.read('b', source);
    expect(calls.requests).toBe(5);
  });

  it('keeps pending polls shared and trims temporary overflow when they settle', async () => {
    const service = new LiveTrafficService({ ...settings, maxAccounts: 1 }, () => 0);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const { calls, source } = counting({ requests: () => wait });
    const reads = ['a', 'b', 'a'].map(id => service.read(id, source));
    expect(calls.requests).toBe(2);
    release();
    await Promise.all(reads);
    expect(service.size).toBe(1);
  });

  it('forgets accounts nobody is watching and caps how many it holds', async () => {
    let now = 0;
    const service = new LiveTrafficService(settings, () => now);
    for (const id of ['a', 'b', 'c', 'd']) { await service.read(id, counting().source); now += 1000; }
    expect(service.size).toBeLessThanOrEqual(settings.maxAccounts);
    now += settings.idleMs + 1;
    await service.read('e', counting().source);
    expect(service.size).toBe(1);
  });
});

const profile = { id: '42', role: 'user', status: 'active', username: 'Customer', email: 'customer@example.test', avatarUrl: null, balance: '10', concurrency: 5 };
const instances: ReturnType<typeof createApp>[] = [];
afterEach(async () => { await Promise.all(instances.splice(0).map(async instance => { await instance.analytics.close(); await instance.store.close(); })); vi.restoreAllMocks(); });

async function fixture(upstream: { usageStatus?: number; errorsAllowed?: boolean } = {}) {
  const paths: string[] = [];
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(status === 200 ? { code: 0, data } : { code: status, message: 'Too many requests' }), { status, headers: { 'content-type': 'application/json' } });
  const client = new Sub2ApiClient('https://account.test/api/v1', async input => {
    const url = new URL(String(input)), path = url.pathname.replace('/api/v1/', '');
    paths.push(`${path}?${url.searchParams}`);
    if (path === 'settings/public') return json({ allow_user_view_error_requests: upstream.errorsAllowed ?? true });
    if (path === 'keys') return json({ items: [{ id: 7, name: 'laptop', key: 'sk-secret-value', status: 'active', current_concurrency: 2 }, { id: 8, name: 'idle-key', key: 'sk-other', status: 'active', current_concurrency: 0 }], total: 2 });
    if (path === 'usage') return upstream.usageStatus ? json(null, upstream.usageStatus) : json({ items: [{ id: 91, created_at: '2026-11-15T10:00:00Z', api_key: { name: 'laptop' }, model: 'deepseek-flash', input_tokens: 1200, output_tokens: 340, cache_read_tokens: 9000, cache_creation_tokens: 0, first_token_ms: 640, duration_ms: 4100, stream: true, actual_cost: '0.01', ip_address: '203.0.113.9' }], total: 1 });
    if (path === 'usage/errors') return json({ items: [{ id: 5, created_at: '2026-11-15T10:00:01Z', key_name: 'laptop', model: 'gemini-3.8-flash', status_code: 429, category: 'rate_limit', message: 'upstream secret detail', error_body: '{"secret":true}' }], total: 1 });
    throw new Error(path);
  });
  const liveTraffic = new LiveTrafficService(settings);
  const instance = createApp(undefined, { client, liveTraffic }); instances.push(instance);
  const session = createSession({ user: profile, tokens: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000 }, capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }) });
  await instance.store.set(session);
  return { ...instance, paths, headers: { cookie: `${config.sessionCookieName}=${session.id}` } };
}

describe('GET /portal/v1/live-traffic', () => {
  it('requires a signed-in account and asks sub2api nothing otherwise', async () => {
    const f = await fixture();
    expect((await f.app.request('/portal/v1/live-traffic')).status).toBe(401);
    expect(f.paths).toHaveLength(0);
  });

  it('returns running keys, finished and failed requests without secrets, addresses or upstream messages', async () => {
    const f = await fixture();
    const response = await f.app.request('/portal/v1/live-traffic', { headers: f.headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const text = await response.text();
    for (const secret of ['sk-secret-value', 'sk-other', '203.0.113.9', 'upstream secret detail', 'fixture-access']) expect(text).not.toContain(secret);
    const { data } = JSON.parse(text);
    expect(data.keys).toEqual([{ id: '7', name: 'laptop', running: 2 }]);
    expect(data.requests[0]).toEqual({ id: '91', createdAt: '2026-11-15T10:00:00Z', apiKeyName: 'laptop', model: 'deepseek-flash', inputTokens: 1200, outputTokens: 340, cacheReadTokens: 9000, cacheCreationTokens: 0, firstTokenMs: 640, durationMs: 4100, stream: true });
    expect(data.errors).toEqual([{ id: '5', createdAt: '2026-11-15T10:00:01Z', apiKeyName: 'laptop', model: 'gemini-3.8-flash', statusCode: 429, category: 'rate_limit' }]);
    expect(f.paths.find(path => path.startsWith('usage?'))).toContain('sort_order=desc');
  });

  it('shares one upstream read between quick repeat requests', async () => {
    const f = await fixture();
    await f.app.request('/portal/v1/live-traffic', { headers: f.headers });
    await f.app.request('/portal/v1/live-traffic', { headers: f.headers });
    expect(f.paths.filter(path => path.startsWith('usage?'))).toHaveLength(1);
    expect(f.paths.filter(path => path.startsWith('keys?'))).toHaveLength(1);
  });

  it('reports null for failed requests when the account may not see them', async () => {
    const f = await fixture({ errorsAllowed: false });
    const { data } = await (await f.app.request('/portal/v1/live-traffic', { headers: f.headers })).json();
    expect(data.errors).toBeNull();
    expect(f.paths.some(path => path.startsWith('usage/errors'))).toBe(false);
  });

  it('answers with held, limited figures instead of an error when sub2api rate-limits the account', async () => {
    const f = await fixture({ usageStatus: 429 });
    const response = await f.app.request('/portal/v1/live-traffic', { headers: f.headers });
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data).toMatchObject({ limited: true, pollMs: settings.backoffMs, requests: [] });
  });
});
