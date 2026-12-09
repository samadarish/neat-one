import { describe, expect, it, vi } from 'vitest';
import type { ChangeRequest } from '@kineticrouter/portal-contract/upstreams';
import { createChangeService } from '../apps/bff/src/upstreams/changes';
import { changeErrors } from '../apps/bff/src/upstreams/errors';
import { STOP } from '../apps/bff/src/upstreams/executor';
import { GROUP_CHECK_PATH } from '../apps/bff/src/upstreams/own-gateway';
import { MemoryUpstreamStore } from '../apps/bff/src/upstreams/store';
import { changesWorld } from './fixtures/upstreams-changes';

/** Each test builds the whole demo world (changesWorld), which takes several seconds on a busy machine; the default 5 s limit then fails a test that is only slow. An explicit limit, not a weaker check: what each test asserts is unchanged. */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/*
 * Stage 3 review findings, each on the demo's parts the Stage 3 way (the
 * real executor and handlers on FakeSub2Api and FakePanels, the memory
 * store). Nothing here reaches a network.
 */

const SETUP: ChangeRequest = { kind: 'setup', upstreamId: 'lumen-api', group: 'svip', groupId: '12', models: ['claude-sonnet-5-5'], start: 'main' };
/** Lumen svip On for sonnet in claude-max, where Lumen has no account yet: a new key and account. */
const LUMEN_ON: ChangeRequest = { kind: 'model_routing', groupId: '12', model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }] };
const SONNET = 'claude-sonnet-5-5';
/** A request that changes something: the group check after each read of your Sub2API is a POST that only reads. */
const isWrite = (request: { method: string; path: string }) => request.method !== 'GET' && request.path !== GROUP_CHECK_PATH;
const mappingOf = (account: Record<string, unknown> | undefined) => ((account?.credentials ?? {}) as { model_mapping?: Record<string, string> }).model_mapping ?? {};

describe('a set-up carried by another kind of change needs set-ups switched on', () => {
  it('blocks On for a provider group with no account yet while only model_routing is on, and sends nothing', async () => {
    const w = await changesWorld(undefined, { settings: { writeKinds: ['model_routing'] } });
    const plan = await w.changes.plan(w.scope, LUMEN_ON);
    expect(plan.blocked).toMatch(/Lumen API · svip has no account in claude-max yet: set it up first \(Use in my groups is not switched on on this server\)/);
    expect(plan.steps.some(step => /Create a key|Create the account/.test(step.text))).toBe(false);
    await expect(w.changes.apply(w.scope, { request: LUMEN_ON, planHash: plan.hash!, clientToken: w.token() })).rejects.toMatchObject({ code: 'CHANGE_BLOCKED' });
    expect(w.panels.requests.filter(request => request.method !== 'GET')).toEqual([]);
    expect(w.fake.requests.filter(isWrite)).toEqual([]);
  });

  it('refuses to retry a stored change that makes a key and an account once set-ups are off, and still cleans it up', async () => {
    const w = await changesWorld();
    // With every kind on, the change makes a key and an account, then its routing write fails: it stops part-way.
    w.fake.failNext({ method: 'PUT', path: 'admin/groups/12', as: '500', applied: false });
    const stopped = await w.apply(LUMEN_ON);
    expect(stopped.state).toBe('stopped');
    expect(stopped.steps.map(step => step.call).some(call => call === 'POST /api/token/')).toBe(true);
    // The same store with only model_routing on (UPSTREAMS_WRITE_KINDS=model_routing).
    const narrowed = createChangeService({ store: w.store, executor: w.executor, settings: { mode: 'demo', writes: false, writeAllow: [], writeKinds: ['model_routing'] }, providers: () => w.store.listProviders() });
    const retry = await narrowed.retryPlan(w.scope, stopped.id);
    const writes = w.fake.requests.filter(request => request.method !== 'GET').length;
    await expect(narrowed.retry(w.scope, stopped.id, { planHash: retry.hash!, clientToken: w.token() })).rejects.toMatchObject({ status: 403, code: 'UPSTREAM_WRITE_KIND_OFF', details: { kind: 'setup' } });
    expect(w.fake.requests.filter(request => request.method !== 'GET')).toHaveLength(writes);
    // Clean up never needs a kind switched on.
    const cleanUp = await narrowed.undoPlan(w.scope, stopped.id);
    expect(cleanUp).toMatchObject({ label: 'Clean up', blocked: null });
    expect((await narrowed.undo(w.scope, stopped.id, { planHash: cleanUp.hash, clientToken: w.token() })).state).toBe('undone');
    expect(w.panels.keysOf('lumen-api').filter(key => !key.deleted)).toEqual([]);
  });
});

