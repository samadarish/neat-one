import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCapabilities, Sub2ApiClient } from '@kineticrouter/sub2api-client';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { createSession } from '../apps/bff/src/session-store';
import { payloadsFor, templateFor } from '../apps/bff/src/upstreams/fixtures/demo';
import { ownPayloads } from '../apps/bff/src/upstreams/fixtures/own';
import type { UpstreamParts } from '../apps/bff/src/upstreams/index';
import type { HandlerRegistry, Op, OpHandler } from '../apps/bff/src/upstreams/ops';
import { OwnService } from '../apps/bff/src/upstreams/own';
import { WRITES_OFF_MESSAGE } from '../apps/bff/src/upstreams/routes';

/**
 * Live mode until Stage 3: every change to your Sub2API or a provider's
 * balance is refused by the server, whatever ENABLE_UPSTREAM_WRITES says,
 * while previews and reads still answer. Every part is a fake: nothing here
 * reaches a network.
 */

vi.mock('@hono/node-server/conninfo', () => ({ getConnInfo: () => ({ remote: { address: '127.0.0.1' } }) }));

const base = '/portal/v1/admin/upstreams';
const key = 'k'.repeat(24) + '-live-routes-sealing-key';
const profile = { id: '42', role: 'admin', status: 'active', username: 'Administrator', email: 'admin@example.test', avatarUrl: null, balance: '0', concurrency: 1 };
const provider = {
  name: 'Live Relay', platform: 'newapi', baseUrl: 'https://live-relay.example',
  auth: { method: 'access_token', userId: '7', accessToken: 'fixture-token-5678' },
  funding: { unit: 'USD', purchases: [{ paid: { amount: 5, currency: 'USD' }, received: 5 }] },
};

const instances: Array<ReturnType<typeof createApp>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const instance of instances.splice(0)) {
    await Promise.all([instance.store.close(), instance.analytics.close(), instance.websiteSettings.close(), instance.playgroundSettings.close(), instance.conversations.close(), instance.authFlows.close(), instance.upstreams.close()]);
  }
});

const errorOf = async (response: Response) => ((await response.json()) as { error: { code: string; message: string } }).error;
const dataOf = async <T = any>(response: Response) => ((await response.json()) as { data: T }).data; // eslint-disable-line @typescript-eslint/no-explicit-any

type Seen = { method: string; path: string; authorization: string | null };

