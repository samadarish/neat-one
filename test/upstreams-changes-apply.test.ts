import { describe, expect, it, vi } from 'vitest';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore } from '../apps/bff/src/upstreams/store';
import { OwnService } from '../apps/bff/src/upstreams/own';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import type { ChangeRequest } from '@kineticrouter/portal-contract/upstreams';
import { createChangeService, type ChangeScope } from '../apps/bff/src/upstreams/changes';
import { createExecutor } from '../apps/bff/src/upstreams/executor';
import { FakeSub2Api } from '../apps/bff/src/upstreams/fixtures/fake-sub2api';
import type { HandlerRegistry, Op, OpHandler } from '../apps/bff/src/upstreams/ops';
import { DemoOwnGateway } from '../apps/bff/src/upstreams/own-gateway';
import { createOwnHandlers } from '../apps/bff/src/upstreams/own-writer';
import { changesWorld } from './fixtures/upstreams-changes';

/** Each test builds the whole demo world (changesWorld): about 1.5-2 s alone, past 9 s on a busy machine. The default 5 s limit then fails a test that is only slow. An explicit limit, not a weaker check: what each test asserts is unchanged. */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/*
 * Applying, logging and undoing changes in demo mode, the way the dashboard
 * makes them: a preview with its hash, then the executor sends each step to
 * the sample Sub2API (FakeSub2Api) and the sample panels (FakePanels), and
 * the pages read back what changed.
 */

describe('choosing providers per model', () => {
  const now = Date.UTC(2026, 10, 30, 18);
  it('routes one model of a group to the providers you choose, one or several, and back to auto', async () => {
    const w = await changesWorld(now);
    const groupId = (await w.group('claude-max')).group.id;

    const before = await w.row('claude-max', 'claude-sonnet-5-5');
    expect(before.routingMode).toBe('auto');
    // Every provider group that sells it, cheapest first, with whether you have an account there.
    expect(before.options.length).toBeGreaterThan(2);
    expect(before.options.map(option => option.realBlended)).toEqual([...before.options.map(option => option.realBlended)].sort((left, right) => (left ?? Infinity) - (right ?? Infinity)));
    expect(before.options.find(option => option.upstreamId === 'harbor-relay' && option.group === 'claude-pro')!.account).toBe('yes');
    expect(before.options.find(option => option.upstreamId === 'lumen-api' && option.group === 'svip')!.account).toBe('no');

    const route = (model: string, sources: Array<{ upstreamId: string; group: string; role: 'on' | 'backup' }> | null) => w.apply({ kind: 'model_routing', groupId, model, sources });
    // Lumen has no account in claude-max: the change sets one up (key, account born expired, routing, switched on last).
    expect((await route('claude-sonnet-5-5', [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }])).state).toBe('applied');
    const single = await w.row('claude-max', 'claude-sonnet-5-5');
    expect(single).toMatchObject({ routingMode: 'model', coverage: 'full', unknownShare: 0 });
    // harbor-claude-pro also serves claude, so its model list stays: read back from Sub2API it is the fallback, as the plan warned.
    expect(single.sources).toEqual([
      expect.objectContaining({ upstreamId: 'lumen-api', group: 'svip', share: 100, role: 'on' }),
      expect.objectContaining({ upstreamId: 'harbor-relay', group: 'claude-pro', share: 0, role: 'backup' }),
    ]);
    expect(single.costBlended).toBe(single.options.find(option => option.upstreamId === 'lumen-api' && option.group === 'svip')!.realBlended);
    // Other models of the group keep their own routing.
    expect((await w.row('claude-max', 'claude-opus-5-5')).routingMode).toBe('auto');

    // Several providers: no split is set, so the cost is their average.
    expect((await route('claude-sonnet-5-5', [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }, { upstreamId: 'harbor-relay', group: 'claude-pro', role: 'on' }])).state).toBe('applied');
    const several = await w.row('claude-max', 'claude-sonnet-5-5');
    expect(several.sources.map(source => source.share)).toEqual([50, 50]);
    const cost = (upstreamId: string, providerGroup: string) => several.options.find(option => option.upstreamId === upstreamId && option.group === providerGroup)!.realBlended!;
    expect(several.costBlended).toBeCloseTo((cost('lumen-api', 'svip') + cost('harbor-relay', 'claude-pro')) / 2, 4);

    await expect(route('claude-sonnet-5-5', [{ upstreamId: 'harbor-relay', group: 'codex', role: 'on' }])).rejects.toThrow(/does not offer/);
    await expect(route('gpt-6-luna', [{ upstreamId: 'harbor-relay', group: 'codex', role: 'on' }])).rejects.toThrow(/does not sell/);

    expect((await route('claude-sonnet-5-5', null)).state).toBe('applied');
    // Sub2API decides again. The account made for Lumen stays in the group with no traffic yet, so it counts at an equal share.
    const handedBack = await w.row('claude-max', 'claude-sonnet-5-5');
    expect(handedBack).toMatchObject({ routingMode: 'auto', routingRule: null });
    expect(handedBack.sources.find(source => source.upstreamId === 'lumen-api')!.share).toBeCloseTo(100 / 3, 0);
    expect(handedBack.costBlended).toBeLessThan(before.costBlended!);
  });
});

