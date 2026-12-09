import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCapabilities, Sub2ApiClient } from '@kineticrouter/sub2api-client';
import type { AppliedChange, ChangePlan, ProbePlan, ProbeResult, ProbeRunPlan, UndoPlan } from '@kineticrouter/portal-contract/upstreams';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { createSession } from '../apps/bff/src/session-store';
import { FakePanels } from '../apps/bff/src/upstreams/fixtures/fake-panels';
import { FakeSub2Api } from '../apps/bff/src/upstreams/fixtures/fake-sub2api';
import { DemoPanels } from '../apps/bff/src/upstreams/fixtures/panels';
import { DemoOwnGateway, GROUP_CHECK_PATH } from '../apps/bff/src/upstreams/own-gateway';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';

/**
 * Stage 3 end to end (design 14, T6): the demo composition of index.ts with
 * the real executor, change service and handlers (own-writer.ts,
 * panel-keys.ts, probe-live.ts) on the wire-level fakes (FakeSub2Api,
 * FakePanels) and the memory store, driven only through the BFF's HTTP
 * routes as the console drives them: preview, apply with the preview's hash
 * and a click's token, the log, Check again, Undo and Clean up. The fakes are
 * handed in only to inject faults and to look at what they hold. Nothing here
 * reaches a network.
 */

vi.mock('@hono/node-server/conninfo', () => ({ getConnInfo: () => ({ remote: { address: '127.0.0.1' } }) }));

const base = '/portal/v1/admin/upstreams';
const profile = { id: '42', role: 'admin', status: 'active', username: 'Administrator', email: 'admin@example.test', avatarUrl: null, balance: '0', concurrency: 1 };

const instances: Array<ReturnType<typeof createApp>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const instance of instances.splice(0)) {
    await Promise.all([instance.store.close(), instance.analytics.close(), instance.websiteSettings.close(), instance.playgroundSettings.close(), instance.conversations.close(), instance.authFlows.close(), instance.upstreams.close()]);
  }
});

type Failure = { code: string; message: string; details?: Record<string, unknown> };