describe('switching on a provider group whose account leaves the model out, with set-ups off', () => {
  const LUMEN_SONNET: ChangeRequest = { kind: 'model_routing', groupId: '11', model: SONNET, sources: [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }, { upstreamId: 'harbor-relay', group: 'claude-pro', role: 'backup' }] };
  const optionOf = async (w: Awaited<ReturnType<typeof changesWorld>>, upstreamId: string, group: string) => (await w.row('claude', SONNET)).options.find(option => option.upstreamId === upstreamId && option.group === group)!;

  it('offers your account, asks for the “Add” tick instead of a set-up, adds exactly that model, and undo takes it out again', async () => {
    // Only model_routing is switched on (UPSTREAMS_WRITE_KINDS), so a set-up would be refused.
    const w = await changesWorld(undefined, { settings: { writeKinds: ['model_routing'] } });
    // Lumen's 101 (in claude alone) lists opus but leaves sonnet out.
    w.fake.editAccount(101, { credentials: { model_mapping: { 'claude-opus-5-5': 'claude-opus-5-5' } } });
    await w.own.refresh(w.now(), true);
    expect(await optionOf(w, 'lumen-api', 'svip')).toMatchObject({ account: 'add', addTo: [{ id: '101', name: 'lumen-claude-svip', sharedWith: [] }] });

    const asked = await w.changes.plan(w.scope, LUMEN_SONNET);
    expect(asked.blocked).toBeNull();
    expect(asked.needsConfirm).toEqual([expect.objectContaining({ kind: 'add_models', items: [`Add ${SONNET} to lumen-claude-svip’s model list (it leaves it out today)`], accountIds: ['101'] })]);
    expect(asked.steps.some(step => /Create a key|Create the account|model list/.test(step.text))).toBe(false);

    const ticked: ChangeRequest = { ...LUMEN_SONNET, allowAddModels: true };
    const plan = await w.changes.plan(w.scope, ticked);
    expect(plan.blocked).toBeNull();
    expect(plan.steps.map(step => step.text)).toEqual([`Add ${SONNET} to lumen-claude-svip’s model list`, expect.stringMatching(new RegExp(`^In claude, send ${SONNET} to Lumen API · svip first`))]);
    const change = await w.changes.apply(w.scope, { request: ticked, planHash: plan.hash!, clientToken: w.token() });
    expect(change.state).toBe('applied');
    expect(mappingOf(w.fake.account(101))).toEqual({ 'claude-opus-5-5': 'claude-opus-5-5', [SONNET]: SONNET });
    expect(await optionOf(w, 'lumen-api', 'svip')).toMatchObject({ account: 'yes' });
    expect(w.panels.requests.filter(request => request.method !== 'GET')).toEqual([]);

    expect((await w.undo(change.id)).state).toBe('undone');
    expect(mappingOf(w.fake.account(101))).toEqual({ 'claude-opus-5-5': 'claude-opus-5-5' });
    expect(await optionOf(w, 'lumen-api', 'svip')).toMatchObject({ account: 'add' });
  });

  it('names the other groups of an account the plan leaves alone', async () => {
    const w = await changesWorld(undefined, { settings: { writeKinds: ['model_routing'] } });
    // Harbor's 102 serves claude and claude-max, and leaves sonnet out.
    w.fake.editAccount(102, { credentials: { model_mapping: { 'claude-opus-5-5': 'claude-opus-5-5' } } });
    await w.own.refresh(w.now(), true);
    expect(await optionOf(w, 'harbor-relay', 'claude-pro')).toMatchObject({ account: 'add', addTo: [{ id: '102', name: 'harbor-claude-pro', sharedWith: ['claude-max'] }] });
    const plan = await w.changes.plan(w.scope, { kind: 'model_routing', groupId: '11', model: SONNET, allowAddModels: true, sources: [{ upstreamId: 'harbor-relay', group: 'claude-pro', role: 'on' }, { upstreamId: 'lumen-api', group: 'svip', role: 'backup' }] });
    expect(plan.warnings.join(' ')).toContain(`harbor-claude-pro leaves ${SONNET} out of its model list and also serves your claude-max group, so its list is left alone.`);
    expect(plan.steps.some(step => step.text.includes('harbor-claude-pro’s model list'))).toBe(false);
  });
});