describe('on, backup and off, applied', () => {
  const now = Date.UTC(2026, 10, 30, 18);
  const lumen = { upstreamId: 'lumen-api', group: 'svip' }, harbor = { upstreamId: 'harbor-relay', group: 'claude-pro' };

  it('costs a model at the providers that are on, and keeps a backup out of the cost', async () => {
    const w = await changesWorld(now);
    const groupId = (await w.group('claude')).group.id;
    expect((await w.apply({ kind: 'model_routing', groupId, model: 'claude-sonnet-5-5', sources: [{ ...lumen, role: 'on' }, { ...harbor, role: 'backup' }] })).state).toBe('applied');
    const after = await w.row('claude', 'claude-sonnet-5-5');
    expect(after.sources).toEqual([expect.objectContaining({ ...lumen, role: 'on', share: 100 }), expect.objectContaining({ ...harbor, role: 'backup', share: 0 })]);
    expect(after.costBlended).toBe(after.options.find(option => option.upstreamId === 'lumen-api' && option.group === 'svip')!.realBlended);
    expect(after.coverage).toBe('full');
  });
});

describe('setting a provider up in one of your groups, applied', () => {
  const now = Date.UTC(2026, 10, 30, 18);
  const request = (groupId: string, start: 'main' | 'shared' | 'backup' = 'main') => ({ kind: 'setup' as const, upstreamId: 'lumen-api', group: 'svip', groupId, models: ['claude-sonnet-5-5', 'claude-opus-5-5'], start });

  it('makes the key, the account and the routing, and undoes them', async () => {
    const w = await changesWorld(now);
    const groupId = (await w.group('claude-max')).group.id;
    const before = await w.row('claude-max', 'claude-sonnet-5-5');
    const plan = await w.changes.plan(w.scope, request(groupId));

    const change = await w.changes.apply(w.scope, { request: request(groupId), planHash: plan.hash!, clientToken: w.token() });
    expect(change).toMatchObject({ kind: 'setup', state: 'applied', undo: { possible: true }, actions: expect.objectContaining({ undo: true }) });
    // The log keeps what it was planned from, so Try again can preview it afresh.
    expect(change.request).toEqual(request(groupId));
    const made = (await w.platform()).accounts.find(account => account.name.startsWith('lumen-api-svip-claude-max-'))!;
    expect(made).toMatchObject({ groupIds: [groupId], platform: 'anthropic', baseUrl: 'https://cdn.lumenapi.example', schedulable: true, match: { upstreamId: 'lumen-api', group: 'svip', groupSource: 'created' } });
    expect(made.madeHere).toMatchObject({ keyName: expect.stringMatching(/^kr-claude-max-[a-z0-9]{10}$/), models: ['claude-sonnet-5-5', 'claude-opus-5-5'] });
    // The key itself is never shown: four characters of it at most.
    expect(made.madeHere!.keyHint.replace(/^sk-…/, '')).toHaveLength(4);
    expect(JSON.stringify(await w.platform())).not.toMatch(/sk-[A-Za-z0-9]{16,}/);
    const after = await w.row('claude-max', 'claude-sonnet-5-5');
    expect(after.sources.map(source => `${source.upstreamId}:${source.role}`)).toEqual(['lumen-api:on', 'harbor-relay:backup']);
    expect(after.margin.blended).toBe(plan.effects[0]!.after.marginPct);
    expect(after.options.find(option => option.upstreamId === 'lumen-api' && option.group === 'svip')!.account).toBe('yes');
    // Doing it twice has nothing left to do.
    await expect(w.changes.apply(w.scope, { request: request(groupId), planHash: (await w.changes.plan(w.scope, request(groupId))).hash!, clientToken: w.token() })).rejects.toMatchObject({ code: 'NOTHING_TO_CHANGE' });

    // Undo: the account is paused, the routing goes back, then the account and the key are deleted.
    expect(change.undo.steps.map(step => step.call)).toEqual([
      `POST /api/v1/admin/accounts/${made.id}/schedulable`, `PUT /api/v1/admin/groups/${groupId}`, `DELETE /api/v1/admin/accounts/${made.id}`, expect.stringMatching(/^DELETE \/api\/token\/\d+$/),
    ]);
    // Once made, the key and the account are named in the log as they really are, not with the preview's "…".
    expect(change.steps.find(step => step.text.startsWith('Create a key named'))!.text).toContain(made.madeHere!.keyName);
    expect(change.steps.find(step => step.text.startsWith('Create the account'))!.text).toContain(made.name);
    // Each undo step names the account by its real name, as Sub2API shows it (never "{changeId6}").
    expect(change.undo.steps[0]!.text).toBe(`Pause ${made.name}`);
    expect((await w.changes.undoPlan(w.scope, change.id)).steps.map(step => step.text).slice(0, 3)).toEqual([`Pause ${made.name}`, expect.any(String), `Delete the account ${made.name}`]);
    const undone = await w.undo(change.id);
    expect(undone).toMatchObject({ state: 'undone', undo: { possible: false } });
    expect(undone.undoRun?.[0]?.text).toBe(`Pause ${made.name}`);
    expect(JSON.stringify(undone)).not.toContain('{changeId');
    expect((await w.platform()).accounts.find(account => account.id === made.id)).toBeUndefined();
    expect(await w.row('claude-max', 'claude-sonnet-5-5')).toMatchObject({ routingMode: 'auto', costBlended: before.costBlended });
    await expect(w.changes.undo(w.scope, change.id, { planHash: (await w.changes.undoPlan(w.scope, change.id)).hash, clientToken: w.token() })).rejects.toThrow(/Already undone/);
  });

  it('starts as a backup, and adds a model to an account it made earlier only when ticked', async () => {
    const w = await changesWorld(now);
    const groupId = (await w.group('claude-max')).group.id;
    expect((await w.apply({ ...request(groupId, 'backup'), models: ['claude-sonnet-5-5'] })).state).toBe('applied');
    const made = (await w.platform()).accounts.find(account => account.name.startsWith('lumen-api-svip-claude-max-'))!;
    expect(made.madeHere!.models).toEqual(['claude-sonnet-5-5']);
    // Switching it on for another model later reuses the account and its key, once "Add" is ticked.
    const ask = { kind: 'model_routing' as const, groupId, model: 'claude-opus-5-5', sources: [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' as const }] };
    const untick = await w.own.plan(ask);
    expect(untick.steps).toEqual([]);
    expect(untick.needsConfirm?.map(item => item.kind)).toEqual(['add_models']);
    const more = await w.own.plan({ ...ask, allowAddModels: true });
    expect(more.steps.map(step => step.text)).toEqual([
      `Add claude-opus-5-5 to ${made.name}’s model list`,
      expect.stringMatching(/^In claude-max, send claude-opus-5-5 to Lumen API · svip first/),
    ]);
    // harbor-claude-pro also serves the claude group, so its list is left alone.
    expect(more.warnings.join(' ')).toMatch(/also serves your claude group/);
    expect((await w.row('claude-max', 'claude-opus-5-5')).routingMode).toBe('auto');
  });

  it('will not create a key while the provider’s sign-in fails', async () => {
    const w = await changesWorld(now);
    const gemini = (await w.group('gemini')).group.id;
    const plan = await w.changes.plan(w.scope, { kind: 'setup', upstreamId: 'pine-proxy', group: 'default', groupId: gemini, models: ['gemini-2.5-pro'], start: 'shared' });
    expect(plan.blocked).toMatch(/sign-in is failing/);
    await expect(w.changes.apply(w.scope, { request: { kind: 'setup', upstreamId: 'pine-proxy', group: 'default', groupId: gemini, models: ['gemini-2.5-pro'], start: 'shared' }, planHash: plan.hash!, clientToken: w.token() }))
      .rejects.toMatchObject({ code: 'CHANGE_BLOCKED' });
    expect(await w.store.listChanges()).toEqual([]);
  });
});

describe('the change log', () => {
  const now = Date.UTC(2026, 10, 30, 18);
  it('lists every change newest first, and undoes a later change to the same thing first', async () => {
    const w = await changesWorld(now);
    const groupId = (await w.group('claude-max')).group.id;
    expect(await w.changes.log()).toEqual([]);
    const setup = await w.apply({ kind: 'setup', upstreamId: 'lumen-api', group: 'svip', groupId, models: ['claude-sonnet-5-5'], start: 'main' });
    w.tick(60_000);
    const routing = await w.apply({ kind: 'model_routing', groupId, model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }, { upstreamId: 'harbor-relay', group: 'claude-pro', role: 'on' }] });
    expect((await w.changes.log()).map(change => change.id)).toEqual([routing.id, setup.id]);
    // Undoing the set-up now would overwrite the routing chosen after it.
    expect((await w.changes.log())[1]!.undo).toMatchObject({ possible: false, reason: expect.stringContaining('first') });
    await expect(w.undo(setup.id)).rejects.toThrow(/first/);
    expect((await w.undo(routing.id)).state).toBe('undone');
    expect((await w.row('claude-max', 'claude-sonnet-5-5')).sources.map(source => source.role)).toEqual(['on', 'backup']);
    expect((await w.undo(setup.id)).state).toBe('undone');
    expect((await w.row('claude-max', 'claude-sonnet-5-5')).routingMode).toBe('auto');
    expect((await w.changes.log()).map(change => change.state)).toEqual(['undone', 'undone']);
  });

  it('logs address switches with an undo, and price tests without one', async () => {
    const w = await changesWorld(now);
    const was = (await w.account('harbor-claude-pro'))!.baseUrl;
    const move = { kind: 'accounts_route' as const, accountIds: ['102'], url: 'https://hk.harbor-relay.example' };
    expect((await w.apply(move)).state).toBe('applied');
    const [moved] = await w.changes.log();
    expect(moved).toMatchObject({ kind: 'accounts_route', undo: { possible: true }, steps: [expect.objectContaining({ call: 'POST /api/v1/admin/accounts/bulk-update', state: 'done' })] });
    expect((await w.account('harbor-claude-pro'))!.baseUrl).toBe('https://hk.harbor-relay.example');
    expect((await w.undo(moved!.id)).state).toBe('undone');
    expect((await w.account('harbor-claude-pro'))!.baseUrl).toBe(was);
    // Moving to the address it already uses changes nothing, so nothing more is logged.
    expect((await w.apply(move)).state).toBe('applied');
    const already = await w.changes.plan(w.scope, move);
    expect(already.steps).toEqual([]);
    await expect(w.changes.apply(w.scope, { request: move, planHash: already.hash!, clientToken: w.token() })).rejects.toMatchObject({ code: 'NOTHING_TO_CHANGE' });
    expect(await w.changes.log()).toHaveLength(2);

    const plan = await w.service.probePlan('orbit-gate');
    const items = plan.candidates.filter(item => item.reason === 'missing').slice(0, 2).map(({ group, model }) => ({ group, model }));
    const preview = await w.changes.testPlan(w.scope, 'price_test', 'orbit-gate', { items, maxSpendUsd: 0.5 });
    const result = await w.changes.test(w.scope, 'price_test', 'orbit-gate', { items, maxSpendUsd: 0.5, planHash: preview.hash, clientToken: w.token() });
    expect(result).toMatchObject({ leftover: [], keys: { deleted: true } });
    expect((await w.changes.log())[0]).toMatchObject({ kind: 'price_test', state: 'final', undo: { possible: false, reason: expect.stringContaining('already paid') }, actions: expect.objectContaining({ undo: false, cleanUp: false }) });
  });
});

