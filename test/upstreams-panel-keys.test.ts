import { describe, expect, it } from 'vitest';
import type { Platform } from '@kineticrouter/portal-contract/upstreams';
import { FakePanels } from '../apps/bff/src/upstreams/fixtures/fake-panels';
import { PANEL_LIMIT_WAITS_MS, STOP, createExecutor, latestSteps, type RunWires } from '../apps/bff/src/upstreams/executor';
import { MemoryUpstreamStore, type ChangeRecord } from '../apps/bff/src/upstreams/store';
import {
  AllowList, isRef, newChangeId, refTo, testKeyNameFor, keyNameFor, idempotencyKeyFor,
  type HandlerRegistry, type KeyBox, type Op, type OpHandler, type OpOutcome, type ProviderCreateKeyOp, type RunContext, type StepRecord,
} from '../apps/bff/src/upstreams/ops';
import { createPanelKeyHandlers, createdKeyOf, outcomeOfFailure, readKey, type PanelKeyHandlers } from '../apps/bff/src/upstreams/panel-keys';
import { planSpeedTest, TestRuns, type TestRunContext } from '../apps/bff/src/upstreams/probe-live';
import { createKeyBox } from '../apps/bff/src/upstreams/secrets';
import { WireError } from '../apps/bff/src/upstreams/ops';
import { UpstreamsError } from '../apps/bff/src/upstreams/errors';
import { DEFAULT_SPEND_LIMITS } from '@kineticrouter/portal-contract/upstreams';

/*
 * Keys on provider panels (design 4.2-4.4, 4.6, 7.4): the key handlers of
 * panel-keys.ts on the sample panels of fixtures/fake-panels.ts. Nothing
 * here reaches a network. A small loop stands in for the executor (T2):
 * check, send, read back an unknown outcome, stop at the first step that is
 * not done, and still run the `always` steps.
 */

const T0 = Date.UTC(2026, 11, 4, 9, 0, 0);
const CHANGE = 'abcde12345';
const S2 = 'https://api.s2.example', NA = 'https://na.example', OA = 'https://oa.example', OWN = 'https://own.example';
const ADDRESSES: Record<string, string[]> = { s2: [S2, 'https://cf.s2.example'], na: [NA], oa: [OA] };

function world(platforms: Record<string, Platform> = { s2: 'sub2api', na: 'newapi', oa: 'oneapi' }) {
  const clock = { now: T0 };
  const panels = new FakePanels({ now: () => clock.now, platforms });
  const keys = createKeyBox({ mode: 'demo' });
  const tests = new TestRuns();
  const handlers = createPanelKeyHandlers({ originsOf: async id => ({ provider: ADDRESSES[id] ?? [], own: OWN }), tests });
  return { clock, panels, keys, tests, handlers };
}

type World = ReturnType<typeof world>;

/** A stand-in for the executor: every step's stored record, and the sealed keys kept beside them. */
async function run(w: World, ops: Op[], changeId = CHANGE, handlers: Partial<HandlerRegistry> = w.handlers) {
  const steps: StepRecord[] = [];
  const sealed = new Map<number, string>();
  const outcomes: OpOutcome[] = [];
  let stopped = false;
  for (const [position, op] of ops.entries()) {
    const at = new Date(w.clock.now).toISOString();
    if (stopped && !op.always) { steps.push({ position, op, state: 'planned', updatedAt: at }); continue; }
    const handler = handlers[op.kind] as unknown as OpHandler<Op>;
    const ctx = context(w, steps, sealed, changeId, position);
    const check = await handler.check(op, ctx);
    if (Array.isArray(check)) { steps.push({ position, op, state: 'failed', definite: true, difference: check, updatedAt: at }); stopped = true; continue; }
    if (check === 'already') { steps.push({ position, op, state: 'done', note: 'already so: nothing sent', updatedAt: at }); continue; }
    const sentAt = w.clock.now;
    let outcome = await handler.send(op, ctx);
    if (outcome.state === 'unknown') outcome = await handler.readBack(op, ctx, sentAt);
    outcomes.push(outcome);
    const sealedKey = (outcome as { sealedKey?: string }).sealedKey;
    if (sealedKey) sealed.set(position, sealedKey);
    steps.push(stepOf(position, op, outcome, at, sentAt));
    if (outcome.state !== 'done') stopped = true;
  }
  return { steps, sealed, outcomes };
}

function stepOf(position: number, op: Op, outcome: OpOutcome, at: string, sentAt: number): StepRecord {
  const base = { position, op, updatedAt: at, sentAt: new Date(sentAt).toISOString() };
  if (outcome.state === 'done') return { ...base, state: 'done', ...(outcome.result ? { result: outcome.result } : {}), ...(outcome.note ? { note: outcome.note } : {}) };
  if (outcome.state === 'failed') return { ...base, state: 'failed', message: outcome.message, definite: outcome.definite, ...(outcome.notSent ? { notSent: true } : {}), ...(outcome.difference ? { difference: outcome.difference } : {}) };
  return { ...base, state: 'unknown', message: outcome.message, ...(outcome.foundId ? { foundId: outcome.foundId } : {}) };
}