describe('an undo never leaves a model with nothing serving it unasked', () => {
  /** Lumen's 101 (only in claude, group 11) leaves sonnet out; the change adds it there, Harbor's 102 stays a backup. */
  async function addedToLumen() {
    const w = await changesWorld();
    w.fake.editAccount(101, { credentials: { model_mapping: { 'claude-opus-5-5': 'claude-opus-5-5' } } });
    await w.own.refresh(w.now(), true);
    const change = await w.apply({ kind: 'model_routing', groupId: '11', model: SONNET, allowAddModels: true, sources: [{ upstreamId: 'lumen-api', group: 'svip', role: 'on' }, { upstreamId: 'harbor-relay', group: 'claude-pro', role: 'backup' }] });
    expect(change.state).toBe('applied');
    expect(mappingOf(w.fake.account(101))).toHaveProperty(SONNET);
    return { w, change };
  }

  it('asks for a tick when the model would be left with nothing serving it, and sends nothing without it', async () => {
    const { w, change } = await addedToLumen();
    // The owner pauses Harbor's account in Sub2API meanwhile: only 101 serves sonnet in claude now.
    w.fake.editAccount(102, { schedulable: false });
    const plan = await w.changes.undoPlan(w.scope, change.id);
    expect(plan.blocked).toBeNull();
    expect(plan.needsConfirm).toEqual([{ kind: 'unserved', text: 'Undo anyway', items: [expect.stringContaining('Nothing would serve claude-sonnet-5-5 in claude after this undo')] }]);
    const writes = w.fake.requests.filter(request => request.method !== 'GET').length;
    await expect(w.changes.undo(w.scope, change.id, { planHash: plan.hash, clientToken: w.token() })).rejects.toMatchObject({ code: 'CHANGE_BLOCKED', message: expect.stringContaining('Tick “Undo anyway”') });
    expect(w.fake.requests.filter(request => request.method !== 'GET')).toHaveLength(writes);
    expect(mappingOf(w.fake.account(101))).toHaveProperty(SONNET);
    // Ticked, it goes ahead.
    expect((await w.changes.undo(w.scope, change.id, { planHash: plan.hash, clientToken: w.token(), confirm: true })).state).toBe('undone');
    expect(mappingOf(w.fake.account(101))).not.toHaveProperty(SONNET);
  });

  it('reads the accounts that keep serving it again just before it takes the model away', async () => {
    const { w, change } = await addedToLumen();
    const plan = await w.changes.undoPlan(w.scope, change.id);
    expect(plan.needsConfirm).toBeUndefined();
    // Harbor's account is paused between the preview's read and the step that takes sonnet out of 101's list.
    w.fake.after({ method: 'PUT', path: 'admin/groups/11' }, () => w.fake.editAccount(102, { schedulable: false }));
    const stopped = await w.changes.undo(w.scope, change.id, { planHash: plan.hash, clientToken: w.token() });
    expect(stopped.state).toBe('undo_stopped');
    expect(stopped.undoRun!.map(step => step.state)).toEqual(['done', 'failed']);
    expect(stopped.undoRun![1]!.message).toMatch(/Nothing else serves claude-sonnet-5-5 in group 11 right now, so nothing was taken away/);
    expect(mappingOf(w.fake.account(101))).toHaveProperty(SONNET);
  });

  it('has an earlier change undone only after a later one that changed who serves the same model (cn-models)', async () => {
    const w = await changesWorld();
    const model = 'deepseek-v4-pro';
    w.fake.editAccount(106, { credentials: { model_mapping: { 'glm-5.3': 'glm-5.3', 'grok-4.7': 'grok-4.7' } } });
    w.fake.editAccount(108, { credentials: { model_mapping: { [model]: model, 'glm-5.3': 'glm-5.3' } } });
    w.fake.editAccount(107, { credentials: { model_mapping: { 'kimi-k3.1-pro': 'kimi-k3.1-pro' } } });
    w.fake.editAccount(110, { credentials: { model_mapping: { 'glm-5.3': 'glm-5.3' } } });
    await w.own.refresh(w.now(), true);
    const a = await w.apply({ kind: 'model_routing', groupId: '15', model, allowAddModels: true, sources: [{ upstreamId: 'lumen-api', group: 'default', role: 'on' }, { upstreamId: 'orbit-gate', group: 'vip', role: 'on' }] });
    const b = await w.apply({ kind: 'model_routing', groupId: '15', model, sources: [{ upstreamId: 'lumen-api', group: 'default', role: 'on' }, { upstreamId: 'orbit-gate', group: 'vip', role: 'off' }] });
    expect([a.state, b.state]).toEqual(['applied', 'applied']);
    const plan = await w.changes.undoPlan(w.scope, a.id);
    expect(plan.blocked).toMatchObject({ changeId: b.id });
    await expect(w.changes.undo(w.scope, a.id, { planHash: plan.hash, clientToken: w.token() })).rejects.toMatchObject({ code: 'UNDO_BLOCKED' });
    expect(mappingOf(w.fake.account(106))).toHaveProperty(model);
    // In order, both undo, and deepseek is served where it was.
    expect((await w.undo(b.id)).state).toBe('undone');
    expect((await w.undo(a.id)).state).toBe('undone');
    expect(mappingOf(w.fake.account(108))).toHaveProperty(model);
  });
});