/** A demo BFF whose sample Sub2API and sample panels the test can see into. `runMode`: your Sub2API's. */
async function demo(options: { runMode?: 'standard' | 'simple' } = {}) {
  // Your Sub2API's clock moves only when the test says so (an account that appears late); everything else runs on real time.
  let clock = Date.now();
  const fake = new FakeSub2Api({ now: () => clock, ...(options.runMode ? { runMode: options.runMode } : {}) });
  const gateway = new DemoOwnGateway(fake);
  const samples = new DemoPanels();
  const panels = new FakePanels({ demo: samples, firstByteMs: () => 0, wait: async () => undefined });
  // Only who is signed in is ever asked of the real client; anything else would be a request to your Sub2API outside the fake.
  const outside: string[] = [];
  const client = new Sub2ApiClient('https://account.test/api/v1', async input => {
    const path = new URL(String(input)).pathname.replace('/api/v1/', '');
    if (path !== 'user/profile') outside.push(path);
    return new Response(JSON.stringify({ code: 0, data: profile }), { headers: { 'content-type': 'application/json' } });
  });
  const instance = createApp(undefined, {
    client, analyticsEnabled: false,
    upstreams: {
      enabled: true, mode: 'demo', writes: false, instant: true,
      parts: { transport: new FixtureTransport(() => 0, samples), ownWire: () => fake, gateway: () => gateway, panels },
    },
  });
  instances.push(instance);
  const session = createSession({
    user: profile,
    tokens: { accessToken: 'admin-token', refreshToken: 'admin-refresh', expiresAt: Date.now() + 3_600_000 },
    capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
  });
  await instance.store.set(session);
  const headers = { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' };
  const call = (path: string, method = 'GET', body?: unknown) => instance.app.request(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const ok = async <T>(path: string, method = 'GET', body?: unknown, status = 200): Promise<T> => {
    const response = await call(path, method, body);
    const payload = await response.json() as { data: T; error?: Failure };
    expect(response.status, `${method} ${path}: ${JSON.stringify(payload.error ?? null)}`).toBe(status);
    return payload.data;
  };
  const failure = async (path: string, method: string, body: unknown, status: number): Promise<Failure> => {
    const response = await call(path, method, body);
    const payload = await response.json() as { error: Failure };
    expect(response.status, `${method} ${path}: ${JSON.stringify(payload.error)}`).toBe(status);
    return payload.error;
  };
  let clicks = 0;
  const click = () => `e2e-click-${String(++clicks).padStart(10, '0')}`;
  /** Previews a change, then applies exactly what the preview showed. */
  const apply = async (request: Record<string, unknown>) => {
    const plan = await ok<ChangePlan>('/own/plan', 'POST', request);
    expect(plan.blocked, JSON.stringify(plan.blocked)).toBeNull();
    return ok<AppliedChange>('/own/apply', 'POST', { request, planHash: plan.hash, clientToken: click() }, 201);
  };
  /** Previews an undo or clean-up, then sends exactly what it showed. */
  const undo = async (id: string, label: 'Undo' | 'Clean up' = 'Undo') => {
    const plan = await ok<UndoPlan>(`/own/log/${id}/undo/plan`, 'POST');
    expect(plan).toMatchObject({ label, blocked: null, refused: [] });
    return ok<AppliedChange>(`/own/log/${id}/undo`, 'POST', { planHash: plan.hash, clientToken: click() });
  };
  const log = () => ok<AppliedChange[]>('/own/log');
  const entry = async (id: string) => (await log()).find(item => item.id === id)!;
  return { fake, panels, outside, call, ok, failure, click, apply, undo, log, entry, tick: (ms: number) => { clock += ms; } };
}

/** No key, sealed or in the clear, in what the BFF answered. */
const noKey = (value: unknown) => expect(JSON.stringify(value)).not.toMatch(/sk-[A-Za-z0-9]{16,}|k1\.[A-Za-z0-9_-]{20,}/);

describe('Stage 3 end to end, on the demo composition over HTTP', () => {
  it('applies, logs and undoes each kind: an address switch, on/backup/off, a set-up, and a price test', async () => {
    const f = await demo();

    // 1. Address switch: one bulk-update with one id and one credential key.
    const was = (f.fake.account(102)!.credentials as { base_url: string }).base_url;
    const moved = await f.apply({ kind: 'accounts_route', accountIds: ['102'], url: 'https://hk.harbor-relay.example' });
    expect(moved).toMatchObject({ kind: 'accounts_route', state: 'applied', actions: expect.objectContaining({ undo: true }), request: { kind: 'accounts_route', accountIds: ['102'] } });
    expect(f.fake.account(102)!.credentials).toMatchObject({ base_url: 'https://hk.harbor-relay.example' });
    const bulk = f.fake.requests.filter(request => request.path === 'admin/accounts/bulk-update');
    expect(bulk.map(request => request.body)).toEqual([{ account_ids: [102], credentials: { base_url: 'https://hk.harbor-relay.example' } }]);
    expect((await f.undo(moved.id)).state).toBe('undone');
    expect(f.fake.account(102)!.credentials).toMatchObject({ base_url: was });

    // 2. On / backup / off: one routing write in a Claude group, ids as integers.
    const on = await f.apply({ kind: 'model_routing', groupId: '11', model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }] });
    expect(on.state).toBe('applied');
    expect(f.fake.group(11)).toMatchObject({ model_routing: { 'claude-sonnet-5-5': [101] }, model_routing_enabled: true });
    expect((await f.undo(on.id)).state).toBe('undone');
    expect(f.fake.group(11)!.model_routing).toEqual({});

    // 3. Set-up: key, check, account born expired and paused, routing, expiry cleared, switched on last.
    const setup = await f.apply({ kind: 'setup', upstreamId: 'lumen-api', group: 'svip', groupId: '12', models: ['claude-sonnet-5-5'], start: 'main' });
    expect(setup.state).toBe('applied');
    expect(setup.steps.map(step => step.state)).toEqual(['done', 'done', 'done', 'done', 'done', 'done', 'done']);
    expect(setup.steps[2]!.message).toMatch(/read back: in claude-max, expired, paused/);
    expect(setup.steps[6]!.message).toMatch(/read back: in claude-max, schedulable, no expiry/);
    const created = f.fake.requests.find(request => request.method === 'POST' && request.path === 'admin/accounts')!;
    expect(created.body).toMatchObject({ type: 'apikey', group_ids: [12], expires_at: 1, auto_pause_on_expired: true, upstream_billing_group_sync_enabled: false });
    expect(created.headers?.['Idempotency-Key'] ?? created.headers?.['idempotency-key']).toMatch(/^kr-[a-z0-9]{10}-s2$/);
    const accountId = String((f.fake.requests.find(request => /^admin\/accounts\/\d+\/schedulable$/.test(request.path))!.path.split('/')[2]));
    expect(f.fake.account(accountId)).toMatchObject({ schedulable: true, group_ids: [12] });
    expect(f.fake.hasKey(accountId)).toBe(true);
    expect(f.panels.keysOf('lumen-api').filter(key => !key.deleted)).toHaveLength(1);
    noKey(setup);
    noKey(await f.log());
    expect((await f.undo(setup.id)).state).toBe('undone');
    expect(f.fake.account(accountId)).toBeUndefined();
    expect(f.panels.keysOf('lumen-api').filter(key => !key.deleted)).toEqual([]);

    // 4. Price test: a temporary key with a cap, the requests, one log read, the key deleted; logged as paid, with nothing to undo.
    const candidates = await f.ok<ProbePlan>('/orbit-gate/probe');
    const items = candidates.candidates.filter(item => item.reason === 'missing').slice(0, 1).map(({ group, model }) => ({ group, model }));
    const preview = await f.ok<ProbeRunPlan>('/orbit-gate/probe/plan', 'POST', { items, maxSpendUsd: 0.5 });
    expect(preview.blocked).toBeNull();
    const result = await f.ok<ProbeResult>('/orbit-gate/probe', 'POST', { items, maxSpendUsd: 0.5, planHash: preview.hash, clientToken: f.click() });
    expect(result).toMatchObject({ leftover: [], keys: { deleted: true }, items: [expect.objectContaining({ ok: true })] });
    expect(f.panels.keysOf('orbit-gate').every(key => key.deleted)).toBe(true);
    const test = await f.entry(result.changeId!);
    expect(test).toMatchObject({ kind: 'price_test', state: 'final', undo: { possible: false }, actions: expect.objectContaining({ undo: false, cleanUp: false }) });
    expect((await f.call(`/own/log/${test.id}/undo/plan`, 'POST')).status).toBe(200);
    const nothing = await f.ok<UndoPlan>(`/own/log/${test.id}/undo/plan`, 'POST');
    expect(nothing.blocked?.reason).toMatch(/already paid for/);

    // Newest first, after the demo's sample entry; nothing went to a real Sub2API.
    expect((await f.log()).map(item => item.kind)).toEqual(['price_test', 'setup', 'model_routing', 'accounts_route', 'accounts_route']);
    expect(f.outside).toEqual([]);
  }, 30_000);

  // The sample data's Claude groups get at most two of their models from one provider group, so two keys here; plan.ts's tests cover three.
  it('sets up several models in a Claude group in one routing write, undoes every key, and keeps the provider until then', async () => {
    const f = await demo();
    const margins = await f.ok<{ groups: Array<{ group: { id: string; name: string }; rows: Array<{ model: string; options: Array<{ upstreamId: string; group: string }> }> }> }>('/margins');
    const claudeMax = margins.groups.find(group => group.group.name === 'claude-max')!;
    const models = claudeMax.rows.filter(row => row.options.some(option => option.upstreamId === 'lumen-api' && option.group === 'svip')).map(row => row.model);
    expect(models.length).toBeGreaterThanOrEqual(2);
    const before = structuredClone(f.fake.group(12)!.model_routing);

    const setup = await f.apply({ kind: 'setup', upstreamId: 'lumen-api', group: 'svip', groupId: claudeMax.group.id, models, start: 'main' });
    expect(setup.state).toBe('applied');
    const routingWrites = f.fake.requests.filter(request => request.method === 'PUT' && request.path === 'admin/groups/12');
    expect(routingWrites).toHaveLength(1);
    const sent = routingWrites[0]!.body as { model_routing: Record<string, number[]>; model_routing_enabled: boolean };
    expect(Object.keys(sent)).toEqual(['model_routing', 'model_routing_enabled']);
    const newId = Number(Object.values(sent.model_routing)[0]![0]);
    expect(sent.model_routing).toEqual(Object.fromEntries(models.map(model => [model, [newId]])));
    expect(f.fake.group(12)!.model_routing).toEqual(sent.model_routing);

    // Something made there is still in use: the provider cannot be deleted yet.
    const inUse = await f.failure('/lumen-api', 'DELETE', undefined, 409);
    expect(inUse.code).toBe('PROVIDER_IN_USE');
    const items = inUse.details!.items as Array<{ kind: string; id: string }>;
    expect(items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'account' }), expect.objectContaining({ kind: 'change', id: setup.id })]));

    const undone = await f.undo(setup.id);
    expect(undone.state).toBe('undone');
    expect(f.fake.requests.filter(request => request.method === 'PUT' && request.path === 'admin/groups/12')).toHaveLength(2);
    expect(f.fake.group(12)!.model_routing).toEqual(before);
    expect(f.fake.account(newId)).toBeUndefined();
    // The demo's sample entry (an address switch of a Lumen account) can still be undone, so it still holds the provider.
    const left = await f.failure('/lumen-api', 'DELETE', undefined, 409);
    expect((left.details!.items as Array<{ kind: string }>).map(item => item.kind)).toEqual(['change']);
    const sample = (await f.log()).find(item => item.kind === 'accounts_route')!;
    expect((await f.undo(sample.id)).state).toBe('undone');
    expect(await f.ok('/lumen-api', 'DELETE')).toEqual({ deleted: true });
  }, 30_000);

  it('finds an account that appears after a timed-out create: unknown, then Check again, then Clean up', async () => {
    const f = await demo();
    // Step 3 (the account create) is written, but its reply never comes and the account shows in reads only 30 s later.
    f.fake.failNext({ method: 'POST', path: 'admin/accounts', as: 'timeout', applied: true, appearAfterMs: 30_000 });
    const change = await f.apply({ kind: 'setup', upstreamId: 'lumen-api', group: 'svip', groupId: '12', models: ['claude-sonnet-5-5'], start: 'main' });
    expect(change.state).toBe('unknown');
    expect(change.steps.map(step => step.state)).toEqual(['done', 'done', 'unknown', 'planned', 'planned', 'planned', 'planned']);
    expect(change.actions).toMatchObject({ check: true, undo: false });
    // Nothing after it was sent.
    expect(f.fake.requests.filter(request => request.method !== 'GET' && request.path !== 'admin/accounts' && request.path !== GROUP_CHECK_PATH)).toEqual([]);

    // Not there yet: Check again leaves it unknown.
    const early = await f.ok<AppliedChange>(`/own/log/${change.id}/check`, 'POST', { clientToken: f.click() });
    expect(early.steps[2]!.state).toBe('unknown');

    // Once it shows, Check again finds it by its exact name: the change stopped part-way, with what it made.
    f.tick(31_000);
    const checked = await f.ok<AppliedChange>(`/own/log/${change.id}/check`, 'POST', { clientToken: f.click() });
    expect(checked.state).toBe('stopped');
    expect(checked.steps[2]!.state).toBe('done');
    expect(checked.actions).toMatchObject({ retry: true, cleanUp: true });
    const account = (await f.ok<{ accounts: Array<{ id: string; name: string }> }>('/own')).accounts.find(item => item.name.startsWith('lumen-api-svip-claude-max-'))!;
    expect(f.fake.account(account.id)).toMatchObject({ schedulable: true, expires_at: expect.any(Number) });

    // Clean up deletes what it made: the account (paused first), then the key.
    const cleaned = await f.undo(change.id, 'Clean up');
    expect(cleaned.state).toBe('undone');
    expect(cleaned.undoRun!.map(step => step.call)).toEqual([
      `POST /api/v1/admin/accounts/${account.id}/schedulable`, `DELETE /api/v1/admin/accounts/${account.id}`, expect.stringMatching(/^DELETE \/api\/token\/\d+$/),
    ]);
    expect(f.fake.account(account.id)).toBeUndefined();
    expect(f.panels.keysOf('lumen-api').filter(key => !key.deleted)).toEqual([]);
  }, 30_000);

  it('lists a temporary key whose delete failed as left over, and Clean up deletes it', async () => {
    const f = await demo();
    const candidates = await f.ok<ProbePlan>('/orbit-gate/probe');
    const items = candidates.candidates.filter(item => item.reason === 'missing').slice(0, 1).map(({ group, model }) => ({ group, model }));
    const preview = await f.ok<ProbeRunPlan>('/orbit-gate/probe/plan', 'POST', { items, maxSpendUsd: 0.5 });
    f.panels.failNext({ upstreamId: 'orbit-gate', method: 'DELETE', path: /^\/api\/token\/\d+$/, as: '500', applied: false });
    const result = await f.ok<ProbeResult>('/orbit-gate/probe', 'POST', { items, maxSpendUsd: 0.5, planHash: preview.hash, clientToken: f.click() });
    expect(result.leftover).toEqual([expect.objectContaining({ name: expect.stringMatching(/^kr-pt-[a-z0-9]{10}-1$/) })]);
    expect(f.panels.keysOf('orbit-gate').filter(key => !key.deleted)).toHaveLength(1);
    const test = await f.entry(result.changeId!);
    expect(test).toMatchObject({ state: 'final', actions: expect.objectContaining({ cleanUp: true }), leftover: [expect.objectContaining({ upstreamId: 'orbit-gate' })] });

    const cleaned = await f.undo(test.id, 'Clean up');
    expect(cleaned.state).toBe('undone');
    expect(cleaned.undoRun!.map(step => step.call)).toEqual([expect.stringMatching(/^DELETE \/api\/token\/\d+$/)]);
    expect(f.panels.keysOf('orbit-gate').every(key => key.deleted)).toBe(true);
    expect((await f.entry(test.id)).leftover).toEqual([]);
  }, 30_000);

  it('in simple mode refuses a set-up but allows an address switch', async () => {
    const f = await demo({ runMode: 'simple' });
    const setup = await f.ok<ChangePlan>('/own/plan', 'POST', { kind: 'setup', upstreamId: 'lumen-api', group: 'svip', groupId: '12', models: ['claude-sonnet-5-5'], start: 'main' });
    expect(setup.blocked).toMatch(/simple mode/);
    const refused = await f.failure('/own/apply', 'POST', { request: { kind: 'setup', upstreamId: 'lumen-api', group: 'svip', groupId: '12', models: ['claude-sonnet-5-5'], start: 'main' }, planHash: setup.hash, clientToken: f.click() }, 400);
    expect(refused.code).toBe('CHANGE_BLOCKED');
    expect(f.fake.requests.filter(request => request.method !== 'GET' && request.path !== GROUP_CHECK_PATH)).toEqual([]);
    expect(f.panels.keysOf('lumen-api')).toEqual([]);

    const moved = await f.apply({ kind: 'accounts_route', accountIds: ['102'], url: 'https://hk.harbor-relay.example' });
    expect(moved.state).toBe('applied');
    expect(f.fake.account(102)!.credentials).toMatchObject({ base_url: 'https://hk.harbor-relay.example' });
  }, 30_000);
});
