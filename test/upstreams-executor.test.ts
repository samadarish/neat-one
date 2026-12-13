import { afterEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import { Sub2ApiError } from '@kineticrouter/sub2api-client';
import { OwnSessionExpired, changeErrors } from '../apps/bff/src/upstreams/errors';
import { STOP, createExecutor, latestSteps, stateAfter, type RunWires } from '../apps/bff/src/upstreams/executor';
import {
  AllowList, keyNameFor, newChangeId, refTo, resolveSymbols, testKeyNameFor,
  type CheckResult, type HandlerRegistry, type IdOrRef, type KeyBox, type Op, type OpHandler, type OpOutcome, type PanelWire, type RunContext,
} from '../apps/bff/src/upstreams/ops';
import { MemoryUpstreamStore, type ChangeRecord, type WriteLease } from '../apps/bff/src/upstreams/store';
import type { ProbeRunPlan } from '@kineticrouter/portal-contract/upstreams';
import { createChangeService, type ChangeScope, type TestHooks } from '../apps/bff/src/upstreams/changes';
import { logKeyMatchFailure, type OwnService } from '../apps/bff/src/upstreams/own';
import { logger } from '../apps/bff/src/logger';
import type { TestRunContext } from '../apps/bff/src/upstreams/probe-live';

/*
 * The executor (design 7) on stub handlers over a tiny in-memory Sub2API and
 * panel: order, value checks, `sent` before the request, read-backs, the
 * keepers check, made items and sealed keys, the key choice, 401s, the lease,
 * recovery, drain and `always` steps. Nothing here reaches a network.
 */

type Account = { id: string; name: string; groupIds: string[]; schedulable: boolean; baseUrl: string; modelMapping: Record<string, string>; expiresAt: string | null };
type Fault = 'refuse' | 'timeout' | 'timeout-applied' | 'session' | 'provider401' | 'hang' | 'slow';

/** A tiny Sub2API and panel, with stub handlers that act on them and record every request they send. */
function world(start = Date.UTC(2026, 11, 4, 12)) {
  let clock = start;
  const accounts = new Map<string, Account>();
  const routing = new Map<string, Record<string, string[]>>([['1', {}]]);
  const keys = new Map<string, { id: string; name: string; upstreamId: string }>();
  const sent: Array<{ kind: Op['kind']; position: number }> = [];
  const faults = new Map<string, Fault>();
  const hangs: Array<() => void> = [];
  let nextId = 500;
  const store = new MemoryUpstreamStore();
  /** What the store said about a step at the moment its request went out. */
  const stateWhenSent: string[] = [];

  const fault = (op: Op, position: number) => {
    const fault = faults.get(`${position}`) ?? faults.get(op.kind);
    faults.delete(`${position}`);
    faults.delete(op.kind);
    return fault;
  };
  const accountOf = (ctx: RunContext, id: IdOrRef) => accounts.get(ctx.resolve(id));
  const record = async (op: Op, ctx: RunContext) => {
    sent.push({ kind: op.kind, position: ctx.position });
    const change = await store.getChange(ctx.changeId);
    stateWhenSent.push(change ? latestSteps(change, change.state === 'undoing' ? 'undo' : 'apply').get(ctx.position)?.state ?? 'none' : 'none');
  };
  /** Runs a write with its fault, if any: refused, timed out (applied or not), the session ended, hanging until released. */
  const write = async (op: Op, ctx: RunContext, apply: () => OpOutcome): Promise<OpOutcome> => {
    await record(op, ctx);
    const injected = fault(op, ctx.position);
    if (injected === 'refuse') return { state: 'failed', message: 'Refused by the fake.', definite: true };
    if (injected === 'session') throw new OwnSessionExpired(new Sub2ApiError({ status: 401, code: 'TOKEN_EXPIRED', message: 'Token expired' }));
    if (injected === 'provider401') throw changeErrors.providerAuthRejected('Fake Panel');
    if (injected === 'timeout') throw new Error('The request timed out.');
    if (injected === 'timeout-applied') { apply(); throw new Error('The request timed out.'); }
    if (injected === 'hang') await new Promise<void>(resolve => hangs.push(resolve));
    // Takes longer than the run's window (a test request that waited a long time).
    if (injected === 'slow') clock += 61_000;
    return apply();
  };
  const unchanged = (field: string, expected: string, now: string): CheckResult => [{ object: 'fake', field, expected, now }];

  const own = {
    request: async (method: string, path: string) => {
      const match = /^admin\/accounts\/(\d+)$/.exec(path);
      if (method === 'GET' && match) {
        const account = accounts.get(match[1]!);
        if (!account) throw new Sub2ApiError({ status: 404, code: 404, reason: 'ACCOUNT_NOT_FOUND', message: 'Account not found' });
        return { id: Number(account.id), name: account.name, platform: 'anthropic', status: 'active', group_ids: account.groupIds.map(Number), schedulable: account.schedulable, credentials: { base_url: account.baseUrl, model_mapping: account.modelMapping }, ...(account.expiresAt ? { expires_at: Date.parse(account.expiresAt) / 1000, auto_pause_on_expired: true } : {}) };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
  };
  const panel = (upstreamId: string): PanelWire => ({ upstreamId, platform: 'sub2api', request: async () => { throw new Error('unused'); }, withKey: async () => { throw new Error('unused'); } });
  const wires: RunWires = { own, panel };

  const stub = <O extends Op>(handler: Partial<OpHandler<O>> & Pick<OpHandler<O>, 'send'>): OpHandler<O> => ({
    check: async () => 'send', readBack: async () => ({ state: 'unknown', message: 'Not known.' }), inverse: () => [], ...handler,
  });
  const handlers: HandlerRegistry = {
    'own.createAccount': stub({
      send: (op, ctx) => write(op, ctx, () => {
        const id = String(nextId++);
        accounts.set(id, { id, name: resolveSymbols(op.name, { changeId: ctx.changeId }), groupIds: [op.groupId], schedulable: true, baseUrl: op.baseUrl, modelMapping: { ...op.modelMapping }, expiresAt: new Date(1000).toISOString() });
        return { state: 'done', result: { id, name: resolveSymbols(op.name, { changeId: ctx.changeId }) } };
      }),
      readBack: async (op, ctx, sentAt) => {
        const found = [...accounts.values()].find(account => account.name === resolveSymbols(op.name, { changeId: ctx.changeId }));
        if (found) return { state: 'done', result: { id: found.id, name: found.name }, note: 'Found by its name.' };
        return ctx.now() - sentAt >= 60_000 ? { state: 'failed', message: 'Not made: no account has its name a minute after it was sent.', definite: false } : { state: 'unknown', message: 'Not found yet: Check again in a minute.' };
      },
    }),
    'own.setSchedulable': stub({
      check: async (op, ctx) => {
        const account = accountOf(ctx, op.accountId);
        if (!account) return unchanged('account', 'exists', 'gone');
        return account.schedulable === op.after ? 'already' : account.schedulable === op.before ? 'send' : unchanged('schedulable', String(op.before), String(account.schedulable));
      },
      send: (op, ctx) => write(op, ctx, () => { accountOf(ctx, op.accountId)!.schedulable = op.after; return { state: 'done', before: op.before, after: op.after }; }),
      readBack: async (op, ctx) => accountOf(ctx, op.accountId)?.schedulable === op.after ? { state: 'done' } : { state: 'failed', message: 'Not applied.', definite: false },
    }),
    'own.updateAccount': stub({
      check: async (op, ctx) => {
        const account = accountOf(ctx, op.accountId);
        if (!account) return unchanged('account', 'exists', 'gone');
        if (op.field === 'expires_at') return account.expiresAt ? 'send' : 'already';
        const now = JSON.stringify(op.field === 'base_url' ? account.baseUrl : account.modelMapping);
        return now === JSON.stringify(op.after) ? 'already' : now === JSON.stringify(op.before) ? 'send' : unchanged(op.field, JSON.stringify(op.before), now);
      },
      send: (op, ctx) => write(op, ctx, () => {
        const account = accountOf(ctx, op.accountId)!;
        if (op.field === 'expires_at') account.expiresAt = null;
        else if (op.field === 'base_url') account.baseUrl = op.after;
        else account.modelMapping = { ...op.after };
        return { state: 'done' };
      }),
      readBack: async () => ({ state: 'done' }),
    }),
    'own.setGroupRouting': stub({
      send: (op, ctx) => write(op, ctx, () => {
        const map = { ...routing.get(op.groupId) };
        for (const [key, change] of Object.entries(op.keys)) { if (change.after === null) delete map[key]; else map[key] = change.after.map(id => ctx.resolve(id)); }
        routing.set(op.groupId, map);
        return { state: 'done', after: { modelRouting: map, enabled: op.enabled.after } };
      }),
    }),
    'own.deleteAccount': stub({
      check: async (op, ctx) => accountOf(ctx, op.accountId) ? 'send' : 'already',
      send: (op, ctx) => write(op, ctx, () => { accounts.delete(ctx.resolve(op.accountId)); return { state: 'done' }; }),
    }),
    'provider.createKey': stub({
      send: (op, ctx) => write(op, ctx, () => {
        const id = String(nextId++);
        const name = resolveSymbols(op.name, { changeId: ctx.changeId });
        keys.set(id, { id, name, upstreamId: op.upstreamId });
        return { state: 'done', result: { id, name, hint: 'sk-…ab12' }, sealedKey: `k1.sealed-${id}`, origins: ['https://panel.example'] } as OpOutcome;
      }),
    }),
    'provider.checkKey': stub({ send: (op, ctx) => write(op, ctx, () => ({ state: 'done', note: 'In its group.' })) }),
    'provider.deleteKey': stub({
      check: async (op, ctx) => keys.has(ctx.resolve(op.keyId)) ? 'send' : 'already',
      send: (op, ctx) => write(op, ctx, () => { keys.delete(ctx.resolve(op.keyId)); return { state: 'done' }; }),
    }),
    'provider.sendTests': stub({ send: (op, ctx) => write(op, ctx, () => ({ state: 'done' })) }),
    'provider.readTestLogs': stub({ send: (op, ctx) => write(op, ctx, () => ({ state: 'done' })) }),
  };
  const keyBox: KeyBox = { seal: () => 'k1.sealed', open: () => { throw new Error('unused'); } };
  const executor = createExecutor({ store, handlers, keys: keyBox, now: () => clock, wait: async () => undefined });

  /** A change as apply creates it, then its run (the lock is the store's). */
  const run = async (kind: ChangeRecord['kind'], ops: Op[], options: { lease?: WriteLease; allow?: AllowList; stopWhen?: (now: number) => string | null } = {}) => {
    const at = new Date(clock).toISOString();
    const change: ChangeRecord = {
      id: newChangeId(), runId: 'run-1', clientToken: null, adminId: '1', adminName: 'Admin', kind, state: 'applying', at, updatedAt: at,
      title: 'A change', detail: '', request: {}, hash: '0'.repeat(64), warnings: [], upstreamIds: ['panel'], groupIds: ['1'], targets: [], undoneAt: null,
      steps: ops.map((op, position) => ({ position, op, state: 'planned', updatedAt: at, run: 'apply', attempt: 1 })),
    };
    await store.createChange(change);
    const lease = options.lease ?? (await store.tryWriteLock({ adminId: '1', adminName: 'Admin', title: 'A change', since: at }))!;
    try {
      return await executor.run({ change, runId: 'run-1', run: 'apply', attempt: 1, steps: ops.map((op, position) => ({ position, op })), allow: options.allow ?? new AllowList(), lease, ...(options.stopWhen ? { stopWhen: options.stopWhen } : {}) }, wires);
    } finally { await lease.release(); }
  };
  return { store, executor, accounts, routing, keys, sent, faults, hangs, stateWhenSent, wires, run, tick: (ms: number) => { clock += ms; }, now: () => clock };
}

const provider = { upstreamId: 'panel', upstreamName: 'Fake Panel', platform: 'sub2api' as const };
/** A set-up's seven ops (design 5.3): key, key check, account born expired, pause, routing, expiry cleared, switched on. */
function setupOps(): Op[] {
  const keyName = keyNameFor('claude');
  return [
    { kind: 'provider.createKey', ...provider, providerGroup: 'vip', name: keyName, purpose: 'setup', quota: 'none', expiry: 'never', idempotencyKey: 'kr-{changeId}-s0' },
    { kind: 'provider.checkKey', ...provider, key: refTo(0), name: keyName, providerGroup: 'vip', billing: true, capped: false },
    { kind: 'own.createAccount', groupId: '1', groupName: 'claude', upstreamId: 'panel', providerGroup: 'vip', name: 'fake-vip-claude-{changeId6}', platform: 'anthropic', baseUrl: 'https://panel.example', key: refTo(0), modelMapping: { m: 'm' }, priority: 1, concurrency: 10, loadFactor: null, billingProbe: true, idempotencyKey: 'kr-{changeId}-s2' },
    { kind: 'own.setSchedulable', accountId: refTo(2), accountName: 'new', before: true, after: false, groupIds: ['1'] },
    { kind: 'own.setGroupRouting', groupId: '1', groupName: 'claude', keys: { m: { before: null, after: [refTo(2)] } }, enabled: { before: false, after: true }, updatedAt: null },
    { kind: 'own.updateAccount', accountId: refTo(2), accountName: 'new', groupIds: ['1'], field: 'expires_at', before: new Date(1000).toISOString(), after: null },
    { kind: 'own.setSchedulable', accountId: refTo(2), accountName: 'new', before: false, after: true, groupIds: ['1'] },
  ];
}
const testOps = (): Op[] => [
  { kind: 'provider.createKey', ...provider, providerGroup: 'vip', name: testKeyNameFor(1), purpose: 'price_test', quota: 'cap', expiry: 'one_day', idempotencyKey: 'kr-{changeId}-s0' },
  { kind: 'provider.sendTests', ...provider, key: refTo(0), name: testKeyNameFor(1), mode: 'price', requests: [{ group: 'vip', model: 'm', api: 'messages', maxTokens: 16, stream: false, estimateUsd: 0.01 }], maxMs: 60_000 },
  { kind: 'provider.deleteKey', ...provider, keyId: refTo(0), name: testKeyNameFor(1), always: true },
];
/** A test run with two temporary keys: each key's create and requests, then the log read and both deletes (always). */
const twoKeyTestOps = (): Op[] => {
  const key = (nth: number, at: number): Op[] => [
    { kind: 'provider.createKey', ...provider, providerGroup: `g${nth}`, name: testKeyNameFor(nth), purpose: 'price_test', quota: nth === 1 ? 'cap' : { left: nth }, expiry: 'one_day', idempotencyKey: `kr-{changeId}-s${at}` },
    { kind: 'provider.sendTests', ...provider, key: refTo(at), name: testKeyNameFor(nth), mode: 'price', requests: [{ group: `g${nth}`, model: 'm', api: 'messages', maxTokens: 16, stream: true, estimateUsd: 0.01 }], maxMs: 75_000 },
  ];
  return [
    ...key(1, 0), ...key(2, 2),
    { kind: 'provider.readTestLogs', ...provider, keys: [{ key: refTo(0), name: testKeyNameFor(1) }, { key: refTo(2), name: testKeyNameFor(2) }], everyMs: 3_000, maxMs: 18_000, always: true },
    { kind: 'provider.deleteKey', ...provider, keyId: refTo(0), name: testKeyNameFor(1), always: true },
    { kind: 'provider.deleteKey', ...provider, keyId: refTo(2), name: testKeyNameFor(2), always: true },
  ];
};
const account = (id: string, extra: Partial<Account> = {}): Account => ({ id, name: `acct-${id}`, groupIds: ['1'], schedulable: true, baseUrl: 'https://panel.example', modelMapping: {}, expiresAt: null, ...extra });

describe('the executor', () => {
  it('sends a set-up in order, records each step sent before its request, and takes ids only from replies', async () => {
    const f = world();
    const change = await f.run('setup', setupOps());
    expect(change.state).toBe('applied');
    expect(f.sent.map(item => item.position)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // The store said "sent" for every step at the moment its request went out.
    expect(f.stateWhenSent).toEqual(Array(7).fill('sent'));
    const steps = [...latestSteps(change, 'apply').values()];
    expect(steps.map(step => step.state)).toEqual(Array(7).fill('done'));
    const keyId = steps[0]!.result!.id!;
    const accountId = steps[2]!.result!.id!;
    // The new account's id comes from step 2's reply: the routing lists it, the pause and switch-on act on it.
    expect(f.routing.get('1')).toEqual({ m: [accountId] });
    expect(f.accounts.get(accountId)).toMatchObject({ schedulable: true, expiresAt: null, name: expect.stringMatching(new RegExp(`-${change.id.slice(0, 6)}$`)) });
    // Targets use the real ids.
    expect(change.targets).toEqual(expect.arrayContaining(['group:1/model:m', 'group:1/switch', `account:${accountId}`]));
    // The made item: key and account, the values as created, and the sealed key gone once the account was verified.
    const [item] = await f.store.listMadeItems();
    expect(item).toMatchObject({ id: `${change.id}:0`, keyId, accountId, state: 'account', purpose: 'setup', hasSealedKey: false, data: { asCreated: { priority: 1, concurrency: 10, schedulable: true }, origins: ['https://panel.example'] } });
    // The key choice was written through the single-entry method.
    expect((await f.store.readChoices())?.accountKeys?.[accountId]).toMatchObject({ upstreamId: 'panel', key: keyId });
    // No key anywhere in the log.
    expect(JSON.stringify(await f.store.listChanges())).not.toContain('k1.sealed');
  });

  it('keeps the sealed key with the step that made it until the account is verified', async () => {
    const f = world();
    f.faults.set('2', 'refuse');
    const change = await f.run('setup', setupOps());
    expect(change.state).toBe('stopped');
    expect(await f.store.readMadeKey(`${change.id}:0`)).toMatch(/^k1\.sealed-/);
    expect(JSON.stringify(change)).not.toContain('k1.sealed');
  });

  it('stops at the first step that fails: later steps stay planned; nothing changed is failed, something made is stopped', async () => {
    const f = world();
    f.faults.set('2', 'refuse');
    const stopped = await f.run('setup', setupOps());
    expect(stopped.state).toBe('stopped');
    expect([...latestSteps(stopped, 'apply').values()].map(step => step.state)).toEqual(['done', 'done', 'failed', 'planned', 'planned', 'planned', 'planned']);
    expect(f.sent.map(item => item.position)).toEqual([0, 1, 2]);
    expect(stopped.message).toBe('Refused by the fake.');

    const g = world();
    g.faults.set('0', 'refuse');
    const failed = await g.run('setup', setupOps());
    expect(failed.state).toBe('failed');
    expect(await g.store.listMadeItems()).toEqual([]);
  });

  it('counts a value already as planned as done, with no request (the expiry job paused it first)', async () => {
    const f = world();
    f.accounts.set('11', account('11', { schedulable: false }));
    const change = await f.run('model_routing', [{ kind: 'own.setSchedulable', accountId: '11', accountName: 'acct-11', before: true, after: false, groupIds: ['1'] }]);
    expect(change.state).toBe('applied');
    expect(f.sent).toEqual([]);
    expect([...latestSteps(change, 'apply').values()][0]).toMatchObject({ state: 'done', note: 'Already so: nothing was sent.' });
  });

  it('stops with the difference when a value moved since the plan, and sends nothing', async () => {
    const f = world();
    f.accounts.set('11', account('11', { baseUrl: 'https://moved.example' }));
    const change = await f.run('accounts_route', [{ kind: 'own.updateAccount', accountId: '11', accountName: 'acct-11', groupIds: ['1'], field: 'base_url', before: 'https://panel.example', after: 'https://cdn.panel.example' }]);
    expect(change.state).toBe('failed');
    expect([...latestSteps(change, 'apply').values()][0]).toMatchObject({ state: 'failed', notSent: true, definite: true, difference: [expect.objectContaining({ field: 'base_url' })] });
    expect(f.sent).toEqual([]);
  });

  it('reads back an unknown create: unknown until a minute after it was sent, then failed (Check again)', async () => {
    const f = world();
    f.faults.set('2', 'timeout');
    const change = await f.run('setup', setupOps());
    expect(change.state).toBe('unknown');
    expect([...latestSteps(change, 'apply').values()][2]).toMatchObject({ state: 'unknown', message: 'Not found yet: Check again in a minute.', sentAt: expect.any(String) });
    // Sent once, never resent.
    expect(f.sent.filter(item => item.position === 2)).toHaveLength(1);

    f.tick(61_000);
    const lease = (await f.store.tryWriteLock({ adminId: '1', adminName: 'Admin', title: 'Check again', since: '' }))!;
    const checked = await f.executor.check({ change: (await f.store.getChange(change.id))!, runId: change.runId!, lease, allow: new AllowList() }, f.wires);
    await lease.release();
    expect([...latestSteps(checked, 'apply').values()][2]).toMatchObject({ state: 'failed', definite: false });
    // The key was made, so the change stopped part-way: Clean up deletes it.
    expect(checked.state).toBe('stopped');
    expect(f.sent.filter(item => item.position === 2)).toHaveLength(1);
  });

  it('finds a create whose reply was lost by reading it back', async () => {
    const f = world();
    f.faults.set('2', 'timeout-applied');
    const change = await f.run('setup', setupOps());
    expect(change.state).toBe('applied');
    expect([...latestSteps(change, 'apply').values()][2]).toMatchObject({ state: 'done', note: 'Found by its name.' });
  });

  it('records your Sub2API’s 401 as not sent, finishes the change, then passes the 401 on; it never retries', async () => {
    const f = world();
    f.accounts.set('11', account('11'));
    f.faults.set('own.setSchedulable', 'session');
    const error = await f.run('model_routing', [{ kind: 'own.setSchedulable', accountId: '11', accountName: 'acct-11', before: true, after: false, groupIds: ['1'] }]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Sub2ApiError);
    expect((error as Sub2ApiError).status).toBe(401);
    const [change] = await f.store.listChanges();
    expect(change).toMatchObject({ state: 'failed', message: STOP.session });
    expect([...latestSteps(change!, 'apply').values()][0]).toMatchObject({ state: 'failed', notSent: true });
    expect(f.sent).toHaveLength(1);
  });

  it('records a provider’s 401 as not sent, and never passes it on', async () => {
    const f = world();
    f.faults.set('provider.createKey', 'provider401');
    const change = await f.run('setup', setupOps());
    expect(change.state).toBe('failed');
    expect([...latestSteps(change, 'apply').values()][0]).toMatchObject({ state: 'failed', notSent: true, message: expect.stringContaining('refused the stored sign-in') });
  });

  it('stops before the next step once the write lock is lost', async () => {
    const f = world();
    // Lost once two steps were sent.
    const lease: WriteLease = { holder: { adminId: '1', adminName: 'Admin', title: '', since: '' }, get lost() { return f.sent.length >= 2; }, alive: async () => f.sent.length < 2, release: async () => undefined };
    const change = await f.run('setup', setupOps(), { lease });
    expect(change.state).toBe('stopped');
    expect(change.message).toBe(STOP.lease);
    expect(f.sent.map(item => item.position)).toEqual([0, 1]);
  });

  it('sends no step whose lock was lost while its checks were reading: it stays planned (review)', async () => {
    const f = world();
    let checks = 0;
    // Alive before the first step starts; lost by the time its checks have read.
    const lease: WriteLease = { holder: { adminId: '1', adminName: 'Admin', title: '', since: '' }, get lost() { return checks > 1; }, alive: async () => ++checks <= 1, release: async () => undefined };
    const change = await f.run('setup', setupOps(), { lease });
    expect(f.sent).toEqual([]);
    expect(change).toMatchObject({ state: 'failed', message: STOP.lease });
    expect([...latestSteps(change, 'apply').values()].map(step => step.state).every(state => state === 'planned')).toBe(true);
  });

  it('reads the keepers before the first op that takes something away, and sends nothing when none serves', async () => {
    const f = world();
    f.accounts.set('11', account('11', { modelMapping: { m: 'm', n: 'n' } }));
    f.accounts.set('12', account('12', { schedulable: false }));
    const remove: Op = { kind: 'own.updateAccount', accountId: '11', accountName: 'acct-11', groupIds: ['1'], field: 'model_mapping', before: { m: 'm', n: 'n' }, after: { n: 'n' }, models: ['m'], change: 'remove', subtractive: true, keepers: [{ groupId: '1', model: 'm', accountIds: ['12'] }] };
    const change = await f.run('model_routing', [remove]);
    expect(change.state).toBe('failed');
    expect([...latestSteps(change, 'apply').values()][0]).toMatchObject({ state: 'failed', notSent: true, message: expect.stringContaining('Nothing else serves m') });
    expect(f.accounts.get('11')!.modelMapping).toEqual({ m: 'm', n: 'n' });

    // Once a keeper serves it again, the same op goes through.
    f.accounts.get('12')!.schedulable = true;
    expect((await f.run('model_routing', [remove])).state).toBe('applied');
  });

  it('refuses a step trial mode does not allow, from a fresh read of the account’s groups', async () => {
    const f = world();
    f.accounts.set('11', account('11', { groupIds: ['1', '2'] }));
    const allow = new AllowList([{ kind: 'group', id: '1' }, { kind: 'account', id: '11' }]);
    const change = await f.run('model_routing', [{ kind: 'own.setSchedulable', accountId: '11', accountName: 'acct-11', before: true, after: false, groupIds: ['1'] }], { allow });
    expect(change.state).toBe('failed');
    expect([...latestSteps(change, 'apply').values()][0]).toMatchObject({ state: 'failed', notSent: true, message: expect.stringContaining('group 2') });
    expect(f.sent).toEqual([]);
  });

  it('still deletes a test key after a failure, and lists one it cannot delete as left over', async () => {
    const f = world();
    f.faults.set('1', 'refuse');
    const deleted = await f.run('price_test', testOps());
    expect(deleted.state).toBe('final');
    expect([...latestSteps(deleted, 'apply').values()].map(step => step.state)).toEqual(['done', 'failed', 'done']);
    expect((await f.store.listMadeItems())[0]).toMatchObject({ state: 'removed', hasSealedKey: false });

    const g = world();
    g.faults.set('2', 'refuse');
    const left = await g.run('price_test', testOps());
    expect(left.state).toBe('final');
    expect((await g.store.listMadeItems())[0]).toMatchObject({ state: 'leftover', hasSealedKey: false });
  });

  it('a test run that stops before a key is made marks that key’s delete as not needed: nothing is sent for it, and it is no failure (apikl, 5 Dec 2026)', async () => {
    const NOT_NEEDED = 'Not needed: this key was never made.';
    // The time limit runs out after the first key's requests: the second key is never created.
    const f = world();
    f.faults.set('1', 'slow');
    const timed = await f.run('price_test', twoKeyTestOps());
    expect(timed.state).toBe('final');
    expect(f.sent.map(item => item.position)).toEqual([0, 1, 4, 5]);
    const steps = [...latestSteps(timed, 'apply').values()];
    expect(steps.map(step => step.state)).toEqual(['done', 'done', 'planned', 'planned', 'done', 'done', 'planned']);
    expect(steps[6]).toMatchObject({ state: 'planned', notSent: true, notNeeded: true, message: NOT_NEEDED });
    expect(steps.filter(step => step.state === 'failed')).toEqual([]);
    // The second key's create was refused: its delete is not needed either; the refusal itself stays a failure.
    const g = world();
    g.faults.set('2', 'refuse');
    const refused = await g.run('price_test', twoKeyTestOps());
    expect(refused.state).toBe('final');
    expect(g.sent.map(item => item.position)).toEqual([0, 1, 2, 4, 5]);
    expect([...latestSteps(refused, 'apply').values()].map(step => step.notNeeded ? 'not needed' : step.state)).toEqual(['done', 'done', 'failed', 'planned', 'done', 'done', 'not needed']);
    // No key at all was made: the log read is not needed either, and the run changed nothing.
    const h = world();
    h.faults.set('0', 'refuse');
    const none = await h.run('price_test', twoKeyTestOps());
    expect(h.sent.map(item => item.position)).toEqual([0]);
    expect([...latestSteps(none, 'apply').values()].map(step => [step.state, step.message ?? null])).toEqual([
      ['failed', 'Refused by the fake.'], ['planned', null], ['planned', null], ['planned', null],
      ['planned', 'Not needed: no temporary key was made.'], ['planned', NOT_NEEDED], ['planned', NOT_NEEDED],
    ]);
    expect(none.state).toBe('failed');
  });

  it('a test run whose time is up (stopWhen: 75 s after its first request) makes no more keys, and still reads the logs and deletes the keys it made (review)', async () => {
    const f = world();
    const why = '75 s passed since the first test request, so the rest was not sent. Run the test again for it.';
    // The first key's requests were sent; by then the run's time is up.
    const timed = await f.run('price_test', twoKeyTestOps(), { stopWhen: () => f.sent.some(item => item.position === 1) ? why : null });
    expect(f.sent.map(item => item.position)).toEqual([0, 1, 4, 5]);
    expect(timed.state).toBe('final');
    // Final, but it keeps why it stopped: the result gives it for each request not sent.
    expect(timed.message).toBe(why);
    expect([...latestSteps(timed, 'apply').values()].map(step => step.notNeeded ? 'not needed' : step.state)).toEqual(['done', 'done', 'planned', 'planned', 'done', 'done', 'not needed']);
    expect([...latestSteps(timed, 'apply').values()].filter(step => step.state === 'failed')).toEqual([]);
  });

  it('runs on past a step marked together (a group’s requests) to make the next key and send its requests, and waits for it before the log read (13 Dec 2026)', async () => {
    const f = world();
    const together = twoKeyTestOps().map(op => op.kind === 'provider.sendTests' ? { ...op, together: true as const } : op);
    f.faults.set('1', 'hang');
    const running = f.run('price_test', together);
    // The first group's requests are still in flight; the second key is made and its requests sent meanwhile.
    await vi_waitFor(() => f.sent.some(item => item.position === 3));
    expect(f.sent.map(item => item.position)).toEqual([0, 1, 2, 3]);
    // The log read waits for them.
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(f.sent.some(item => item.position === 4)).toBe(false);
    f.hangs[0]!();
    const change = await running;
    expect(f.sent.map(item => item.position)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect([...latestSteps(change, 'apply').values()].map(step => step.state)).toEqual(['done', 'done', 'done', 'done', 'done', 'done', 'done']);
    expect(change.state).toBe('final');
  });

  it('starts no other step once a step marked together failed, and still reads the logs and deletes the keys (13 Dec 2026)', async () => {
    const f = world();
    const together = twoKeyTestOps().map(op => op.kind === 'provider.sendTests' ? { ...op, together: true as const } : op);
    // The first group's sending fails while the second key is being made.
    f.faults.set('1', 'refuse');
    f.faults.set('2', 'hang');
    const running = f.run('price_test', together);
    await vi_waitFor(() => f.hangs.length === 1);
    // The refusal is recorded meanwhile.
    await new Promise(resolve => setTimeout(resolve, 20));
    const [during] = await f.store.listChanges();
    expect(latestSteps(during!, 'apply').get(1)?.state).toBe('failed');
    f.hangs[0]!();
    const change = await running;
    // The second group's requests are never sent; the clean-up still runs.
    expect(f.sent.map(item => item.position)).toEqual([0, 1, 2, 4, 5, 6]);
    expect([...latestSteps(change, 'apply').values()].map(step => step.state)).toEqual(['done', 'failed', 'done', 'planned', 'done', 'done', 'done']);
  });

  it('drains: the step in flight is recorded unknown without its read-back, `always` steps are skipped and their keys left over', async () => {
    const f = world();
    f.faults.set('1', 'hang');
    const running = f.run('price_test', testOps());
    await vi_waitFor(() => f.hangs.length === 1);
    const drained = f.executor.drain();
    f.hangs[0]!();
    const [change] = await Promise.all([running, drained]);
    expect(change.message).toBe(STOP.draining);
    expect([...latestSteps(change, 'apply').values()].map(step => [step.state, step.message])).toEqual([
      ['done', null], ['unknown', STOP.restartWrite], ['planned', STOP.skipped],
    ]);
    expect((await f.store.listMadeItems())[0]).toMatchObject({ state: 'leftover' });
    // Nothing more is started while draining.
    expect(f.sent.map(item => item.position)).toEqual([0, 1]);
  });

  it('recovers a change a stopped process left: sent steps interrupted, the change unknown, the old run unable to write', async () => {
    const f = world();
    const at = new Date(f.now()).toISOString();
    const op: Op = { kind: 'own.setSchedulable', accountId: '11', accountName: 'acct-11', before: true, after: false, groupIds: ['1'] };
    await f.store.createChange({
      id: 'crashedone', runId: 'old-run', clientToken: null, adminId: '1', kind: 'model_routing', state: 'applying', at, updatedAt: at, title: 'Left behind', detail: '', request: {}, hash: '0'.repeat(64),
      warnings: [], upstreamIds: [], groupIds: ['1'], targets: [], undoneAt: null, steps: [{ position: 0, op, state: 'sent', sentAt: at, updatedAt: at, run: 'apply', attempt: 1 }],
    });
    expect(await f.executor.recover()).toBe(1);
    const recovered = (await f.store.getChange('crashedone'))!;
    expect(recovered.state).toBe('unknown');
    expect(recovered.steps[0]).toMatchObject({ state: 'interrupted', message: STOP.interrupted });
    expect(await f.store.saveStep('crashedone', 'old-run', 'apply', 1, 0, { position: 0, op, state: 'done', updatedAt: at })).toBe(false);
  });

  it('never recovers a change this process is running', async () => {
    const f = world();
    f.accounts.set('11', account('11'));
    f.faults.set('own.setSchedulable', 'hang');
    const running = f.run('model_routing', [{ kind: 'own.setSchedulable', accountId: '11', accountName: 'acct-11', before: true, after: false, groupIds: ['1'] }]);
    await vi_waitFor(() => f.hangs.length === 1);
    expect(await f.executor.recover()).toBe(0);
    f.hangs[0]!();
    expect((await running).state).toBe('applied');
  });

  it('works out how a change stands from its steps', () => {
    const step = (state: 'done' | 'failed' | 'unknown' | 'planned', extra: object = {}) => ({ position: 0, op: testOps()[0]!, state, updatedAt: '', ...extra });
    expect(stateAfter('setup', 'apply', [step('done')])).toBe('applied');
    expect(stateAfter('price_test', 'apply', [step('done')])).toBe('final');
    expect(stateAfter('setup', 'apply', [step('done'), step('unknown')])).toBe('unknown');
    expect(stateAfter('setup', 'apply', [step('failed', { definite: true }), step('planned')])).toBe('failed');
    expect(stateAfter('setup', 'apply', [step('failed', { definite: false })])).toBe('stopped');
    expect(stateAfter('setup', 'apply', [step('done'), step('failed', { definite: true })])).toBe('stopped');
    expect(stateAfter('setup', 'undo', [step('done'), step('failed')])).toBe('undo_stopped');
    expect(stateAfter('setup', 'undo', [step('done')])).toBe('undone');
  });

  it('gives every change its own id', () => {
    const ids = new Set(Array.from({ length: 500 }, () => newChangeId()));
    expect(ids.size).toBe(500);
  });
});

/** Waits (in real time, briefly) until a condition holds. */
async function vi_waitFor(condition: () => boolean, timeoutMs = 2_000) {
  const until = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > until) throw new Error('Timed out waiting.');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

describe('the change service on the executor', () => {
  const scopeOf = (f: ReturnType<typeof world>): ChangeScope => ({ adminId: '1', adminName: 'Admin', own: { markStale: () => undefined } as unknown as OwnService, wires: () => f.wires });

  it('retries a stopped change from its first step not done, with the stored ops (the same Idempotency-Key)', async () => {
    const f = world();
    f.faults.set('2', 'refuse');
    const stopped = await f.run('setup', setupOps());
    expect(stopped.state).toBe('stopped');
    const changes = createChangeService({ store: f.store, executor: f.executor, settings: { mode: 'demo', writes: false, writeAllow: [] }, providers: async () => [], now: f.now });
    const plan = await changes.retryPlan(scopeOf(f), stopped.id);
    expect(plan.blocked).toBeNull();
    expect(plan.steps.map(step => step.position)).toEqual([2, 3, 4, 5, 6]);
    const retried = await changes.retry(scopeOf(f), stopped.id, { planHash: plan.hash!, clientToken: 'retry-click-000001' });
    expect(retried.state).toBe('applied');
    expect(f.sent.map(item => item.position)).toEqual([0, 1, 2, 2, 3, 4, 5, 6]);
    const change = (await f.store.getChange(stopped.id))!;
    // The retried create is the op the owner approved, Idempotency-Key and all.
    expect(change.steps.filter(step => step.position === 2).map(step => [step.attempt, step.state, (step.op as Extract<Op, { kind: 'own.createAccount' }>).idempotencyKey])).toEqual([[1, 'failed', 'kr-{changeId}-s2'], [2, 'done', 'kr-{changeId}-s2']]);
    // A resent click starts nothing.
    expect((await changes.retry(scopeOf(f), stopped.id, { planHash: plan.hash!, clientToken: 'retry-click-000001' })).id).toBe(stopped.id);
    expect(f.sent).toHaveLength(8);
  });

  it('runs a price test within today’s budgets: holds the cap while it runs, settles to what the panel charged, lists a key it could not delete', async () => {
    const f = world();
    await f.store.saveSettings({ usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {}, spend: { perTestUsd: 0.3, perProviderDayUsd: 0.4, globalDayUsd: 10 } }, 0);
    const hash = 'a'.repeat(64);
    const settled: number[] = [];
    const tests: TestHooks = {
      context: async () => ({ upstream: { id: 'panel', name: 'Fake Panel', platform: 'sub2api', apiAddresses: ['https://panel.example'], marketplace: false } }) as unknown as TestRunContext,
      plan: () => ({ kind: 'price_test', request: { items: [{ group: 'vip', model: 'm' }] }, ops: testOps(), plan: { steps: [], warnings: [], items: [{ group: 'vip', model: 'm' }], estimateUsd: 0.01, capUsd: 0.3, blocked: null, hash } as unknown as ProbeRunPlan }),
      finish: async ({ capUsd }) => { settled.push(capUsd); return { spentUsd: 0.25, spend: { state: 'known', usd: 0.25, raw: 0.25, from: ['logs'] }, result: { items: [], requests: 1 } }; },
    };
    const changes = createChangeService({ store: f.store, executor: f.executor, settings: { mode: 'demo', writes: false, writeAllow: [] }, providers: async () => [], now: f.now, tests });
    f.faults.set('2', 'refuse');
    const input = { items: [{ group: 'vip', model: 'm' }], maxSpendUsd: 5, planHash: hash, clientToken: 'probe-click-000001' };
    const reply = await changes.test(scopeOf(f), 'price_test', 'panel', input);
    // The cap is the per-test limit (the request asked for more), held while it runs, then settled to what the panel charged.
    expect(settled).toEqual([0.3]);
    expect(await f.store.spendToday(new Date(f.now()).toISOString().slice(0, 10))).toEqual({ globalUsd: 0.25, byProvider: { panel: 0.25 } });
    expect(reply).toMatchObject({ changeId: expect.any(String), leftover: [{ name: expect.stringMatching(/^kr-pt-/), keyId: expect.any(String) }] });
    const [change] = await f.store.listChanges();
    expect(change).toMatchObject({ kind: 'price_test', state: 'final', detail: '1 model · spend limit $0.30 · charged $0.25.' });
    expect(change!.pendingSpend).toBeUndefined();
    // The same click again starts nothing and answers as before.
    expect(await changes.test(scopeOf(f), 'price_test', 'panel', input)).toEqual(reply);
    expect(await f.store.listChanges()).toHaveLength(1);
    // $0.15 is left at this provider today: the next test is cut to it. Once that is spent, the one after is refused before anything is sent.
    const second = await changes.test(scopeOf(f), 'price_test', 'panel', { ...input, clientToken: 'probe-click-000002' });
    expect(second.changeId).not.toBe(reply.changeId);
    const sent = f.sent.length;
    await expect(changes.test(scopeOf(f), 'price_test', 'panel', { ...input, clientToken: 'probe-click-000003' })).rejects.toMatchObject({ status: 409, code: 'BUDGET_EXCEEDED' });
    expect(f.sent).toHaveLength(sent);
    // A changed preview is refused.
    await expect(changes.test(scopeOf(f), 'price_test', 'panel', { ...input, planHash: 'b'.repeat(64), clientToken: 'probe-click-000004' })).rejects.toMatchObject({ code: 'PLAN_CHANGED' });
  });

  it('books only what is known of a charge not known yet, never the cap, and keeps what a later read of the logs looks for', async () => {
    const f = world();
    const hash = 'a'.repeat(64);
    const pending = { upstreamName: 'Fake Panel', usdPerRaw: 1, knownRaw: 0.01, keys: [{ keyId: '9', name: 'kr-pt-x-2', billable: 1, noReply: true, capUsd: 0.2 }] };
    const tests: TestHooks = {
      context: async () => ({ upstream: { id: 'panel', name: 'Fake Panel', platform: 'sub2api', apiAddresses: ['https://panel.example'], marketplace: false } }) as unknown as TestRunContext,
      plan: () => ({ kind: 'price_test', request: { items: [{ group: 'vip', model: 'm' }] }, ops: testOps(), plan: { steps: [], warnings: [], items: [{ group: 'vip', model: 'm' }], estimateUsd: 0.01, capUsd: 0.5, blocked: null, hash } as unknown as ProbeRunPlan }),
      finish: async () => {
        const spend = { state: 'pending' as const, usd: 0.01, raw: 0.01, from: ['logs' as const], why: 'A reply did not finish; the charge shows once Fake Panel’s logs list it.', capUsd: 0.2 };
        return { spentUsd: 0.01, spend, pending, result: { items: [], requests: 2, spentUsd: 0.01, spentRaw: 0.01, spend } };
      },
    };
    const changes = createChangeService({ store: f.store, executor: f.executor, settings: { mode: 'demo', writes: false, writeAllow: [] }, providers: async () => [], now: f.now, tests });
    const reply = await changes.test(scopeOf(f), 'price_test', 'panel', { items: [{ group: 'vip', model: 'm' }], maxSpendUsd: 0.5, planHash: hash, clientToken: 'probe-click-000010' });
    const day = new Date(f.now()).toISOString().slice(0, 10);
    expect(await f.store.spendToday(day)).toEqual({ globalUsd: 0.01, byProvider: { panel: 0.01 } });
    expect(await f.store.pendingSpend('panel', day)).toEqual([expect.objectContaining({ changeId: reply.changeId, spentUsd: 0.01, pending: true })]);
    const change = (await f.store.getChange(reply.changeId as string))!;
    expect(change).toMatchObject({ detail: '1 model · spend limit $0.50 · charge not known yet ($0.01 so far).', pendingSpend: pending });
    const [entry] = await changes.log();
    expect(entry!.spend).toMatchObject({ state: 'pending', usd: 0.01, why: expect.stringContaining('logs list it') });
  });

  it('the log shows a never-made key’s steps as not needed, never failed, with no Check again or Clean up because of them (apikl, 5 Dec 2026)', async () => {
    const f = world();
    f.faults.set('1', 'slow');
    const timed = await f.run('price_test', twoKeyTestOps());
    const changes = createChangeService({ store: f.store, executor: f.executor, settings: { mode: 'demo', writes: false, writeAllow: [] }, providers: async () => [], now: f.now });
    const entry = (await changes.log()).find(item => item.id === timed.id)!;
    expect(entry.steps.map(step => step.notNeeded ? 'not needed' : step.state)).toEqual(['done', 'done', 'planned', 'not needed', 'done', 'done', 'not needed']);
    expect(entry.steps[3]).toMatchObject({ state: 'planned', notSent: true, message: 'Not needed: this key was never made.' });
    expect(entry.actions).toMatchObject({ check: false, cleanUp: false, retry: false, retryUndo: false });

    // A run logged before this fix kept that delete as failed ("An earlier step of this change did not make what this one needs"): it shows as not needed too.
    const at = new Date(f.now()).toISOString();
    const stepNotMade = 'An earlier step of this change did not make what this one needs. Press Check again, or Clean up.';
    const ops = twoKeyTestOps();
    const state = (position: number) => position <= 1 || position === 4 || position === 5 ? 'done' as const : position === 6 ? 'failed' as const : 'planned' as const;
    await f.store.createChange({
      id: 'oldrun0001', runId: 'run-9', clientToken: null, adminId: '1', adminName: 'Admin', kind: 'price_test', state: 'final', at, updatedAt: at,
      title: 'Price test on Fake Panel', detail: '', request: {}, hash: '0'.repeat(64), warnings: [], upstreamIds: ['panel'], groupIds: [], targets: [], undoneAt: null,
      steps: ops.map((op, position) => ({ position, op, state: state(position), updatedAt: at, run: 'apply', attempt: 1, ...(position === 0 ? { result: { id: '700', name: 'kr-pt-oldrun0001-1' } } : {}), ...(position === 6 ? { message: stepNotMade, notSent: true, definite: true } : {}) })),
    });
    const old = (await changes.log()).find(item => item.id === 'oldrun0001')!;
    expect(old.steps[6]).toMatchObject({ state: 'planned', notNeeded: true, message: 'Not needed: this key was never made.' });
    expect(old.steps.some(step => step.state === 'failed')).toBe(false);
    expect(old.actions).toMatchObject({ check: false, cleanUp: false });

    // A set-up that stopped before its account was made: a step on that account kept as failed shows as not needed; steps a Retry may still send stay "not sent".
    const setup = setupOps();
    await f.store.createChange({
      id: 'oldsetup01', runId: 'run-8', clientToken: null, adminId: '1', adminName: 'Admin', kind: 'setup', state: 'stopped', at, updatedAt: at,
      title: 'Use Fake Panel in claude', detail: '', request: {}, hash: '0'.repeat(64), warnings: [], upstreamIds: ['panel'], groupIds: ['1'], targets: [], undoneAt: null,
      steps: setup.map((op, position) => ({
        position, op, updatedAt: at, run: 'apply', attempt: 1,
        state: position <= 1 ? 'done' as const : position <= 3 ? 'failed' as const : 'planned' as const,
        ...(position === 0 ? { result: { id: '701', name: 'kr-claude-oldsetup01' } } : {}),
        ...(position === 2 ? { message: 'Refused by the fake.', definite: true } : position === 3 ? { message: stepNotMade, notSent: true, definite: true } : {}),
      })),
    });
    const stopped = (await changes.log()).find(item => item.id === 'oldsetup01')!;
    expect(stopped.steps.map(step => step.notNeeded ? 'not needed' : step.state)).toEqual(['done', 'done', 'failed', 'not needed', 'planned', 'planned', 'planned']);
    expect(stopped.steps[3]!.message).toBe('Not needed: this account was never made.');
    expect(stopped.actions).toMatchObject({ retry: true, check: false });
  });

  it('a reservation left by a run a restart cut off no longer holds today’s budget once the next change starts', async () => {
    const f = world();
    await f.store.saveSettings({ usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {}, spend: { perTestUsd: 0.3, perProviderDayUsd: 0.4, globalDayUsd: 10 } }, 0);
    const at = new Date(f.now()).toISOString();
    const day = at.slice(0, 10);
    // No change was ever kept for it, so nothing was sent: it is released to $0.
    await f.store.reserveSpend({ changeId: 'cutoff0001', upstreamId: 'panel', day, wantUsd: 0.3, minUsd: 0.01, perProviderDayUsd: 0.4, globalDayUsd: 10, at });
    expect((await f.store.spendToday(day)).byProvider.panel).toBe(0.3);
    // A run whose result was kept just before the server stopped, its budget not settled yet: the budget books what its result says, and its line stays (review).
    await f.store.reserveSpend({ changeId: 'cutoff0002', upstreamId: 'panel', day, wantUsd: 0.05, minUsd: 0.01, perProviderDayUsd: 0.4, globalDayUsd: 10, at });
    await f.store.createChange({
      id: 'cutoff0002', runId: 'run-9', clientToken: null, adminId: '1', adminName: 'Admin', kind: 'price_test', state: 'final', at, updatedAt: at, title: 'Price test on Fake Panel',
      detail: '1 model · spend limit $0.05 · charged $0.04.', request: {}, hash: '0'.repeat(64), warnings: [], upstreamIds: ['panel'], groupIds: [], targets: [], undoneAt: null, steps: [],
      testResult: { spentUsd: 0.04, spend: { state: 'known', usd: 0.04, raw: 0.04, from: ['logs'] } },
    });
    const hash = 'a'.repeat(64);
    const tests: TestHooks = {
      context: async () => ({ upstream: { id: 'panel', name: 'Fake Panel', platform: 'sub2api', apiAddresses: ['https://panel.example'], marketplace: false } }) as unknown as TestRunContext,
      plan: () => ({ kind: 'price_test', request: { items: [{ group: 'vip', model: 'm' }] }, ops: testOps(), plan: { steps: [], warnings: [], items: [{ group: 'vip', model: 'm' }], estimateUsd: 0.01, capUsd: 0.3, blocked: null, hash } as unknown as ProbeRunPlan }),
      finish: async ({ capUsd }) => ({ spentUsd: 0.02, spend: { state: 'known', usd: 0.02, raw: 0.02, from: ['logs'] }, result: { items: [], requests: 1, capUsd } }),
    };
    const changes = createChangeService({ store: f.store, executor: f.executor, settings: { mode: 'demo', writes: false, writeAllow: [] }, providers: async () => [], now: f.now, tests });
    const reply = await changes.test(scopeOf(f), 'price_test', 'panel', { items: [{ group: 'vip', model: 'm' }], maxSpendUsd: 0.3, planHash: hash, clientToken: 'probe-click-000011' });
    // The new test got the whole $0.30 (not the $0.10 the stale reservation left), and only what it was charged counts.
    expect(reply).toMatchObject({ capUsd: 0.3 });
    expect((await f.store.spendToday(day)).byProvider.panel).toBeCloseTo(0.06, 10);
    expect(await f.store.openReservations()).toEqual([]);
    expect(await f.store.pendingSpend('panel', day)).toEqual([]);
    const kept = (await f.store.getChange('cutoff0002'))!;
    expect(kept.detail).toBe('1 model · spend limit $0.05 · charged $0.04.');
    expect(kept.pendingSpend).toBeUndefined();
  });
});

describe('log lines', () => {
  const target = logger as unknown as Record<symbol, unknown>;
  const originalStream = target[pino.symbols.streamSym];
  const originalLevel = logger.level;
  afterEach(() => {
    target[pino.symbols.streamSym] = originalStream;
    logger.level = originalLevel;
  });
  /** Every line the BFF's logger writes from now on (a destination spy). */
  const captureLogs = () => {
    const lines: string[] = [];
    target[pino.symbols.streamSym] = { write: (line: string) => { lines.push(line); } };
    logger.level = 'debug';
    return lines;
  };

  it('a change logs each step from an allowlist: never a key, a reply or a panel’s text', async () => {
    const lines = captureLogs();
    const f = world();
    f.faults.set('2', 'refuse');
    const change = await f.run('setup', setupOps());
    expect(change.state).toBe('stopped');
    const steps = lines.map(line => JSON.parse(line) as Record<string, unknown>).filter(line => line.scope === 'upstreams-change');
    expect(steps.length).toBeGreaterThanOrEqual(3);
    for (const step of steps) {
      expect(Object.keys(step).filter(key => !['level', 'time', 'pid', 'hostname', 'service', 'msg'].includes(key)).sort())
        .toEqual(expect.arrayContaining(['changeId', 'kind', 'op', 'position', 'scope', 'state']));
      for (const key of Object.keys(step)) expect(['level', 'time', 'pid', 'hostname', 'service', 'msg', 'scope', 'changeId', 'kind', 'position', 'op', 'state', 'upstreamId', 'status']).toContain(key);
    }
    for (const line of lines) {
      expect(line).not.toContain('k1.sealed');
      expect(line).not.toContain('sk-');
      expect(line).not.toContain('Refused by the fake.');
    }
  });

  it('a failed key match logs the error’s class and code, never its message from a panel or a key', () => {
    const lines = captureLogs();
    const secret = `sk-${'a1B2'.repeat(10)}`;
    const quoted = Object.assign(new Error(`Panel answered <html>Welcome to Lumen API</html> for ${secret}`), { code: 'ECONNRESET' });
    logKeyMatchFailure(quoted);
    logKeyMatchFailure(new SyntaxError('Unexpected token '<', "<html>Welcome to Lumen" is not valid JSON'));
    logKeyMatchFailure(`a thrown string with ${secret}`);
    // A bug in this code keeps the engine's own words, scrubbed.
    logKeyMatchFailure(new TypeError(`Cannot read properties of undefined (reading 'match') ${secret}`));
    const failures = lines.map(line => (JSON.parse(line) as { scope: string; failure: unknown }));
    expect(failures.map(line => line.scope)).toEqual(Array(4).fill('upstreams-keys'));
    expect(failures.map(line => line.failure)).toEqual([
      { name: 'Error', code: 'ECONNRESET' },
      { name: 'SyntaxError' },
      { name: 'Error' },
      { name: 'TypeError', message: "Cannot read properties of undefined (reading 'match') sk-…" },
    ]);
    for (const line of lines) {
      expect(line).not.toContain(secret);
      expect(line).not.toContain('Lumen');
    }
  });
});