describe('undoing an Off that wrote an empty model list out in full', () => {
  it('puts the empty list (every model) back, only while the list reads as that change wrote it', async () => {
    const w = await changesWorld();
    expect(mappingOf(w.fake.account(101))).toEqual({});
    const off = await w.apply({ kind: 'model_routing', groupId: '11', model: SONNET, allowExplicitList: true, sources: [{ upstreamId: 'harbor-relay', group: 'claude-pro', role: 'on' }] });
    expect(off.state).toBe('applied');
    expect(mappingOf(w.fake.account(101))).not.toHaveProperty(SONNET);
    expect(Object.keys(mappingOf(w.fake.account(101))).length).toBeGreaterThan(0);
    const undone = await w.undo(off.id);
    expect(undone.state).toBe('undone');
    expect(mappingOf(w.fake.account(101))).toEqual({});
    const writes = w.fake.requests.filter(request => request.path === 'admin/accounts/bulk-update').map(request => request.body);
    expect(writes.at(-1)).toEqual({ account_ids: [101], credentials: { model_mapping: {} } });
  });
});

describe('a test key whose create reply was lost and that appears later', () => {
  async function lostKey() {
    const w = await changesWorld();
    const plan = await w.service.probePlan('orbit-gate');
    const items = plan.candidates.filter(item => item.reason === 'missing').slice(0, 1).map(({ group, model }) => ({ group, model }));
    const preview = await w.changes.testPlan(w.scope, 'price_test', 'orbit-gate', { items, maxSpendUsd: 0.5 });
    // Written on the panel, but the reply never arrives and the key shows in the panel's lists only 30 s later.
    w.panels.failNext({ upstreamId: 'orbit-gate', method: 'POST', path: '/api/token/', as: 'timeout', applied: true, appearAfterMs: 30_000 });
    const result = await w.changes.test(w.scope, 'price_test', 'orbit-gate', { items, maxSpendUsd: 0.5, planHash: preview.hash, clientToken: w.token() }) as { changeId: string };
    const entry = (await w.changes.log()).find(item => item.id === result.changeId)!;
    expect(entry).toMatchObject({ state: 'unknown', actions: expect.objectContaining({ cleanUp: true, check: true }) });
    w.tick(31_000);
    expect(w.panels.keysOf('orbit-gate').filter(key => !key.deleted)).toHaveLength(1);
    return { w, id: result.changeId };
  }

  it('is found and deleted by Clean up', async () => {
    const { w, id } = await lostKey();
    const plan = await w.changes.undoPlan(w.scope, id);
    expect(plan).toMatchObject({ label: 'Clean up', blocked: null });
    expect(plan.steps.map(step => step.call)).toEqual([expect.stringMatching(/^DELETE \/api\/token\/\d+$/)]);
    expect((await w.changes.undo(w.scope, id, { planHash: plan.hash, clientToken: w.token() })).state).toBe('undone');
    expect(w.panels.keysOf('orbit-gate').every(key => key.deleted)).toBe(true);
    expect(await w.changes.usage('orbit-gate')).toEqual([]);
  });

  it('is listed as left over once Check again finds it, with Clean up offered', async () => {
    const { w, id } = await lostKey();
    const checked = await w.changes.check(w.scope, id, { clientToken: w.token() });
    expect(checked).toMatchObject({ state: 'final', actions: expect.objectContaining({ cleanUp: true }), leftover: [expect.objectContaining({ upstreamId: 'orbit-gate', name: `kr-pt-${id}-1` })] });
    expect(await w.changes.usage('orbit-gate')).toEqual([expect.objectContaining({ kind: 'leftover' })]);
    expect((await w.undo(id)).state).toBe('undone');
    expect(w.panels.keysOf('orbit-gate').every(key => key.deleted)).toBe(true);
    expect(await w.changes.usage('orbit-gate')).toEqual([]);
  });
});