// ---------------------------------------------------------------- Stage 3: the change log over the executor (design 7, 11, 12)

/**
 * Stage 3's ChangeService on the demo's parts: the sample providers, the
 * sample Sub2API as FakeSub2Api (the reads show what was written to it), the
 * own.* handlers of own-writer.ts, and stub provider handlers (no provider op
 * is sent by these tests). Nothing here reaches a network.
 */
async function stage3(now = Date.UTC(2026, 10, 30, 18)) {
  let clock = now;
  const store = new MemoryUpstreamStore();
  const service = new UpstreamService(store, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
  await service.seed(now);
  const fake = new FakeSub2Api({ now: () => clock });
  const gateway = new DemoOwnGateway(fake);
  const own = new OwnService(service, () => 0, { gateway: () => gateway, demo: true, now: () => clock });
  await own.refresh(now, true);
  const refuse: OpHandler<Op> = { check: async () => { throw new Error('No provider op in these tests.'); }, send: async () => { throw new Error('unused'); }, readBack: async () => { throw new Error('unused'); }, inverse: () => [] };
  const handlers = { ...createOwnHandlers(), 'provider.createKey': refuse, 'provider.checkKey': refuse, 'provider.deleteKey': refuse, 'provider.sendTests': refuse, 'provider.readTestLogs': refuse } as unknown as HandlerRegistry;
  const executor = createExecutor({ store, handlers, keys: { seal: () => 'k1.x', open: () => { throw new Error('unused'); } }, now: () => clock, wait: async () => undefined, setKeyChoice: (id, value) => own.setMadeKeyChoice(id, value) });
  const changes = createChangeService({ store, executor, settings: { mode: 'demo', writes: false, writeAllow: [] }, providers: () => store.listProviders(), now: () => clock });
  const scope: ChangeScope = { adminId: '1', adminName: 'Admin', own, wires: () => ({ own: fake, panel: () => { throw new Error('No panel in these tests.'); } }) };
  let clicks = 0;
  const token = () => `click-${String(++clicks).padStart(12, '0')}`;
  /** Previews a change and applies exactly what was shown. */
  const apply = async (request: ChangeRequest) => {
    const plan = await changes.plan(scope, request);
    expect(plan.blocked).toBeNull();
    return changes.apply(scope, { request, planHash: plan.hash!, clientToken: token() });
  };
  const undo = async (id: string, confirm?: boolean) => {
    const plan = await changes.undoPlan(scope, id);
    return changes.undo(scope, id, { planHash: plan.hash, clientToken: token(), ...(confirm ? { confirm } : {}) });
  };
  const account = async (id: string) => (await fake.request('GET', `admin/accounts/${id}`)) as { credentials: { base_url: string } };
  const group = async (id: string) => (await fake.request('GET', `admin/groups/${id}`)) as { model_routing: Record<string, number[]> | null; model_routing_enabled: boolean };
  return { store, service, fake, own, changes, scope, apply, undo, token, account, group, tick: (ms: number) => { clock += ms; } };
}

describe('Stage 3 changes: apply, log and undo through the executor', () => {
  const move = { kind: 'accounts_route' as const, accountIds: ['102'], url: 'https://hk.harbor-relay.example' };

  it('switches an address with the preview’s hash, logs each request, and undoes it', async () => {
    const f = await stage3();
    const was = (await f.account('102')).credentials.base_url;
    const change = await f.apply(move);
    expect(change).toMatchObject({ kind: 'accounts_route', state: 'applied', actions: expect.objectContaining({ undo: true }), adminName: 'Admin' });
    expect(change.steps).toEqual([expect.objectContaining({ state: 'done', call: 'POST /api/v1/admin/accounts/bulk-update' })]);
    expect((await f.account('102')).credentials.base_url).toBe('https://hk.harbor-relay.example');
    // The log lists it with its steps; the console finds it again by the click's token.
    const [listed] = await f.changes.log();
    expect(listed).toMatchObject({ id: change.id, state: 'applied' });

    const plan = await f.changes.undoPlan(f.scope, change.id);
    expect(plan).toMatchObject({ label: 'Undo', refused: [], blocked: null });
    expect(plan.steps[0]).toMatchObject({ change: { now: 'hk.harbor-relay.example', after: new URL(was).host } });
    const undone = await f.undo(change.id);
    expect(undone).toMatchObject({ state: 'undone', undoRun: [expect.objectContaining({ state: 'done' })] });
    expect((await f.account('102')).credentials.base_url).toBe(was);
  });

  it('starts nothing when the same click is sent twice, and finds the change by its token', async () => {
    const f = await stage3();
    const plan = await f.changes.plan(f.scope, move);
    const input = { request: move, planHash: plan.hash!, clientToken: 'the-same-click-0001' };
    const first = await f.changes.apply(f.scope, input);
    const again = await f.changes.apply(f.scope, input);
    expect(again.id).toBe(first.id);
    expect(await f.store.listChanges()).toHaveLength(1);
    expect((await f.changes.log({ client: 'the-same-click-0001', adminId: '1' })).map(item => item.id)).toEqual([first.id]);
    expect(await f.changes.log({ client: 'another-click-00001', adminId: '1' })).toEqual([]);
  });

  it('answers 409 PLAN_CHANGED when your Sub2API changed since the preview, and sends nothing', async () => {
    const f = await stage3();
    const plan = await f.changes.plan(f.scope, move);
    await f.fake.request('POST', 'admin/accounts/bulk-update', { account_ids: [102], credentials: { base_url: 'https://api.harbor-relay.example/v1' } });
    await expect(f.changes.apply(f.scope, { request: move, planHash: plan.hash!, clientToken: f.token() })).rejects.toMatchObject({ status: 409, code: 'PLAN_CHANGED' });
    expect(await f.store.listChanges()).toEqual([]);
  });

  it('answers 409 CHANGE_RUNNING, naming who holds the lock, while another change runs', async () => {
    const f = await stage3();
    const plan = await f.changes.plan(f.scope, move);
    const lease = (await f.store.tryWriteLock({ adminId: '2', adminName: 'Other admin', title: 'Something', since: '2026-11-30T18:00:00.000Z' }))!;
    await expect(f.changes.apply(f.scope, { request: move, planHash: plan.hash!, clientToken: f.token() })).rejects.toMatchObject({ status: 409, code: 'CHANGE_RUNNING', details: { admin: 'Other admin' } });
    await lease.release();
    expect((await f.changes.apply(f.scope, { request: move, planHash: plan.hash!, clientToken: f.token() })).state).toBe('applied');
  });

  it('refuses to undo a value changed since, naming it, and writes nothing', async () => {
    const f = await stage3();
    const change = await f.apply(move);
    await f.fake.request('POST', 'admin/accounts/bulk-update', { account_ids: [102], credentials: { base_url: 'https://by-hand.harbor-relay.example' } });
    const plan = await f.changes.undoPlan(f.scope, change.id);
    expect(plan.refused).toEqual([expect.objectContaining({ field: 'base_url', expected: 'https://hk.harbor-relay.example', now: 'https://by-hand.harbor-relay.example' })]);
    await expect(f.changes.undo(f.scope, change.id, { planHash: plan.hash, clientToken: f.token() })).rejects.toMatchObject({ status: 409, code: 'UNDO_REFUSED', details: { refused: plan.refused } });
    expect((await f.account('102')).credentials.base_url).toBe('https://by-hand.harbor-relay.example');
  });

  it('keeps one routing key per change: a later change to another model does not block undoing the first', async () => {
    const f = await stage3();
    const claude = '11';
    const sonnet = await f.apply({ kind: 'model_routing', groupId: claude, model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }] });
    expect(sonnet.state).toBe('applied');
    expect((await f.group(claude)).model_routing).toEqual({ 'claude-sonnet-5-5': [101] });
    // Lumen stays as a backup: switching it off would need its empty model list written out in full.
    const opus = await f.apply({ kind: 'model_routing', groupId: claude, model: 'claude-opus-5-5', sources: [{ upstreamId: 'harbor-relay', group: 'claude-pro', role: 'on' }, { upstreamId: 'lumen-api', group: 'svip', role: 'backup' }] });
    expect(opus.state).toBe('applied');
    expect((await f.group(claude)).model_routing).toEqual({ 'claude-sonnet-5-5': [101], 'claude-opus-5-5': [102] });
    // Undoing the first is not blocked by the second, and keeps Model Routing on for the rule added since.
    const plan = await f.changes.undoPlan(f.scope, sonnet.id);
    expect(plan.blocked).toBeNull();
    expect(plan.warnings.join(' ')).toMatch(/Model Routing stays on in claude: rules for claude-opus-5-5 were added since/);
    expect((await f.undo(sonnet.id)).state).toBe('undone');
    const after = await f.group(claude);
    expect(after.model_routing).toEqual({ 'claude-opus-5-5': [102] });
    expect(after.model_routing_enabled).toBe(true);
  });

  it('blocks undoing a change while a later one to the same model is not undone', async () => {
    const f = await stage3();
    const first = await f.apply({ kind: 'model_routing', groupId: '11', model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }] });
    const second = await f.apply({ kind: 'model_routing', groupId: '11', model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'harbor-relay', group: 'claude-pro', role: 'on' }, { upstreamId: 'lumen-api', group: 'svip', role: 'backup' }] });
    const plan = await f.changes.undoPlan(f.scope, first.id);
    expect(plan.blocked).toMatchObject({ changeId: second.id, title: second.title });
    await expect(f.changes.undo(f.scope, first.id, { planHash: plan.hash, clientToken: f.token() })).rejects.toMatchObject({ status: 409, code: 'UNDO_BLOCKED', details: { changeId: second.id } });
    expect((await f.changes.log()).find(item => item.id === first.id)!.actions).toMatchObject({ undo: false });
  });

  it('lists what a provider still has, so it cannot be deleted while a change naming it can be undone', async () => {
    const f = await stage3();
    const change = await f.apply({ kind: 'model_routing', groupId: '11', model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }] });
    expect(await f.changes.usage('lumen-api')).toEqual([{ kind: 'change', id: change.id, name: change.title }]);
    await f.undo(change.id);
    expect(await f.changes.usage('lumen-api')).toEqual([]);
  });

  it('refuses a kind or a panel type that is not switched on, before anything is read', async () => {
    const f = await stage3();
    const executor = createExecutor({ store: f.store, handlers: {} as HandlerRegistry, keys: { seal: () => '', open: () => { throw new Error('unused'); } } });
    const off = createChangeService({ store: f.store, executor, settings: { mode: 'live', writes: true, writeAllow: [], writeKinds: ['accounts_route'], writePlatforms: ['sub2api'] }, providers: () => f.store.listProviders() });
    expect(() => off.gateKind('setup')).toThrow(expect.objectContaining({ code: 'UPSTREAM_WRITE_KIND_OFF' }));
    expect(() => off.gateKind('speed_test')).toThrow(expect.objectContaining({ code: 'UPSTREAM_WRITE_KIND_OFF' }));
    expect(() => off.gateKind('accounts_route')).not.toThrow();
    await expect(off.gateProviders(['lumen-api'])).rejects.toMatchObject({ code: 'UPSTREAM_WRITE_PLATFORM_OFF' });
  });
});