function context(w: World, steps: StepRecord[], sealed: Map<number, string>, changeId: string, position: number): RunContext {
  return {
    changeId, runId: 'run-1', position,
    resolve: id => {
      if (!isRef(id)) return id;
      const step = steps.find(item => item.position === id.step);
      const value = step?.result?.id ?? step?.foundId;
      if (!value) throw new Error('That step made nothing.');
      return value;
    },
    own: { request: async () => { throw new Error('No Sub2API wire in these tests.'); } },
    panel: id => w.panels.panel(id),
    keys: w.keys as KeyBox,
    sealedKey: async ref => sealed.get(ref.step),
    allow: new AllowList(),
    draining: () => false,
    deadline: Number.POSITIVE_INFINITY,
    now: () => w.clock.now,
    wait: async ms => { w.clock.now += ms; },
  };
}

const ctxFor = (w: World, position = 0, changeId = CHANGE) => context(w, [], new Map(), changeId, position);

function setupKey(upstreamId: string, platform: Platform, group: string | null, extra: Partial<ProviderCreateKeyOp> = {}): ProviderCreateKeyOp {
  return {
    kind: 'provider.createKey', upstreamId, upstreamName: upstreamId.toUpperCase(), platform, providerGroup: platform === 'oneapi' ? null : group,
    name: keyNameFor('kr-trial'), purpose: 'setup', quota: 'none', expiry: 'never', idempotencyKey: platform === 'sub2api' ? idempotencyKeyFor(0) : null, ...extra,
  };
}

const checkOf = (create: ProviderCreateKeyOp, extra: Partial<Extract<Op, { kind: 'provider.checkKey' }>> = {}): Op => ({
  kind: 'provider.checkKey', upstreamId: create.upstreamId, upstreamName: create.upstreamName, platform: create.platform, key: refTo(0), name: create.name,
  providerGroup: create.providerGroup, billing: create.platform === 'sub2api', capped: create.quota !== 'none', ...extra,
});
const deleteOf = (create: ProviderCreateKeyOp, keyId: string | ReturnType<typeof refTo> = refTo(0), name = create.name): Op => ({
  kind: 'provider.deleteKey', upstreamId: create.upstreamId, upstreamName: create.upstreamName, platform: create.platform, keyId, name,
});

const NAME = `kr-kr-trial-${CHANGE}`;