describe('the provider’s Check again', () => {
  it('keeps the set-up key when its account was deleted by hand, so Undo still deletes the key', async () => {
    const w = await changesWorld();
    const setup = await w.apply(SETUP);
    const item = (await w.store.listMadeItems()).find(entry => entry.changeId === setup.id)!;
    expect(item).toMatchObject({ state: 'account', keyId: expect.any(String) });
    await w.fake.request('DELETE', `admin/accounts/${item.accountId}`);
    const left = await w.changes.checkMade(w.scope, 'lumen-api');
    expect(left).toEqual([expect.objectContaining({ kind: 'key', id: item.id }), expect.objectContaining({ kind: 'change', id: setup.id })]);
    expect((await w.store.listMadeItems()).find(entry => entry.id === item.id)).toMatchObject({ state: 'key', keyId: item.keyId });
    const plan = await w.changes.undoPlan(w.scope, setup.id);
    expect(plan.steps.map(step => step.call)).toContain(`DELETE /api/token/${item.keyId}`);
    expect((await w.undo(setup.id)).state).toBe('undone');
    expect(w.panels.keysOf('lumen-api').filter(key => !key.deleted)).toEqual([]);
    expect(await w.changes.usage('lumen-api')).toEqual([]);
  });

  it('keeps a key whose read the panel refused (a busy New API panel), and forgets one it says is gone', async () => {
    const w = await changesWorld();
    const setup = await w.apply(SETUP);
    const item = (await w.store.listMadeItems()).find(entry => entry.changeId === setup.id)!;
    await w.fake.request('DELETE', `admin/accounts/${item.accountId}`);
    w.panels.failNext({ upstreamId: 'lumen-api', method: 'GET', path: `/api/token/${item.keyId}`, as: 'success_false', applied: false });
    expect(await w.changes.checkMade(w.scope, 'lumen-api')).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'key', id: item.id })]));
    await w.panels.panel('lumen-api').request('DELETE', `/api/token/${item.keyId}`);
    expect(await w.changes.checkMade(w.scope, 'lumen-api')).toEqual([expect.objectContaining({ kind: 'change', id: setup.id })]);
  });

  it('finishes a change everything of which was deleted by hand, so the provider can go', async () => {
    const w = await changesWorld();
    const moved = await w.apply({ kind: 'accounts_route', accountIds: ['102'], url: 'https://hk.harbor-relay.example' });
    await w.fake.request('DELETE', 'admin/accounts/102');
    expect(await w.changes.usage('harbor-relay')).toEqual([expect.objectContaining({ kind: 'change', id: moved.id })]);
    expect(await w.changes.checkMade(w.scope, 'harbor-relay')).toEqual([]);
    const entry = (await w.changes.log()).find(item => item.id === moved.id)!;
    expect(entry).toMatchObject({ state: 'undone', message: expect.stringMatching(/^Nothing was left to undo/), actions: expect.objectContaining({ undo: false }) });
  });

  it('never finishes a change that still has something to put back', async () => {
    const w = await changesWorld();
    const moved = await w.apply({ kind: 'accounts_route', accountIds: ['102'], url: 'https://hk.harbor-relay.example' });
    expect(await w.changes.checkMade(w.scope, 'harbor-relay')).toEqual([expect.objectContaining({ kind: 'change', id: moved.id })]);
    expect((await w.changes.log()).find(item => item.id === moved.id)!.state).toBe('applied');
  });
});