/** A BFF with the dashboard on, every part a fake that records what it was asked. */
async function server(mode: 'live' | 'demo', writes: boolean, extra: Partial<UpstreamParts> = {}, settings: { writeKinds?: Array<'accounts_route' | 'model_routing' | 'setup' | 'price_test'> } = {}) {
  const sub2api: Seen[] = [];
  const panels: Array<{ id: string }> = [];
  const pings: Array<{ url: string; mode: string }> = [];
  const icons: string[] = [];
  const client = new Sub2ApiClient('https://account.test/api/v1', async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/v1/', '');
    const headers = new Headers(init?.headers);
    sub2api.push({ method: (init?.method ?? 'GET').toUpperCase(), path: `${path}${url.search}`, authorization: headers.get('authorization') });
    let data: unknown;
    if (path === 'user/profile') data = profile;
    else if (path.startsWith('admin/')) data = path === 'admin/accounts/102' ? { id: 102, name: 'harbor-claude-pro', group_ids: [11, 12], credentials: { base_url: 'https://api.harbor-relay.example' } } : {};
    else throw new Error(`Unexpected request to Sub2API: ${path}`);
    return new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
  });
  const parts: Partial<UpstreamParts> = {
    ...extra,
    transport: { async readAll({ record }, _adapter, now) { panels.push({ id: record.id }); return payloadsFor(templateFor(record.platform, record.id), now); } },
    icons: { async get(url) { icons.push(url); return { status: 404, contentType: 'text/plain', body: new Uint8Array(), url }; } },
    prober: { async ping(url, testMode) { pings.push({ url, mode: testMode }); return { ok: true, ms: 40 }; } },
    // Your Sub2API: each read goes out with the reader of the request behind it.
    gateway: read => ({
      async read(endpoint, params) {
        if (!read) throw new Error('A read of your Sub2API without a request behind it.');
        await read(`admin/${endpoint}`);
        return ownPayloads(Number(params!.until))[endpoint];
      },
    }),
  };
  const instance = createApp(undefined, {
    client, analyticsEnabled: false,
    upstreams: mode === 'live' ? { enabled: true, mode, writes, encryptionKey: key, parts, ...settings } : { enabled: true, mode, writes, instant: true },
  });
  instances.push(instance);
  const sessions = new Map<string, Record<string, string>>();
  const sign = async (token: string) => {
    const session = createSession({
      user: profile,
      tokens: { accessToken: token, refreshToken: `${token}-refresh`, expiresAt: Date.now() + 3_600_000 },
      capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
    });
    await instance.store.set(session);
    sessions.set(token, { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' });
  };
  await sign('admin-one');
  await sign('admin-two');
  const request = (path: string, init: RequestInit & { as?: string } = {}) => instance.app.request(`${base}${path}`, { ...init, headers: { ...sessions.get(init.as ?? 'admin-one'), ...init.headers as Record<string, string> } });
  return { ...instance, request, sub2api, panels, pings, icons };
}

/** A live BFF with your Sub2API read once and one provider added and synced. */
async function liveWithProvider(writes: boolean) {
  const f = await server('live', writes);
  expect((await f.request('/own/refresh', { method: 'POST' })).status).toBe(200);
  const created = await f.request('', { method: 'POST', body: JSON.stringify(provider) });
  expect(created.status).toBe(201);
  const { id } = await dataOf<{ id: string }>(created);
  await vi.waitFor(async () => expect((await dataOf(await f.request(`/${id}`))).upstream.lastSync.status).toBe('ok'), { timeout: 10_000 });
  return { ...f, id };
}

/** GET meta with Stage 3's switches: every kind and panel type (nothing set), no trial mode. */
const metaOf = (mode: 'live' | 'demo', writes: boolean) => ({
  enabled: true, mode, writes, background: false,
  writeKinds: ['accounts_route', 'model_routing', 'setup', 'price_test'], writePlatforms: ['sub2api', 'newapi', 'oneapi'], trial: null,
});

describe('live mode refuses every change while ENABLE_UPSTREAM_WRITES is off', () => {
  it('answers 403 UPSTREAM_WRITES_OFF to each change with ENABLE_UPSTREAM_WRITES=false, before reading the body, and changes nothing', async () => {
    const writes = false;
    const f = await liveWithProvider(writes);
    expect(await dataOf(await f.request('/meta'))).toEqual(metaOf('live', writes));
    const own = await dataOf<{ groups: Array<{ id: string }>; accounts: Array<{ id: string }> }>(await f.request('/own'));
    const before = {
      log: await dataOf(await f.request('/own/log')),
      detail: await dataOf(await f.request(`/${f.id}`)),
      own: await dataOf(await f.request('/own')),
      panels: f.panels.length,
      sub2api: f.sub2api.length,
    };
    const model = { kind: 'model_routing', groupId: own.groups[0]!.id, model: 'claude-sonnet-5-5', sources: [{ upstreamId: f.id, group: 'default', role: 'on' }] };
    const setup = { kind: 'setup', upstreamId: f.id, group: 'default', groupId: own.groups[0]!.id, models: ['claude-sonnet-5-5'], start: 'main' };
    const refused: Array<[string, string, string, unknown]> = [
      ['apply a model choice', 'POST', '/own/apply', model],
      ['apply a set-up', 'POST', '/own/apply', setup],
      ['apply with a broken body', 'POST', '/own/apply', '{"kind":'],
      ['undo a logged change', 'POST', '/own/log/c1/undo', undefined],
      ['retry a logged change', 'POST', '/own/log/c1/retry', '{"planHash":'],
      ['send price tests with a preview hash', 'POST', `/${f.id}/probe`, { items: [{ group: 'default', model: 'gpt-5.5' }], maxSpendUsd: 1, planHash: 'a'.repeat(64), clientToken: 'a-click-token-0001' }],
      ['switch account addresses', 'POST', '/own/apply', { request: { kind: 'accounts_route', accountIds: [own.accounts[0]!.id], url: provider.baseUrl }, planHash: 'a'.repeat(64), clientToken: 'a-click-token-0002' }],
      ['send price tests without a preview hash', 'POST', `/${f.id}/probe`, { items: [{ group: 'default', model: 'gpt-5.5' }], maxSpendUsd: 1 }],
      ['send price tests with no items', 'POST', `/${f.id}/probe`, { items: [] }],
      ['send price tests to an unknown provider', 'POST', '/no-such-provider/probe', {}],
      ['time addresses with a model request', 'POST', `/${f.id}/routes/test`, { mode: 'model' }],
      ['time an unknown provider with a model request', 'POST', '/no-such-provider/routes/test', { mode: 'model' }],
      ['quick-test a model', 'POST', `/${f.id}/model-test`, { group: 'default', model: 'claude-sonnet-5-5', maxSpendUsd: 0.5, planHash: 'a'.repeat(64), clientToken: 'a-click-token-0003' }],
      ['quick-test with a broken body', 'POST', `/${f.id}/model-test`, '{"group":'],
    ];
    for (const [what, method, path, body] of refused) {
      const response = await f.request(path, { method, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
      expect(response.status, what).toBe(403);
      expect(await errorOf(response), what).toEqual({ code: 'UPSTREAM_WRITES_OFF', message: WRITES_OFF_MESSAGE });
    }
    // Nothing moved: no log entry, no provider read, no model request, no call to your Sub2API, the same balance and addresses.
    expect(f.panels.length).toBe(before.panels);
    expect(f.pings.filter(ping => ping.mode === 'model')).toEqual([]);
    expect(f.sub2api.slice(before.sub2api).filter(call => !call.path.startsWith('user/profile'))).toEqual([]);
    expect(f.sub2api.every(call => call.method === 'GET')).toBe(true);
    expect(await dataOf(await f.request('/own/log'))).toEqual(before.log);
    expect(await dataOf(await f.request(`/${f.id}`))).toEqual(before.detail);
    expect(await dataOf(await f.request('/own'))).toEqual(before.own);
  }, 20_000);

  it('still previews a change, plans a price test and runs the free speed test', async () => {
    const f = await liveWithProvider(false);
    const own = await dataOf<{ groups: Array<{ id: string }> }>(await f.request('/own'));
    const margins = await dataOf<{ groups: Array<{ group: { id: string }; rows: Array<{ model: string }> }> }>(await f.request('/margins'));
    const group = margins.groups.find(item => item.rows.length)!;
    expect(own.groups.map(item => item.id)).toContain(group.group.id);

    const preview = await f.request('/own/plan', { method: 'POST', body: JSON.stringify({ kind: 'model_routing', groupId: group.group.id, model: group.rows[0]!.model, sources: null }) });
    expect(preview.status).toBe(200);
    expect(await dataOf(preview)).toMatchObject({ steps: expect.any(Array), effects: expect.any(Array) });
    expect(await dataOf(await f.request('/own/log'))).toEqual([]);

    const probePlan = await f.request(`/${f.id}/probe`);
    expect(probePlan.status).toBe(200);
    expect(await dataOf(probePlan)).toMatchObject({ upstreamId: f.id, candidates: expect.any(Array) });

    const quick = await f.request(`/${f.id}/routes/test`, { method: 'POST', body: JSON.stringify({ mode: 'quick' }) });
    expect(quick.status).toBe(200);
    expect(f.pings.length).toBeGreaterThan(0);
    expect(f.pings.every(ping => ping.mode === 'quick')).toBe(true);
    expect(f.sub2api.every(call => call.method === 'GET')).toBe(true);
  }, 20_000);

  it('reads your Sub2API with the session of the administrator making each request', async () => {
    const f = await server('live', false);
    const readers = vi.spyOn(OwnService.prototype, 'withReader');
    expect((await f.request('/own/refresh', { method: 'POST', as: 'admin-one' })).status).toBe(200);
    const first = f.sub2api.filter(call => call.path.startsWith('admin/'));
    expect(first.length).toBeGreaterThan(0);
    expect(first.every(call => call.authorization === 'Bearer admin-one')).toBe(true);

    expect((await f.request('/own/refresh', { method: 'POST', as: 'admin-two' })).status).toBe(200);
    const second = f.sub2api.filter(call => call.path.startsWith('admin/')).slice(first.length);
    // What your Sub2API says about itself (version, run mode, session binding) is read for the page at most every 10 minutes.
    const status = new Set(['settings/public', 'auth/me', 'admin/settings']);
    const path = (call: Seen) => call.path.split('?')[0]!;
    expect(second.filter(call => !status.has(path(call))).map(path)).toEqual(first.filter(call => !status.has(path(call))).map(path));
    expect(second.every(call => call.authorization === 'Bearer admin-two')).toBe(true);

    // Every route that works from your Sub2API gets this request's reader.
    const own = await dataOf<{ groups: Array<{ id: string }> }>(await f.request('/own'));
    const reads: Array<[string, RequestInit?]> = [
      ['/own'], ['/margins'], ['/compare'], ['/health'], ['/health?window=7d'], ['/errors'], ['/errors?window=7d'],
      ['/changes'], ['/runway'], ['/verdicts'],
      ['/own/plan', { method: 'POST', body: JSON.stringify({ kind: 'model_routing', groupId: own.groups[0]!.id, model: 'claude-sonnet-5-5', sources: null }) }],
    ];
    for (const [path, init] of reads) {
      readers.mockClear();
      const response = await f.request(path, init);
      expect(response.status, path).toBe(200);
      expect(readers, path).toHaveBeenCalledTimes(1);
      expect(typeof readers.mock.calls[0]![0], path).toBe('function');
    }
    // The change log is the dashboard's own record: reading it asks your Sub2API nothing.
    readers.mockClear();
    expect((await f.request('/own/log')).status).toBe(200);
    expect(readers).not.toHaveBeenCalled();
  }, 20_000);
});

describe('demo mode simulates every change', () => {
  it.each([false, true])('makes every change on sample data with ENABLE_UPSTREAM_WRITES=%s', async writes => {
    const f = await server('demo', writes);
    expect(await dataOf(await f.request('/meta'))).toEqual(metaOf('demo', false));
    const own = await dataOf<{ groups: Array<{ id: string; name: string }> }>(await f.request('/own'));
    const claude = own.groups.find(group => group.name === 'claude')!.id;
    let clicks = 0;
    const click = () => `demo-click-${String(++clicks).padStart(8, '0')}`;
    /** Previews a change and applies exactly what was shown. */
    const apply = async (request: unknown) => {
      const preview = await dataOf<{ hash: string; blocked: string | null }>(await f.request('/own/plan', { method: 'POST', body: JSON.stringify(request) }));
      expect(preview.blocked).toBeNull();
      return f.request('/own/apply', { method: 'POST', body: JSON.stringify({ request, planHash: preview.hash, clientToken: click() }) });
    };

    const applied = await apply({ kind: 'model_routing', groupId: claude, model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }] });
    expect(applied.status).toBe(201);
    const entry = await dataOf<{ id: string }>(applied);
    const undoPlan = await dataOf<{ hash: string }>(await f.request(`/own/log/${entry.id}/undo/plan`, { method: 'POST' }));
    const undone = await f.request(`/own/log/${entry.id}/undo`, { method: 'POST', body: JSON.stringify({ planHash: undoPlan.hash, clientToken: click() }) });
    expect(undone.status).toBe(200);
    expect(await dataOf(undone)).toMatchObject({ id: entry.id, state: 'undone' });
    // A body without a preview hash is refused: there is no other way to make a change.
    const bare = await f.request('/own/apply', { method: 'POST', body: JSON.stringify({ kind: 'model_routing', groupId: claude, model: 'claude-sonnet-5-5', sources: null }) });
    expect(bare.status).toBe(400);

    const moved = await apply({ kind: 'accounts_route', accountIds: ['102'], url: 'https://hk.harbor-relay.example' });
    expect(moved.status).toBe(201);
    expect(await dataOf(moved)).toMatchObject({ kind: 'accounts_route', state: 'applied' });

    const plan = await dataOf<{ candidates: Array<{ group: string; model: string; skip?: string }> }>(await f.request('/harbor-relay/probe'));
    const candidate = plan.candidates.find(item => !item.skip)!;
    const items = [{ group: candidate.group, model: candidate.model }];
    const testPlan = await dataOf<{ hash: string; blocked: string | null }>(await f.request('/harbor-relay/probe/plan', { method: 'POST', body: JSON.stringify({ items, maxSpendUsd: 0.5 }) }));
    expect(testPlan.blocked).toBeNull();
    const probed = await f.request('/harbor-relay/probe', { method: 'POST', body: JSON.stringify({ items, maxSpendUsd: 0.5, planHash: testPlan.hash, clientToken: click() }) });
    expect(probed.status).toBe(200);
    expect(await dataOf(probed)).toMatchObject({ items: [expect.objectContaining({ group: candidate.group, model: candidate.model })], leftover: [] });

    // A model speed test spends balance, so it needs its preview's hash and a click's token (Stage 3).
    const timed = await f.request('/cobalt-hub/routes/test', { method: 'POST', body: JSON.stringify({ mode: 'model' }) });
    expect(timed.status).toBe(400);
    expect((await errorOf(timed)).code).toBe('VALIDATION_ERROR');
    // The demo never asks your Sub2API anything but who is signed in.
    expect(f.sub2api.every(call => call.path.startsWith('user/profile'))).toBe(true);
  }, 20_000);
});

describe('demo mode makes Stage 3 changes on the sample Sub2API', () => {
  it('previews, applies with the preview’s hash, logs, and undoes a change over HTTP; the pages show it', async () => {
    const f = await server('demo', false);
    const request = { kind: 'model_routing', groupId: '11', model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }] };
    const plan = await dataOf<{ hash: string; blocked: string | null; steps: Array<{ call: string }> }>(await f.request('/own/plan', { method: 'POST', body: JSON.stringify(request) }));
    expect(plan.blocked).toBeNull();
    expect(plan.steps.map(step => step.call)).toEqual(['PUT /api/v1/admin/groups/11']);
    const applied = await f.request('/own/apply', { method: 'POST', body: JSON.stringify({ request, planHash: plan.hash, clientToken: 'demo-click-00000001' }) });
    expect(applied.status).toBe(201);
    const change = await dataOf<{ id: string; state: string }>(applied);
    expect(change.state).toBe('applied');
    // The next read of the sample Sub2API shows the rule.
    const own = await dataOf<{ groups: Array<{ id: string; modelRouting: Record<string, string[]> }> }>(await f.request('/own'));
    expect(own.groups.find(group => group.id === '11')!.modelRouting).toEqual({ 'claude-sonnet-5-5': ['101'] });
    const log = await dataOf<Array<{ id: string; actions?: { undo: boolean } }>>(await f.request('/own/log'));
    expect(log[0]).toMatchObject({ id: change.id, actions: { undo: true } });
    const undoPlan = await dataOf<{ hash: string; label: string; blocked: unknown }>(await f.request(`/own/log/${change.id}/undo/plan`, { method: 'POST' }));
    expect(undoPlan).toMatchObject({ label: 'Undo', blocked: null });
    const undone = await f.request(`/own/log/${change.id}/undo`, { method: 'POST', body: JSON.stringify({ planHash: undoPlan.hash, clientToken: 'demo-click-00000002' }) });
    expect(undone.status).toBe(200);
    expect(await dataOf(undone)).toMatchObject({ id: change.id, state: 'undone' });
    const after = await dataOf<{ groups: Array<{ id: string; modelRouting: Record<string, string[]> }> }>(await f.request('/own'));
    expect(after.groups.find(group => group.id === '11')!.modelRouting).toEqual({});
    // A stale preview is refused with 409, and nothing is sent.
    const stale = await f.request('/own/apply', { method: 'POST', body: JSON.stringify({ request, planHash: 'f'.repeat(64), clientToken: 'demo-click-00000003' }) });
    expect(stale.status).toBe(409);
    expect((await errorOf(stale)).code).toBe('PLAN_CHANGED');
  }, 20_000);
});