describe('Sub2API panel keys', () => {
  it('reads the group id, sends it as a JSON integer with the Idempotency-Key, and seals the key with its origins at once', async () => {
    const w = world();
    const create = setupKey('s2', 'sub2api', 'pro');
    const { steps, outcomes, sealed } = await run(w, [create, checkOf(create)]);
    expect(steps.map(step => step.state)).toEqual(['done', 'done']);
    const post = w.panels.requests.find(request => request.method === 'POST' && request.path === '/api/v1/keys')!;
    expect(post.body).toEqual({ name: NAME, group_id: 2 });
    expect(typeof (post.body as { group_id: unknown }).group_id).toBe('number');
    expect(post.headers['idempotency-key']).toBe(`kr-${CHANGE}-s0`);
    // Read first: the group by name, and no key already named so.
    expect(w.panels.requests.slice(0, 2).map(request => `${request.method} ${request.path.split('?')[0]}`)).toEqual(['GET /api/v1/groups/available', 'GET /api/v1/keys']);
    const made = w.panels.keysOf('s2')[0]!;
    // The step keeps the id, the name and 4 characters; never the key.
    expect(steps[0]!.result).toEqual({ id: String(made.id), name: NAME, hint: made.key.slice(-4) });
    expect(JSON.stringify(steps)).not.toContain(made.key);
    expect(JSON.stringify(w.panels.requests)).not.toContain(made.key);
    const created = createdKeyOf(outcomes[0]!)!;
    expect(created).toMatchObject({ keyId: String(made.id), keyName: NAME, providerGroup: 'pro', platform: 'sub2api', purpose: 'setup', origins: [S2, 'https://cf.s2.example', OWN] });
    expect(outcomes[0]).toMatchObject({ sealedKey: created.sealed, origins: created.origins });
    // Sealed for this provider and the origins of that moment: opened for one of them only.
    expect(w.keys.open(sealed.get(0)!, { providerId: 's2', origin: OWN }).key).toBe(made.key);
    expect(() => w.keys.open(sealed.get(0)!, { providerId: 's2', origin: 'https://new.s2.example' })).toThrow(expect.objectContaining({ code: 'KEY_ADDRESS_REFUSED' }));
    expect(() => w.keys.open(sealed.get(0)!, { providerId: 'na', origin: S2 })).toThrow(expect.objectContaining({ code: 'KEY_UNREADABLE' }));
    // The check: the group id, then the billing check with the key, at the preferred address.
    expect(steps[1]!.note).toBe('Read back: in pro (id 2); billing check: pro ×0.5.');
    const billing = w.panels.requests.find(request => request.path.startsWith('/v1/sub2api/billing'))!;
    expect(billing).toMatchObject({ method: 'GET', path: '/v1/sub2api/billing?include=group', headers: { authorization: 'Bearer …', 'accept-language': 'en' } });
  });

  it('the sample panel refuses a string id like Go does, which is a definite refusal', async () => {
    const w = world();
    const wire = w.panels.panel('s2');
    await expect(wire.request('POST', '/api/v1/keys', { name: 'x', group_id: '2' })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Invalid request') });
    const outcome = outcomeOfFailure(await wire.request('POST', '/api/v1/keys', { name: 'x', group_id: '2' }).catch(error => error));
    expect(outcome).toMatchObject({ state: 'failed', definite: true });
    expect(w.panels.keysOf('s2')).toHaveLength(0);
  });

  it('the sample panel reads a quota of 0, or one that rounds to 0, as unlimited (C28)', async () => {
    const w = world();
    const wire = w.panels.panel('s2');
    const tiny = await wire.request('POST', '/api/v1/keys', { name: 'kr-tiny', group_id: 2, quota: 0.000_000_001 }) as { quota: number };
    expect(tiny.quota).toBe(0);
    const keyed = await wire.request('POST', '/api/v1/keys', { name: 'kr-open', group_id: 2 }) as { id: number; key: string };
    const read = await wire.request('GET', `/api/v1/keys/${keyed.id}`) as { quota: number; status: string };
    expect(read).toMatchObject({ quota: 0, status: 'active' });
    // Uncapped: requests keep being let in whatever they cost.
    for (let index = 0; index < 3; index++) {
      const reply = await wire.withKey({ url: `${S2}/v1/messages`, origins: [S2], key: keyed.key, method: 'POST', body: { model: 'claude-sonnet-5-5', max_tokens: 4000, messages: [] } });
      expect(reply.status).toBe(200);
    }
  });

  it('stops before any write when the group is no longer offered', async () => {
    const w = world();
    const create = setupKey('s2', 'sub2api', 'vanished');
    const { steps } = await run(w, [create, checkOf(create)]);
    expect(steps[0]).toMatchObject({ state: 'failed', notSent: true, definite: true, difference: [{ field: 'offered', now: 'not offered' }] });
    expect(steps[1]!.state).toBe('planned');
    expect(w.panels.requests.some(request => request.method === 'POST')).toBe(false);
  });

  it('a lost reply is read back by name: not found yet is unknown, until 60 s after sending; a key that appears later is adopted', async () => {
    const w = world();
    const create = setupKey('s2', 'sub2api', 'pro');
    w.panels.failNext({ upstreamId: 's2', method: 'POST', path: '/api/v1/keys', as: 'timeout', applied: true, appearAfterMs: 30_000 });
    const ctx = ctxFor(w);
    const handler = w.handlers['provider.createKey'];
    expect(await handler.send(create, ctx)).toMatchObject({ state: 'unknown' });
    const sentAt = w.clock.now;
    expect(await handler.readBack(create, ctx, sentAt)).toMatchObject({ state: 'unknown', message: expect.stringContaining('Check again') });
    w.clock.now += 31_000;
    const found = await handler.readBack(create, ctx, sentAt);
    expect(found).toMatchObject({ state: 'done', result: { id: String(w.panels.keysOf('s2')[0]!.id), name: NAME } });
    expect(createdKeyOf(found)?.sealed).toMatch(/^k1\./);
    expect(w.panels.keysOf('s2').filter(key => !key.deleted)).toHaveLength(1);
  });

  it('a create that never happened is concluded failed only 60 s after sending', async () => {
    const w = world();
    const create = setupKey('s2', 'sub2api', 'pro');
    w.panels.failNext({ upstreamId: 's2', method: 'POST', path: '/api/v1/keys', as: '500', applied: false });
    const ctx = ctxFor(w);
    const handler = w.handlers['provider.createKey'];
    expect(await handler.send(create, ctx)).toMatchObject({ state: 'unknown' });
    const sentAt = w.clock.now;
    expect((await handler.readBack(create, ctx, sentAt)).state).toBe('unknown');
    w.clock.now += 60_000;
    expect(await handler.readBack(create, ctx, sentAt)).toMatchObject({ state: 'failed', definite: false, message: expect.stringContaining('it was not made') });
  });

  it('a key found by name that fails a check is unknown, with its id for Clean up; two are unknown too', async () => {
    const w = world();
    const create = setupKey('s2', 'sub2api', 'pro');
    // A key with this name in another group.
    await w.panels.panel('s2').request('POST', '/api/v1/keys', { name: NAME, group_id: 1 });
    const found = await w.handlers['provider.createKey'].send(create, ctxFor(w));
    expect(found).toMatchObject({ state: 'unknown', foundId: String(w.panels.keysOf('s2')[0]!.id), message: expect.stringContaining('Clean up') });
    await w.panels.panel('s2').request('POST', '/api/v1/keys', { name: NAME, group_id: 2 });
    expect(await w.handlers['provider.createKey'].send(create, ctxFor(w))).toMatchObject({ state: 'unknown', message: expect.stringContaining('2 keys named') });
    expect(w.panels.requests.filter(request => request.method === 'POST').length).toBe(2);
  });

  it('a Retry finds the key an earlier try made and sends nothing again', async () => {
    const w = world();
    const create = setupKey('s2', 'sub2api', 'pro');
    const first = await w.handlers['provider.createKey'].send(create, ctxFor(w));
    const again = await w.handlers['provider.createKey'].send(create, ctxFor(w));
    expect(again).toMatchObject({ state: 'done', result: first.state === 'done' ? first.result : undefined, note: 'Found from an earlier try: nothing sent.' });
    expect(w.panels.requests.filter(request => request.method === 'POST').length).toBe(1);
  });

  it('a refused sign-in is "not sent" and never a Sub2ApiError; a 429 is not retried', async () => {
    const w = world();
    const create = setupKey('s2', 'sub2api', 'pro');
    w.panels.failNext({ upstreamId: 's2', method: 'POST', path: '/api/v1/keys', as: '401', applied: false });
    expect(await w.handlers['provider.createKey'].send(create, ctxFor(w))).toMatchObject({ state: 'failed', notSent: true, definite: true, message: expect.stringContaining('refused the stored sign-in') });
    w.panels.failNext({ upstreamId: 's2', method: 'POST', path: '/api/v1/keys', as: '429', applied: false });
    expect(await w.handlers['provider.createKey'].send(create, ctxFor(w))).toMatchObject({ state: 'failed', notSent: true });
    // One POST each: never sent again.
    expect(w.panels.requests.filter(request => request.method === 'POST').length).toBe(2);
    expect(w.panels.keysOf('s2')).toHaveLength(0);
  });

  it('classifies replies by the panel’s word, not by its status alone (4.6)', () => {
    const at = (status: number, reason: string | null) => outcomeOfFailure(new WireError('http', status, reason, 'x'));
    expect(at(403, 'GROUP_NOT_ALLOWED')).toMatchObject({ state: 'failed', definite: true });
    expect(at(403, 'GROUP_NOT_ALLOWED')).not.toHaveProperty('notSent');
    expect(at(409, 'IDEMPOTENCY_IN_PROGRESS').state).toBe('unknown');
    expect(at(503, 'IDEMPOTENCY_STORE_UNAVAILABLE').state).toBe('unknown');
    expect(at(409, 'IDEMPOTENCY_RETRY_BACKOFF')).toMatchObject({ state: 'failed', notSent: true });
    expect(at(429, 'API_KEY_CREATE_RATE_LIMITED')).toMatchObject({ state: 'failed', definite: true });
    expect(at(404, null).state).toBe('unknown');
    expect(at(502, null).state).toBe('unknown');
    expect(outcomeOfFailure(new WireError('timeout', null, null, 'slow')).state).toBe('unknown');
    expect(outcomeOfFailure(new UpstreamsError(502, 'PROVIDER_AUTH_REJECTED', 'refused'))).toMatchObject({ state: 'failed', notSent: true });
    // Secrets out of what a panel said, before it is cut.
    expect(outcomeOfFailure(new WireError('http', 500, null, `bad key sk-${'a'.repeat(40)} here`)).message).toBe('bad key sk-… here');
  });

  it('deletes only after the name read now matches, and is done only when the panel says it is gone', async () => {
    const w = world();
    const create = setupKey('s2', 'sub2api', 'pro');
    const made = await run(w, [create]);
    const keyId = made.steps[0]!.result!.id!;
    const remove = w.handlers['provider.deleteKey'];
    const wrongName = deleteOf(create, keyId, 'kr-something-else');
    expect(await remove.check(wrongName as Extract<Op, { kind: 'provider.deleteKey' }>, ctxFor(w))).toEqual([{ object: `key ${keyId} on S2`, field: 'name', expected: 'kr-something-else', now: NAME }]);
    const op = deleteOf(create, keyId, NAME) as Extract<Op, { kind: 'provider.deleteKey' }>;
    expect(await remove.check(op, ctxFor(w))).toBe('send');
    expect(await remove.send(op, ctxFor(w))).toMatchObject({ state: 'done', note: 'Read back: the key is gone.' });
    expect(w.panels.keysOf('s2')[0]!.deleted).toBe(true);
    // Gone already: nothing to send.
    expect(await remove.check(op, ctxFor(w))).toBe('already');
    expect(remove.inverse({ position: 0, op, state: 'done', updatedAt: '' }, [])).toEqual({ reason: 'A delete cannot be undone.' });
  });

  it('a set-up key’s undo is its delete', () => {
    const w = world();
    const create = setupKey('s2', 'sub2api', 'pro');
    expect(w.handlers['provider.createKey'].inverse({ position: 0, op: create, state: 'done', result: { id: '701', name: NAME }, updatedAt: '' }, []))
      .toEqual([{ kind: 'provider.deleteKey', upstreamId: 's2', upstreamName: 'S2', platform: 'sub2api', keyId: '701', name: NAME }]);
  });
});

describe('test keys', () => {
  /** A speed test of one model on the sample Sub2API panel, registered as a run with `capUsd` reserved. */
  function speedRun(w: World, capUsd: number) {
    const context: TestRunContext = {
      upstream: { id: 's2', name: 'S2', platform: 'sub2api', apiAddresses: ADDRESSES.s2!, marketplace: false },
      candidates: [], models: [{ group: 'pro', model: 'claude-sonnet-5-5', api: 'messages', perMillionUsd: { input: 3, output: 15 }, perRequestUsd: null }],
      budget: { providerLeftUsd: 2, globalLeftUsd: 10, limits: DEFAULT_SPEND_LIMITS }, now: T0,
    };
    const built = planSpeedTest(context, { group: 'pro', model: 'claude-sonnet-5-5', maxSpendUsd: 0.5 });
    w.tests.begin({ changeId: CHANGE, kind: 'speed_test', upstreamId: 's2', upstreamName: 'S2', platform: 'sub2api', capUsd, usdPerRaw: 1, marketplace: false, groups: ['default', 'pro'], accountGroup: null, built });
    return built;
  }

  it('get a finite cap in the panel’s units and a one-day expiry; the check refuses one the panel shows as uncapped (C28)', async () => {
    const w = world();
    const built = speedRun(w, 0.25);
    const create = built.ops[0] as ProviderCreateKeyOp;
    expect(create).toMatchObject({ name: testKeyNameFor(1), quota: 'cap', expiry: 'one_day', purpose: 'speed_test' });
    const { steps } = await run(w, built.ops.slice(0, 2));
    const post = w.panels.requests.find(request => request.method === 'POST' && request.path === '/api/v1/keys')!;
    expect(post.body).toEqual({ name: `kr-pt-${CHANGE}-1`, group_id: 2, quota: 0.25, expires_in_days: 1 });
    expect(steps[1]).toMatchObject({ state: 'done', note: 'Read back: in pro (id 2); capped, expires.' });
    // The owner (or the panel) clears the cap: 0 means unlimited, so no request may go out.
    w.panels.editKey('s2', Number(steps[0]!.result!.id), { quota: 0, unlimited: true });
    const again = await w.handlers['provider.checkKey'].send(built.ops[1] as Extract<Op, { kind: 'provider.checkKey' }>, context(w, steps, new Map(), CHANGE, 1));
    expect(again).toMatchObject({ state: 'failed', definite: true, message: expect.stringContaining('no spending cap') });
  });

  it('a quota below the next request’s estimate stops before the create', async () => {
    const w = world();
    const built = speedRun(w, 0.000_001);
    const { steps } = await run(w, built.ops.slice(0, 1));
    expect(steps[0]).toMatchObject({ state: 'failed', notSent: true, message: expect.stringContaining('too small for another request') });
    expect(w.panels.requests.some(request => request.method === 'POST')).toBe(false);
  });

  it('are refused when this server is not running their test', async () => {
    const w = world();
    const create: ProviderCreateKeyOp = { ...setupKey('s2', 'sub2api', 'pro'), name: testKeyNameFor(1), purpose: 'price_test', quota: 'cap', expiry: 'one_day' };
    expect(await w.handlers['provider.createKey'].send(create, ctxFor(w))).toMatchObject({ state: 'failed', notSent: true, message: expect.stringContaining('not running') });
  });
});

describe('New API panel keys', () => {
  it('checks the group against /api/user/self/groups before anything is sent', async () => {
    const w = world();
    const create = setupKey('na', 'newapi', 'svip-gone');
    const { steps } = await run(w, [create]);
    expect(steps[0]).toMatchObject({ state: 'failed', notSent: true });
    expect(w.panels.requests.some(request => request.method === 'POST')).toBe(false);
  });

  it('creates, reads the id back by the exact name with no time filter, and reveals a masked key', async () => {
    const w = world();
    const create = setupKey('na', 'newapi', 'vip');
    const { steps, sealed } = await run(w, [create, checkOf(create)]);
    expect(steps.map(step => step.state)).toEqual(['done', 'done']);
    const post = w.panels.requests.find(request => request.method === 'POST' && request.path === '/api/token/')!;
    expect(post.body).toEqual({ name: NAME, group: 'vip', remain_quota: 0, unlimited_quota: true, expired_time: -1, model_limits_enabled: false, model_limits: '', allow_ips: '' });
    const list = w.panels.requests.filter(request => request.path.startsWith('/api/token/?'));
    expect(list.at(-1)!.path).toBe('/api/token/?p=1&page_size=100');
    const made = w.panels.keysOf('na')[0]!;
    expect(w.panels.requests.some(request => request.method === 'POST' && request.path === `/api/token/${made.id}/key`)).toBe(true);
    expect(w.keys.open(sealed.get(0)!, { providerId: 'na', origin: NA }).key).toBe(`sk-${made.key}`);
    expect(steps[1]!.note).toBe('Read back: in vip.');
    expect(JSON.stringify(steps)).not.toContain(made.key);
  });

  it('success:false with HTTP 200 is a failure that is still read back', async () => {
    const w = world();
    const create = setupKey('na', 'newapi', 'vip');
    w.panels.failNext({ upstreamId: 'na', method: 'POST', path: '/api/token/', as: 'success_false', applied: false });
    const { steps } = await run(w, [create]);
    // Refused, and the read-back finds no such key: not made (concluded, not certain).
    expect(steps[0]).toMatchObject({ state: 'failed', definite: false, message: expect.stringContaining('it was not made') });
    const reads = w.panels.requests.filter(request => request.method === 'GET' && request.path.startsWith('/api/token/?'));
    expect(reads.length).toBeGreaterThanOrEqual(2);
  });

  it('success:false while the key was made anyway: the read-back adopts it', async () => {
    const w = world();
    const create = setupKey('na', 'newapi', 'vip');
    w.panels.failNext({ upstreamId: 'na', method: 'POST', path: '/api/token/', as: 'success_false', applied: true });
    const { steps } = await run(w, [create]);
    expect(steps[0]).toMatchObject({ state: 'done', result: { id: String(w.panels.keysOf('na')[0]!.id), name: NAME } });
  });

  it('deletes after the name check; success:false on a missing key means gone', async () => {
    const w = world();
    const create = setupKey('na', 'newapi', 'vip');
    const made = await run(w, [create]);
    const op = deleteOf(create, made.steps[0]!.result!.id!, NAME) as Extract<Op, { kind: 'provider.deleteKey' }>;
    expect(await w.handlers['provider.deleteKey'].check(op, ctxFor(w))).toBe('send');
    expect(await w.handlers['provider.deleteKey'].send(op, ctxFor(w))).toMatchObject({ state: 'done' });
    expect(await w.handlers['provider.deleteKey'].check(op, ctxFor(w))).toBe('already');
    expect(w.panels.requests.filter(request => request.method === 'DELETE').map(request => request.path)).toEqual([`/api/token/${made.steps[0]!.result!.id}`]);
  });

  it('reads a key as gone only when the panel says it is not found: any other success:false is a refused read (review)', async () => {
    for (const [id, platform] of [['na', 'newapi'], ['oa', 'oneapi']] as const) {
      const w = world();
      const create = setupKey(id, platform, 'vip');
      const made = await run(w, [create]);
      const keyId = made.steps[0]!.result!.id!;
      const op = deleteOf(create, keyId, NAME) as Extract<Op, { kind: 'provider.deleteKey' }>;
      const busy = () => w.panels.failNext({ upstreamId: id, method: 'GET', path: `/api/token/${keyId}`, as: 'success_false', applied: false });
      // A busy database ("系统繁忙") says nothing about the key.
      busy();
      await expect(readKey(w.panels.panel(id), platform, keyId)).rejects.toBeInstanceOf(WireError);
      // Before the delete: the check stops with what the panel said (not as if the key had changed), and nothing is sent.
      busy();
      await expect(w.handlers['provider.deleteKey'].check(op, ctxFor(w))).rejects.toThrow(/^The key could not be read first, so nothing was sent: .*系统繁忙/);
      expect(w.panels.requests.some(request => request.method === 'DELETE')).toBe(false);
      // After the delete: its result is not known, never done.
      busy();
      expect(await w.handlers['provider.deleteKey'].readBack(op, ctxFor(w), w.clock.now)).toMatchObject({ state: 'unknown' });
      expect(w.panels.keysOf(id).find(key => String(key.id) === keyId)?.deleted ?? false).toBe(false);
      // Deleted for real, the panel says not found: gone.
      expect(await w.handlers['provider.deleteKey'].send(op, ctxFor(w))).toMatchObject({ state: 'done' });
      expect(await readKey(w.panels.panel(id), platform, keyId)).toEqual({ gone: true });
    }
    // Only the key or its record named as missing means gone; a user who is banned or missing says nothing about the key.
    const says = (message: string) => readKey({ upstreamId: 'na', platform: 'newapi', request: async () => ({ success: false, message }), withKey: async () => { throw new Error('unused'); } }, 'newapi', '7');
    for (const message of ['record not found', 'Token not found', '令牌不存在', 'not found']) expect(await says(message), message).toEqual({ gone: true });
    for (const message of ['用户不存在', 'user not found', '用户已被封禁', '系统繁忙，请稍后再试', '']) await expect(says(message), message).rejects.toBeInstanceOf(WireError);
  });
});

describe('One API panel keys', () => {
  it('takes the id and the key from the reply, deletes for good after a name check, and never calls GET /api/user/token', async () => {
    const w = world();
    const create = setupKey('oa', 'oneapi', null);
    const { steps, sealed } = await run(w, [create]);
    expect(steps[0]!.state).toBe('done');
    const post = w.panels.requests.find(request => request.method === 'POST')!;
    expect(post).toMatchObject({ path: '/api/token/', body: { name: NAME, remain_quota: 0, unlimited_quota: true, expired_time: -1 } });
    // No list read after the create: the reply had both.
    expect(w.panels.requests.filter(request => request.method === 'GET').map(request => request.path)).toEqual([`/api/token/search?keyword=${NAME}`]);
    const made = w.panels.keysOf('oa')[0]!;
    expect(w.keys.open(sealed.get(0)!, { providerId: 'oa', origin: OA }).key).toBe(`sk-${made.key}`);
    const op = deleteOf(create, made.id.toString(), NAME) as Extract<Op, { kind: 'provider.deleteKey' }>;
    expect(await w.handlers['provider.deleteKey'].check(op, ctxFor(w))).toBe('send');
    expect(await w.handlers['provider.deleteKey'].send(op, ctxFor(w))).toMatchObject({ state: 'done' });
    // Hard delete: the row is gone.
    expect(w.panels.keysOf('oa')).toHaveLength(0);
    expect(w.panels.requests.some(request => request.path === '/api/user/token')).toBe(false);
  });

  it('its search is a prefix match, so names are compared exactly', async () => {
    const w = world();
    const create = setupKey('oa', 'oneapi', null);
    await w.panels.panel('oa').request('POST', '/api/token/', { name: `${NAME}-2`, remain_quota: 0, unlimited_quota: true, expired_time: -1 });
    const { steps } = await run(w, [create]);
    expect(steps[0]!.state).toBe('done');
    expect(w.panels.keysOf('oa').map(key => key.name).sort()).toEqual([NAME, `${NAME}-2`]);
  });
});

describe('the handler registry', () => {
  it('covers the three key ops', () => {
    const handlers: PanelKeyHandlers = world().handlers;
    expect(Object.keys(handlers).sort()).toEqual(['provider.checkKey', 'provider.createKey', 'provider.deleteKey']);
  });
});

describe('a panel that answers “too many requests” (dafeiai, 9 Dec 2026)', () => {
  /** The real executor over these handlers and sample panels: one change of `ops`, with every wait it made. */
  async function execute(w: World, ops: Op[], options: { windowMs?: number } = {}) {
    const store = new MemoryUpstreamStore();
    const waits: number[] = [];
    const executor = createExecutor({ store, handlers: w.handlers as unknown as HandlerRegistry, keys: w.keys as KeyBox, now: () => w.clock.now, wait: async ms => { waits.push(ms); w.clock.now += ms; }, ...(options.windowMs ? { windowMs: options.windowMs } : {}) });
    const at = new Date(w.clock.now).toISOString();
    const change: ChangeRecord = {
      id: newChangeId(), runId: 'run-1', clientToken: null, adminId: '1', adminName: 'Admin', kind: 'price_test', state: 'applying', at, updatedAt: at,
      title: 'A test', detail: '', request: {}, hash: '0'.repeat(64), warnings: [], upstreamIds: ['s2'], groupIds: [], targets: [], undoneAt: null,
      steps: ops.map((op, position) => ({ position, op, state: 'planned', updatedAt: at, run: 'apply', attempt: 1 })),
    };
    await store.createChange(change);
    const lease = (await store.tryWriteLock({ adminId: '1', adminName: 'Admin', title: 'A test', since: at }))!;
    const wires: RunWires = { own: { request: async () => { throw new Error('No Sub2API wire here.'); } }, panel: id => w.panels.panel(id) };
    try {
      const done = await executor.run({ change, runId: 'run-1', run: 'apply', attempt: 1, steps: ops.map((op, position) => ({ position, op })), allow: new AllowList(), lease }, wires);
      return { steps: latestSteps(done, 'apply'), waits, executor, change: done, wires };
    } finally { await lease.release(); }
  }
  /** A Sub2API key made outside the change, and its delete (always, as a test key's is). */
  async function madeKey(w: World) {
    const create = setupKey('s2', 'sub2api', 'pro');
    const keyId = (await run(w, [create])).steps[0]!.result!.id!;
    return { create, keyId, remove: { ...deleteOf(create, keyId, NAME), always: true } as Op };
  }
  const limited = (w: World, method: 'GET' | 'DELETE' | 'POST', path: string, times = 1) => {
    for (let index = 0; index < times; index++) w.panels.failNext({ upstreamId: 's2', method, path, as: '429', applied: false });
  };
  const gone = async (w: World, create: ProviderCreateKeyOp, keyId: string) => w.handlers['provider.deleteKey'].check(deleteOf(create, keyId, NAME) as Extract<Op, { kind: 'provider.deleteKey' }>, ctxFor(w));

  it('waits a few seconds and asks again, for the read before a delete and for the delete itself', async () => {
    const w = world();
    const { create, keyId, remove } = await madeKey(w);
    limited(w, 'GET', `/api/v1/keys/${keyId}`, 2);
    limited(w, 'DELETE', `/api/v1/keys/${keyId}`);
    const { steps, waits } = await execute(w, [remove]);
    expect(PANEL_LIMIT_WAITS_MS).toEqual([5_000, 10_000, 20_000]);
    expect(waits).toEqual([5_000, 10_000, 5_000]);
    expect(steps.get(0)).toMatchObject({ state: 'done' });
    expect(await gone(w, create, keyId)).toBe('already');
  });

  it('says so plainly when the panel still refuses after 35 s, sends nothing, and leaves the key for Clean up', async () => {
    const w = world();
    const { create, keyId, remove } = await madeKey(w);
    limited(w, 'GET', `/api/v1/keys/${keyId}`, 4);
    const { steps, waits } = await execute(w, [remove]);
    expect(waits).toEqual([5_000, 10_000, 20_000]);
    const step = steps.get(0)!;
    expect(step).toMatchObject({ state: 'failed', notSent: true, message: 'The panel kept answering “too many requests” for 35 s, so nothing was sent. Try again in a minute. (The panel said: The panel is limiting requests.)' });
    expect(step.message).not.toBe(STOP.moved);
    expect(step.difference).toBeUndefined();
    expect(w.panels.requests.filter(request => request.method === 'DELETE')).toHaveLength(0);
    expect(await gone(w, create, keyId)).toBe('send');
  });

  it('never sends a create twice, and a step that is not always does not wait past the run’s time limit', async () => {
    const w = world();
    const create = setupKey('s2', 'sub2api', 'pro');
    limited(w, 'POST', '/api/v1/keys');
    const first = await execute(w, [create]);
    expect(first.waits).toEqual([]);
    expect(first.steps.get(0)).toMatchObject({ state: 'failed', notSent: true, message: expect.stringMatching(/^The panel answered “too many requests”, so nothing was sent\. Try again in a minute\./) });
    expect(w.panels.requests.filter(request => request.method === 'POST')).toHaveLength(1);

    const { keyId } = await madeKey(w);
    limited(w, 'GET', `/api/v1/keys/${keyId}`);
    const second = await execute(w, [deleteOf(create, keyId, NAME)], { windowMs: 3_000 });
    expect(second.waits).toEqual([]);
    expect(second.steps.get(0)).toMatchObject({ state: 'failed', message: expect.stringMatching(/^The panel answered “too many requests”/) });
  });

  it('a read before a delete that fails otherwise says why, rather than that the key changed; a preview does not wait', async () => {
    const w = world();
    const { keyId, remove } = await madeKey(w);
    w.panels.failNext({ upstreamId: 's2', method: 'GET', path: `/api/v1/keys/${keyId}`, as: '500', applied: false });
    const { steps, waits, executor, change, wires } = await execute(w, [remove]);
    expect(waits).toEqual([]);
    expect(steps.get(0)).toMatchObject({ state: 'failed', notSent: true, message: expect.stringMatching(/^The key could not be read first, so nothing was sent: /) });
    expect(steps.get(0)!.difference).toBeUndefined();
    // The Clean up preview reads it with no wait, and a refusal there blocks nothing.
    limited(w, 'GET', `/api/v1/keys/${keyId}`);
    expect(await executor.probe(change, remove, wires, new AllowList())).toBeUndefined();
    expect(waits).toEqual([]);
  });
});