describe('Clean up of an account made outside its group (C4)', () => {
  it('pauses and deletes it in the groups it is in now, proved by its name and notes, then deletes its key', async () => {
    const w = await changesWorld();
    const plan = await w.changes.plan(w.scope, SETUP);
    // The group goes right after the create's check: Sub2API makes the row, then binding it to the group answers 404.
    w.fake.after({ method: 'GET', path: /^admin\/accounts\?search=/ }, () => w.fake.removeGroup(12));
    const change = await w.changes.apply(w.scope, { request: SETUP, planHash: plan.hash!, clientToken: w.token() });
    expect(change.state).toBe('unknown');
    const foundId = (await w.store.getChange(change.id))!.steps.find(step => step.position === 2)!.foundId!;
    expect(w.fake.account(foundId)!.group_ids ?? []).toEqual([]);
    const cleanUp = await w.changes.undoPlan(w.scope, change.id);
    expect(cleanUp).toMatchObject({ label: 'Clean up', blocked: null, refused: [] });
    const cleaned = await w.changes.undo(w.scope, change.id, { planHash: cleanUp.hash, clientToken: w.token() });
    expect(cleaned.state).toBe('undone');
    expect(w.fake.account(foundId)).toBeUndefined();
    expect(w.panels.keysOf('lumen-api').filter(key => !key.deleted)).toEqual([]);
    expect(await w.changes.usage('lumen-api')).toEqual([]);
  });
});

describe('provider locks for every run that reaches a panel', () => {
  it('Undo and the provider’s Check again take the provider’s lock, as apply does, and refuse while a sync holds it', async () => {
    const held: string[][] = [];
    let syncing = false;
    const w = await changesWorld(undefined, {
      holdProviders: async ids => {
        held.push(ids);
        if (syncing && ids.length) throw changeErrors.providerBusy('Lumen API');
        return () => undefined;
      },
    });
    const setup = await w.apply(SETUP);
    expect(held).toEqual([['lumen-api']]);
    syncing = true;
    const plan = await w.changes.undoPlan(w.scope, setup.id);
    const deletes = w.panels.requests.filter(request => request.method === 'DELETE').length;
    await expect(w.changes.undo(w.scope, setup.id, { planHash: plan.hash, clientToken: w.token() })).rejects.toMatchObject({ code: 'PROVIDER_BUSY' });
    await expect(w.changes.checkMade(w.scope, 'lumen-api')).rejects.toMatchObject({ code: 'PROVIDER_BUSY' });
    expect(w.panels.requests.filter(request => request.method === 'DELETE')).toHaveLength(deletes);
    expect(held.slice(1)).toEqual([['lumen-api'], ['lumen-api']]);
    syncing = false;
    expect((await w.undo(setup.id)).state).toBe('undone');
  });

  it('Retry and Check again take it too', async () => {
    let syncing = false;
    const w = await changesWorld(undefined, { holdProviders: async ids => { if (syncing && ids.includes('lumen-api')) throw changeErrors.providerBusy('Lumen API'); return () => undefined; } });
    w.fake.failNext({ method: 'PUT', path: 'admin/groups/12', as: '500', applied: false });
    const stopped = await w.apply(SETUP);
    expect(stopped.state).toBe('stopped');
    const retry = await w.changes.retryPlan(w.scope, stopped.id);
    syncing = true;
    await expect(w.changes.retry(w.scope, stopped.id, { planHash: retry.hash!, clientToken: w.token() })).rejects.toMatchObject({ code: 'PROVIDER_BUSY' });
    syncing = false;
    expect((await w.undo(stopped.id)).state).toBe('undone');
    // A reply lost on the account create: Check again reads it back under the lock.
    w.fake.failNext({ method: 'POST', path: 'admin/accounts', as: 'timeout', applied: true, appearAfterMs: 30_000 });
    const unknown = await w.apply(SETUP);
    expect(unknown.state).toBe('unknown');
    syncing = true;
    await expect(w.changes.check(w.scope, unknown.id, { clientToken: w.token() })).rejects.toMatchObject({ code: 'PROVIDER_BUSY' });
    expect((await w.store.getChange(unknown.id))!.state).toBe('unknown');
  });
});