describe('settings keep the test spend limits', () => {
  it('keeps the saved spend limits when a save leaves them out', async () => {
    const f = await server('demo', false);
    const first = await dataOf<{ revision: number; usdPerCny: number; blend: unknown; sell: unknown; mappings: unknown }>(await f.request('/settings'));
    const values = { usdPerCny: first.usdPerCny, blend: first.blend, sell: first.sell, mappings: first.mappings };
    const spend = { perTestUsd: 0.25, perProviderDayUsd: 1, globalDayUsd: 4 };
    const saved = await dataOf<{ revision: number }>(await f.request('/settings', { method: 'PUT', body: JSON.stringify({ ...values, revision: first.revision, spend }) }));
    const again = await f.request('/settings', { method: 'PUT', body: JSON.stringify({ ...values, revision: saved.revision }) });
    expect(again.status).toBe(200);
    expect(await dataOf(again)).toMatchObject({ spend });
    // The quick test's request count is kept the same way, and held to 1–10.
    const counted = await dataOf<{ revision: number }>(await f.request('/settings', { method: 'PUT', body: JSON.stringify({ ...values, revision: saved.revision + 1, quickTestRequests: 5 }) }));
    const kept = await f.request('/settings', { method: 'PUT', body: JSON.stringify({ ...values, revision: counted.revision }) });
    expect(await dataOf(kept)).toMatchObject({ spend, quickTestRequests: 5 });
    expect((await f.request('/settings', { method: 'PUT', body: JSON.stringify({ ...values, revision: counted.revision + 1, quickTestRequests: 11 }) })).status).toBe(400);
    // A test above $5 is refused by the settings form too.
    const tooMuch = await f.request('/settings', { method: 'PUT', body: JSON.stringify({ ...values, revision: counted.revision + 1, spend: { ...spend, perTestUsd: 6 } }) });
    expect(tooMuch.status).toBe(400);
  }, 20_000);
});