describe('deleting accounts that serve nothing, applied', () => {
  const now = Date.UTC(2026, 10, 30, 18);
  const SONNET = 'claude-sonnet-5-5';
  /** Lumen set up in claude-max for Sonnet alone: an account and a key made here. */
  async function lumenSetUp(options: Parameters<typeof changesWorld>[1] = {}) {
    const w = await changesWorld(now, options);
    const groupId = (await w.group('claude-max')).group.id;
    const setup = await w.apply({ kind: 'setup', upstreamId: 'lumen-api', group: 'svip', groupId, models: [SONNET], start: 'shared' });
    expect(setup.state).toBe('applied');
    const made = (await w.platform()).accounts.find(account => account.name.startsWith('lumen-api-svip-claude-max-'))!;
    expect(made.madeHere).toBeDefined();
    return { w, groupId, setup, made };
  }

  it('deletes the account and the key it made when its last model is switched off; undo puts back only the rest', async () => {
    const { w, groupId, setup, made } = await lumenSetUp();
    const off: ChangeRequest = { kind: 'model_routing', groupId, model: SONNET, sources: [{ upstreamId: 'harbor-relay', group: 'claude-pro', role: 'on' }] };
    const preview = await w.changes.plan(w.scope, off);
    expect(preview.steps.map(step => step.text).slice(-3)).toEqual([`Pause ${made.name}: ${SONNET} is the last model it serves, so it is deleted`, `Delete the account ${made.name}`, `Delete the key ${made.madeHere!.keyName}, made here for ${made.name}`]);
    expect(preview.warnings.join(' ')).toMatch(/A delete cannot be undone/);

    const change = await w.apply(off);
    expect(change.state).toBe('applied');
    expect(w.fake.account(made.id)).toBeUndefined();
    expect((await w.platform()).accounts.some(account => account.id === made.id)).toBe(false);
    // Lumen's panel no longer lists the key, so nothing made by the set-up is kept any more.
    expect((await w.store.listMadeItems()).filter(item => item.changeId === setup.id).map(item => item.state)).toEqual(['removed']);
    expect(change.upstreamIds).toEqual(expect.arrayContaining(['harbor-relay', 'lumen-api']));
    expect((await w.row('claude-max', SONNET)).sources.map(source => `${source.upstreamId}:${source.role}`)).toEqual(['harbor-relay:on']);

    // The rest can be undone: the routing goes back; the account stays deleted, and the undo says so.
    expect(change.undo.possible).toBe(true);
    const undo = await w.changes.undoPlan(w.scope, change.id);
    expect(undo.warnings).toEqual(expect.arrayContaining([`${made.name} was deleted, and a delete cannot be undone.`]));
    expect(undo.steps.map(step => step.call)).toEqual([`PUT /api/v1/admin/groups/${groupId}`]);
    expect((await w.undo(change.id)).state).toBe('undone');
    expect(w.fake.account(made.id)).toBeUndefined();
  });

  it('deletes paused accounts you pick with the keys made for them, as a change that cannot be undone', async () => {
    const { w, made } = await lumenSetUp();
    // Paused, as switching off left accounts before 12 Dec 2026.
    w.fake.editAccount(made.id, { schedulable: false });
    await w.own.refresh(w.now(), true);
    const change = await w.apply({ kind: 'remove_accounts', accountIds: [made.id] });
    expect(change).toMatchObject({
      kind: 'remove_accounts', state: 'applied', title: `Delete ${made.name}`,
      undo: { possible: false, reason: expect.stringMatching(/^Deleted accounts and keys cannot be brought back/) }, actions: expect.objectContaining({ undo: false }),
    });
    expect(change.steps.map(step => [step.text, step.state])).toEqual([[`Delete the account ${made.name}`, 'done'], [`Delete the key ${made.madeHere!.keyName}, made here for ${made.name}`, 'done']]);
    expect(w.fake.account(made.id)).toBeUndefined();
    expect((await w.store.listMadeItems()).every(item => item.state === 'removed')).toBe(true);
    expect((await w.changes.undoPlan(w.scope, change.id)).blocked?.reason).toMatch(/^Deleted accounts and keys cannot be brought back/);
    // An account that is on is refused: it may still serve customers.
    const running = (await w.platform()).accounts.find(account => account.schedulable !== false)!;
    expect((await w.changes.plan(w.scope, { kind: 'remove_accounts', accountIds: [running.id] })).blocked).toMatch(/is not paused, so it may still serve customers/);
  });

  it('counts as a change of who serves a model for UPSTREAMS_WRITE_KINDS', async () => {
    const { w, made } = await lumenSetUp({ settings: { writeKinds: ['setup'] } });
    w.fake.editAccount(made.id, { schedulable: false });
    await w.own.refresh(w.now(), true);
    const request: ChangeRequest = { kind: 'remove_accounts', accountIds: [made.id] };
    const plan = await w.changes.plan(w.scope, request);
    await expect(w.changes.apply(w.scope, { request, planHash: plan.hash!, clientToken: w.token() })).rejects.toThrow(/Changes to who serves a model are not switched on/);
    expect(w.fake.account(made.id)).toBeDefined();
  });
});