describe('the executor and the change log', () => {
  it('names the step a stop without a failed step stopped at, and a restart says what it did', async () => {
    const w = await changesWorld();
    // The account create takes past the 60-second window.
    w.fake.after({ method: 'POST', path: 'admin/accounts' }, () => w.tick(61_000));
    const change = await w.apply(SETUP);
    expect(change).toMatchObject({ state: 'stopped', message: STOP.window });
    // A restart between steps: recovered on a read of the log.
    const stored = (await w.store.getChange(change.id))!;
    expect(await w.store.saveChange({ ...stored, state: 'applying', message: null }, stored.runId!)).toBe(true);
    const recovered = (await w.changes.log()).find(item => item.id === change.id)!;
    expect(recovered).toMatchObject({ state: 'stopped', message: 'The server restarted before step 4 was sent. Nothing more was sent.', actions: expect.objectContaining({ retry: true, check: false }) });
    // A restart before the first step was sent.
    const fresh = { ...stored, id: 'zzzzzzzzzz', runId: 'dead-run', clientToken: null, state: 'applying' as const, message: null,
      steps: stored.steps.filter(step => step.run === 'apply' && step.attempt === 1).map(step => ({ position: step.position, op: step.op, state: 'planned' as const, updatedAt: stored.at, run: 'apply' as const, attempt: 1 })) };
    await w.store.createChange(fresh);
    expect((await w.changes.log()).find(item => item.id === 'zzzzzzzzzz')).toMatchObject({ state: 'failed', message: 'The server restarted before anything was sent.' });
  });

  it('sends no step whose checks were still reading when draining began', async () => {
    let armed = true;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reached!: () => void;
    const atCheck = new Promise<void>(resolve => { reached = resolve; });
    const w = await changesWorld(undefined, {
      wrapOwn: fake => ({
        request: async (method, path, body, headers) => {
          // The account create's check reads its group first: held until the server starts draining.
          if (armed && method === 'GET' && path === 'admin/groups/12') { armed = false; reached(); await gate; }
          return fake.request(method, path, body, headers);
        },
      }),
    });
    const plan = await w.changes.plan(w.scope, SETUP);
    const applying = w.changes.apply(w.scope, { request: SETUP, planHash: plan.hash!, clientToken: w.token() });
    await atCheck;
    const before = w.fake.requests.length;
    const draining = w.executor.drain();
    release();
    const change = await applying;
    await draining;
    expect(w.fake.requests.slice(before).map(request => `${request.method} ${request.path}`)).not.toContain('POST admin/accounts');
    expect(change).toMatchObject({ state: 'stopped', message: STOP.draining });
    expect(change.steps.map(step => step.state)).toEqual(['done', 'done', 'planned', 'planned', 'planned', 'planned', 'planned']);
  });

  it('files a retry by a second admin under that admin’s click, so a lost reply is found and a resent click answered', async () => {
    const w = await changesWorld();
    w.fake.failNext({ method: 'PUT', path: 'admin/groups/12', as: '500', applied: false });
    const stopped = await w.apply(SETUP);
    expect(stopped.state).toBe('stopped');
    const second = { ...w.scope, adminId: '2', adminName: 'Second admin' };
    const plan = await w.changes.retryPlan(second, stopped.id);
    const token = 'second-admin-retry-token';
    const retried = await w.changes.retry(second, stopped.id, { planHash: plan.hash!, clientToken: token });
    expect(retried.state).toBe('applied');
    expect((await w.changes.log({ client: token, adminId: '2' })).map(item => item.id)).toEqual([stopped.id]);
    expect((await w.changes.retry(second, stopped.id, { planHash: plan.hash!, clientToken: token })).id).toBe(stopped.id);
    // The change keeps who made it.
    expect(retried.adminName).toBe('Admin');
  });

  it('lets Apply wait for a read of the log that is recovering, instead of refusing it', async () => {
    class SlowStore extends MemoryUpstreamStore {
      // A database answers in milliseconds, not microseconds.
      override async listOpenChanges() { await new Promise(resolve => setTimeout(resolve, 30)); return super.listOpenChanges(); }
    }
    const w = await changesWorld(undefined, { store: new SlowStore() });
    const request: ChangeRequest = { kind: 'accounts_route', accountIds: ['102'], url: 'https://hk.harbor-relay.example' };
    const plan = await w.changes.plan(w.scope, request);
    const [log, applied] = await Promise.allSettled([w.changes.log(), w.changes.apply(w.scope, { request, planHash: plan.hash!, clientToken: w.token() })]);
    expect(log.status).toBe('fulfilled');
    expect(applied).toMatchObject({ status: 'fulfilled', value: expect.objectContaining({ state: 'applied' }) });
  });
});