describe('live mode shows your own Sub2API', () => {
  it('names the address from SUB2API_BASE_URL on its page, with no made-up version', async () => {
    const f = await server('live', false);
    const own = await dataOf<{ baseUrl: string; version: string | null }>(await f.request('/own'));
    expect(own.baseUrl).toBe(new URL(config.sub2apiBaseUrl).origin);
    expect(own.version).toBeNull();
  }, 20_000);
});

describe('live mode with ENABLE_UPSTREAM_WRITES=true (Stage 3)', () => {
  /** Stub handlers that send each own op through the request's wire (app.ts adminWrite), so what reaches your Sub2API shows. */
  const handlers = (): HandlerRegistry => {
    const own: OpHandler<Op> = {
      check: async (op, ctx) => { if (op.kind === 'own.updateAccount') await ctx.own.request('GET', `admin/accounts/${ctx.resolve(op.accountId)}`); return 'send'; },
      send: async (op, ctx) => {
        if (op.kind !== 'own.updateAccount' || op.field !== 'base_url') throw new Error('Only address switches in this test.');
        await ctx.own.request('POST', 'admin/accounts/bulk-update', { account_ids: [Number(ctx.resolve(op.accountId))], credentials: { base_url: op.after } });
        return { state: 'done', before: op.before, after: op.after };
      },
      readBack: async () => ({ state: 'unknown', message: 'Not known.' }),
      inverse: () => [],
    };
    return Object.fromEntries(['own.createAccount', 'own.setSchedulable', 'own.updateAccount', 'own.setGroupRouting', 'own.deleteAccount', 'provider.createKey', 'provider.checkKey', 'provider.deleteKey', 'provider.sendTests', 'provider.readTestLogs'].map(kind => [kind, own])) as unknown as HandlerRegistry;
  };

  it('applies a previewed change through the requesting administrator’s own session, once, and logs it', async () => {
    const f = await server('live', true, { handlers });
    expect(await dataOf(await f.request('/meta'))).toEqual(metaOf('live', true));
    expect((await f.request('/own/refresh', { method: 'POST' })).status).toBe(200);
    // A provider whose listed addresses include the sample account 102's, so the account is matched by its address.
    const created = await f.request('', { method: 'POST', body: JSON.stringify({ ...provider, name: 'Harbor', baseUrl: 'https://api.harbor-relay.example', routes: [{ url: 'https://hk.harbor-relay.example', label: 'hk' }] }) });
    expect(created.status).toBe(201);
    const { id } = await dataOf<{ id: string }>(created);
    await vi.waitFor(async () => expect((await dataOf(await f.request(`/${id}`))).upstream.lastSync.status).toBe('ok'), { timeout: 10_000 });

    const request = { kind: 'accounts_route', accountIds: ['102'], url: 'https://hk.harbor-relay.example' };
    const plan = await dataOf<{ hash: string; blocked: string | null }>(await f.request('/own/plan', { method: 'POST', body: JSON.stringify(request) }));
    expect(plan.blocked).toBeNull();
    // A body without the preview's hash is refused in live mode.
    const bare = await f.request('/own/apply', { method: 'POST', body: JSON.stringify(request) });
    expect(bare.status).toBe(400);
    const before = f.sub2api.length;
    const applied = await f.request('/own/apply', { method: 'POST', as: 'admin-two', body: JSON.stringify({ request, planHash: plan.hash, clientToken: 'admin-two-click-0001' }) });
    expect(applied.status).toBe(201);
    const change = await dataOf<{ id: string }>(applied);
    expect(change).toMatchObject({ state: 'applied', kind: 'accounts_route', adminName: 'Administrator' });
    const writes = f.sub2api.slice(before).filter(call => call.method !== 'GET');
    expect(writes).toEqual([{ method: 'POST', path: 'admin/accounts/bulk-update', authorization: 'Bearer admin-two' }]);
    // The same click again starts nothing; the console finds the change by its token.
    const again = await f.request('/own/apply', { method: 'POST', as: 'admin-two', body: JSON.stringify({ request, planHash: plan.hash, clientToken: 'admin-two-click-0001' }) });
    expect((await dataOf(again)).id).toBe(change.id);
    expect(f.sub2api.slice(before).filter(call => call.method !== 'GET')).toHaveLength(1);
    const found = await f.request('/own/log?client=admin-two-click-0001', { as: 'admin-two' });
    expect((await dataOf(found)).id).toBe(change.id);
    expect((await f.request('/own/log?client=a-click-never-sent-01', { as: 'admin-two' })).status).toBe(404);
  }, 30_000);

  it('answers 403 for a kind UPSTREAMS_WRITE_KINDS leaves out, after reading the body and before reading anything else', async () => {
    const f = await server('live', true, { handlers }, { writeKinds: ['price_test'] });
    expect((await dataOf(await f.request('/meta'))).writeKinds).toEqual(['price_test']);
    const before = f.sub2api.length;
    const response = await f.request('/own/apply', { method: 'POST', body: JSON.stringify({ request: { kind: 'accounts_route', accountIds: ['102'], url: 'https://hk.harbor-relay.example' }, planHash: 'a'.repeat(64), clientToken: 'a-click-token-0002' }) });
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toMatchObject({ code: 'UPSTREAM_WRITE_KIND_OFF' });
    // Nothing was read from your Sub2API for it (only who is signed in).
    expect(f.sub2api.slice(before).filter(call => !call.path.startsWith('user/profile'))).toEqual([]);
  }, 30_000);
});
