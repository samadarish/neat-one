import { describe, expect, it } from 'vitest';
import { Sub2ApiError } from '@kineticrouter/sub2api-client';
import { normalizeOwn } from '@kineticrouter/upstream-client';
import { OwnSessionExpired, SIMPLE_MODE_MESSAGE, UpstreamsError } from '../apps/bff/src/upstreams/errors';
import { FakeSub2Api } from '../apps/bff/src/upstreams/fixtures/fake-sub2api';
import { ownPayloads } from '../apps/bff/src/upstreams/fixtures/own';
import {
  AllowList, accountNameFor, idempotencyKeyFor, isRefusal, keyNameFor, refTo,
  type IdOrRef, type KeyBox, type Op, type OpHandler, type OpOutcome, type OwnCreateAccountOp, type OwnDeleteAccountOp,
  type OwnSetGroupRoutingOp, type OwnSetSchedulableOp, type OwnUpdateAccountOp, type RunContext, type StepRecord,
} from '../apps/bff/src/upstreams/ops';
import { DemoOwnGateway } from '../apps/bff/src/upstreams/own-gateway';
import { CREATE_SETTLE_MS, assertBulkUpdateBody, checkKeepers, classifyOwnFailure, createOwnHandlers, readOwnStatus, type CreatedAccountRead } from '../apps/bff/src/upstreams/own-writer';
import { BIRTH_EXPIRY, inverseOps } from '../apps/bff/src/upstreams/plan';

/**
 * Track T3: the handlers of every own.* op over FakeSub2Api (design 4.1, 4.6,
 * 7.4, 12, 14). Nothing here touches the network.
 */

const T0 = Date.UTC(2026, 11, 4, 12);
const CHANGE = 'abcdef1234';
const KEY = 'sk-test-0123456789abcdefghijklmnop';
const OWN_ORIGIN = 'https://sub2api.example';
const HARBOR = 'https://api.harbor-relay.example';

/** A KeyBox for tests: the sealed text is readable, and `open` keeps the real one's rules (provider and origin). */
const keys: KeyBox = {
  seal: content => `k1.${JSON.stringify(content)}`,
  open(sealed, use) {
    const content = JSON.parse(sealed.slice(3)) as ReturnType<KeyBox['open']>;
    if (content.providerId !== use.providerId || !content.origins.includes(use.origin)) throw new Error('This key was not sealed for that use.');
    return content;
  },
};

function world(options: ConstructorParameters<typeof FakeSub2Api>[0] = {}) {
  let clock = T0;
  const fake = new FakeSub2Api({ now: () => clock, nextAccountId: 301, ...options });
  const handlers = createOwnHandlers({ ownOrigin: OWN_ORIGIN });
  const made: Record<number, string> = {};
  const sealed = new Map<number, string>([[0, keys.seal({ providerId: 'harbor-relay', origins: [HARBOR, OWN_ORIGIN], keyId: '9001', key: KEY })]]);
  let draining = false;
  const ctx = (position: number): RunContext => ({
    changeId: CHANGE, runId: 'run-1', position,
    resolve(id: IdOrRef) {
      if (typeof id === 'string') return id;
      const found = made[id.step];
      if (!found) throw new Error(`Step ${id.step} made nothing.`);
      return found;
    },
    own: fake, panel: () => { throw new Error('No panel in these tests.'); }, keys,
    sealedKey: async ref => sealed.get(ref.step),
    allow: new AllowList(), draining: () => draining, deadline: Number.MAX_SAFE_INTEGER, now: () => clock, wait: async () => {},
  });
  const handler = (op: Op) => handlers[op.kind as keyof typeof handlers] as unknown as OpHandler<Op>;
  /** What the executor does with one step: check, send once, read back an unknown outcome. */
  async function run(op: Op, position: number) {
    const context = ctx(position);
    const checked = await handler(op).check(op, context);
    if (checked !== 'send') return { checked, outcome: undefined as OpOutcome | undefined };
    const sentAt = clock;
    let outcome = await handler(op).send(op, context);
    if (outcome.state === 'unknown') outcome = await handler(op).readBack(op, context, sentAt);
    if (outcome.state === 'done' && outcome.result?.id) made[position] = outcome.result.id;
    return { checked, outcome };
  }
  const writes = () => fake.requests.filter(request => request.method !== 'GET');
  return {
    fake, handlers, ctx, run, handler, made, sealed, writes,
    tick: (ms: number) => { clock += ms; },
    drain: () => { draining = true; },
    get now() { return clock; },
  };
}

// A set-up of Harbor Relay's claude-pro group in your group "claude" (11), as plan.ts orders it (design 5.3): steps 0-1 are the panel's.
const NAME = accountNameFor('harbor-relay', 'claude-pro', 'claude');
const SENT_NAME = NAME.replace('{changeId6}', CHANGE.slice(0, 6));
const create: OwnCreateAccountOp = {
  kind: 'own.createAccount', groupId: '11', groupName: 'claude', upstreamId: 'harbor-relay', providerGroup: 'claude-pro', name: NAME, platform: 'anthropic',
  baseUrl: HARBOR, key: refTo(0), modelMapping: { 'claude-sonnet-5-5': 'claude-sonnet-5-5' }, priority: 1, concurrency: 10, loadFactor: null, billingProbe: true,
  idempotencyKey: idempotencyKeyFor(2),
};
const pauseNew: OwnSetSchedulableOp = { kind: 'own.setSchedulable', accountId: refTo(2), accountName: 'the new account', before: true, after: false, groupIds: ['11'] };
const routeNew: OwnSetGroupRoutingOp = { kind: 'own.setGroupRouting', groupId: '11', groupName: 'claude', keys: { 'claude-sonnet-5-5': { before: null, after: [refTo(2)] } }, enabled: { before: false, after: true }, updatedAt: '2026-11-20T08:00:00.000Z' };
const clearExpiry: OwnUpdateAccountOp = { kind: 'own.updateAccount', accountId: refTo(2), accountName: 'the new account', groupIds: ['11'], field: 'expires_at', before: BIRTH_EXPIRY, after: null };
const switchOn: OwnSetSchedulableOp = { kind: 'own.setSchedulable', accountId: refTo(2), accountName: 'the new account', before: false, after: true, groupIds: ['11'] };
const SETUP = [create, pauseNew, routeNew, clearExpiry, switchOn];

async function setUp(env: ReturnType<typeof world>) {
  const outcomes: Array<OpOutcome | undefined> = [];
  for (const [index, op] of SETUP.entries()) outcomes.push((await env.run(op, index + 2)).outcome);
  return outcomes;
}

describe('the own.* handlers send exactly the requests of design 4.1', () => {
  it('sets a provider up in five requests, ids as JSON integers, read back after each', async () => {
    const env = world();
    const outcomes = await setUp(env);
    expect(outcomes.map(outcome => outcome?.state)).toEqual(['done', 'done', 'done', 'done', 'done']);
    const id = env.made[2]!;
    expect(id).toBe('301');
    expect(env.writes().map(({ method, path, body, headers }) => ({ method, path, body, ...(headers ? { headers } : {}) }))).toEqual([
      {
        method: 'POST', path: 'admin/accounts', headers: { 'Idempotency-Key': `kr-${CHANGE}-s2` },
        body: {
          name: SENT_NAME, platform: 'anthropic', type: 'apikey',
          credentials: { base_url: HARBOR, api_key: KEY, model_mapping: { 'claude-sonnet-5-5': 'claude-sonnet-5-5' } },
          notes: `Made by the kineticRouter provider dashboard, change ${CHANGE}`,
          group_ids: [11], priority: 1, concurrency: 10, expires_at: 1, auto_pause_on_expired: true,
          upstream_billing_probe_enabled: true, upstream_billing_group_sync_enabled: false,
        },
      },
      { method: 'POST', path: 'admin/accounts/301/schedulable', body: { schedulable: false } },
      { method: 'PUT', path: 'admin/groups/11', body: { model_routing: { 'claude-sonnet-5-5': [301] }, model_routing_enabled: true } },
      { method: 'PUT', path: 'admin/accounts/301', body: { expires_at: 0 } },
      { method: 'POST', path: 'admin/accounts/301/schedulable', body: { schedulable: true } },
    ]);
    // Each write is checked with a fresh read just before it and read back just after it.
    expect(env.fake.requests.filter(request => request.method === 'GET').length).toBeGreaterThanOrEqual(9);
    // The notes record the reads (5.3), and the values as created go to the made item.
    expect(outcomes[0]).toMatchObject({ note: 'read back: in claude, expired, paused', result: { id: '301', name: SENT_NAME } });
    expect(outcomes[0]!.state === 'done' && outcomes[0]!.after).toEqual({
      id: '301', name: SENT_NAME, platform: 'anthropic', groupIds: ['11'], baseUrl: HARBOR, modelMapping: { 'claude-sonnet-5-5': 'claude-sonnet-5-5' },
      priority: 1, concurrency: 10, loadFactor: null, schedulable: true, expiresAt: '1970-01-01T00:00:01.000Z',
    } satisfies CreatedAccountRead);
    expect(outcomes[1]).toMatchObject({ note: 'read back: in claude, expired, paused' });
    expect(outcomes[2]).toMatchObject({ note: 'read back: model_routing["claude-sonnet-5-5"] = 301; Model Routing on', after: { modelRouting: { 'claude-sonnet-5-5': ['301'] }, enabled: true } });
    expect(outcomes[4]).toMatchObject({ note: 'read back: in claude, schedulable, no expiry' });
    expect(env.fake.account(id)).toMatchObject({ schedulable: true, expires_at: null, group_ids: [11], credentials_status: { has_api_key: true } });
    expect(env.fake.hasKey(id)).toBe(true);
    // The key reached the account and nothing else.
    expect(JSON.stringify(outcomes)).not.toContain(KEY);
    expect(JSON.stringify(env.fake.account(id))).not.toContain(KEY);
  });

  it('sends load_factor only when the plan has one', async () => {
    const env = world();
    await env.run({ ...create, loadFactor: 300 }, 2);
    expect(env.writes()[0]!.body).toMatchObject({ load_factor: 300 });
    const plain = world();
    await plain.run(create, 2);
    expect(plain.writes()[0]!.body).not.toHaveProperty('load_factor');
  });

  it('switches an address with a bulk-update of one id and one key, keeping the key and the model list', async () => {
    const env = world();
    env.fake.editAccount(103, { credentials: { model_mapping: { 'gpt-6-astra': 'gpt-6-astra' }, custom_error_codes: [529] } });
    const op: OwnUpdateAccountOp = { kind: 'own.updateAccount', accountId: '103', accountName: 'harbor-codex', groupIds: ['13'], field: 'base_url', before: 'https://edge.harbor-relay.example', after: 'https://hk.harbor-relay.example' };
    const { outcome } = await env.run(op, 0);
    expect(env.writes()).toEqual([expect.objectContaining({ method: 'POST', path: 'admin/accounts/bulk-update', body: { account_ids: [103], credentials: { base_url: 'https://hk.harbor-relay.example' } } })]);
    expect(outcome).toMatchObject({ state: 'done', before: 'https://edge.harbor-relay.example', after: 'https://hk.harbor-relay.example' });
    expect(outcome).not.toHaveProperty('warning');
    expect(env.fake.account(103)).toMatchObject({ credentials: { base_url: 'https://hk.harbor-relay.example', model_mapping: { 'gpt-6-astra': 'gpt-6-astra' }, custom_error_codes: [529] }, credentials_status: { has_api_key: true } });
  });

  it('takes a model out of a list with the whole new list, and checks the model is no longer served', async () => {
    const env = world();
    env.fake.editAccount(104, { credentials: { model_mapping: { 'gemini-3.8-flash': 'gemini-3.8-flash', 'gemini-2.5-pro': 'gemini-2.5-pro' } } });
    const op: OwnUpdateAccountOp = {
      kind: 'own.updateAccount', accountId: '104', accountName: 'pine-gemini', groupIds: ['14'], field: 'model_mapping',
      before: { 'gemini-3.8-flash': 'gemini-3.8-flash', 'gemini-2.5-pro': 'gemini-2.5-pro' }, after: { 'gemini-2.5-pro': 'gemini-2.5-pro' }, models: ['gemini-3.8-flash'], change: 'remove', subtractive: true,
    };
    const { outcome } = await env.run(op, 0);
    expect(env.writes()[0]!.body).toEqual({ account_ids: [104], credentials: { model_mapping: { 'gemini-2.5-pro': 'gemini-2.5-pro' } } });
    expect(outcome).toMatchObject({ state: 'done', after: { 'gemini-2.5-pro': 'gemini-2.5-pro' }, note: 'read back: model_mapping gemini-2.5-pro' });
  });

  it('counts a value already at its `after` as done without a request (C26)', async () => {
    const env = world();
    await env.run(create, 2);
    env.tick(60_000);
    env.fake.tickExpiry();
    // The minute job paused the born-expired account before step 3 ran.
    expect(await env.handlers['own.setSchedulable'].check(pauseNew, env.ctx(3))).toBe('already');
    env.fake.editGroup(11, { model_routing: { 'claude-sonnet-5-5': [301] }, model_routing_enabled: true });
    expect(await env.handlers['own.setGroupRouting'].check(routeNew, env.ctx(4))).toBe('already');
    expect(env.writes()).toHaveLength(1);
  });

  it('stops with the difference when a value moved since the plan', async () => {
    const env = world();
    const op: OwnUpdateAccountOp = { kind: 'own.updateAccount', accountId: '103', accountName: 'harbor-codex', groupIds: ['13'], field: 'base_url', before: 'https://edge.harbor-relay.example', after: 'https://hk.harbor-relay.example' };
    env.fake.editAccount(103, { credentials: { base_url: 'https://other.harbor-relay.example' } });
    expect(await env.handlers['own.updateAccount'].check(op, env.ctx(0))).toEqual([{ object: 'harbor-codex', field: 'base_url', expected: 'https://edge.harbor-relay.example', now: 'https://other.harbor-relay.example' }]);
    const shared = { ...op, groupIds: ['13'] };
    env.fake.editAccount(103, { credentials: { base_url: 'https://edge.harbor-relay.example' }, group_ids: [13, 15] });
    expect(await env.handlers['own.updateAccount'].check(shared, env.ctx(0))).toEqual([{ object: 'harbor-codex', field: 'group_ids', expected: '13', now: '13, 15' }]);
    expect(await env.handlers['own.updateAccount'].check({ ...op, accountId: '999' }, env.ctx(0))).toEqual([{ object: 'harbor-codex', field: 'account', expected: 'on your Sub2API', now: 'gone' }]);
    expect(env.writes()).toEqual([]);
  });
});

describe('ids go out as JSON integers (C25)', () => {
  it('FakeSub2Api answers 400 to a string id wherever Sub2API wants an int64', async () => {
    const fake = new FakeSub2Api();
    const refused = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/cannot unmarshal string into Go struct field .* of type int64/) });
    await refused(fake.request('PUT', 'admin/groups/11', { model_routing: { 'claude-sonnet-5-5': ['101'] }, model_routing_enabled: true }));
    await refused(fake.request('POST', 'admin/accounts/bulk-update', { account_ids: ['101'], credentials: { base_url: HARBOR } }));
    await refused(fake.request('POST', 'admin/accounts', { name: 'x', platform: 'anthropic', type: 'apikey', credentials: {}, group_ids: ['11'] }));
    await expect(fake.request('PUT', 'admin/groups/11', { model_routing: { m: [1.5] } })).rejects.toMatchObject({ status: 400 });
    expect(fake.group(11)).toMatchObject({ model_routing: {} });
  });

  it('refuses before sending an id Sub2API would not take', async () => {
    const env = world();
    const op: OwnSetSchedulableOp = { kind: 'own.setSchedulable', accountId: 'acct-7', accountName: 'odd', before: true, after: false, groupIds: ['11'] };
    expect(await env.handlers['own.setSchedulable'].check(op, env.ctx(0))).toEqual([expect.objectContaining({ field: 'id', now: expect.stringMatching(/not a number Sub2API accepts/) })]);
    expect(await env.handlers['own.setSchedulable'].send(op, env.ctx(0))).toMatchObject({ state: 'failed', notSent: true, definite: true });
    expect(env.fake.requests).toEqual([]);
  });
});

describe('bulk-update: one id, one key, no filters (C29)', () => {
  it('the writer refuses anything else before sending', () => {
    const good = { account_ids: [103], credentials: { base_url: 'https://hk.harbor-relay.example' } };
    expect(() => assertBulkUpdateBody(good)).not.toThrow();
    expect(() => assertBulkUpdateBody({ account_ids: [104], credentials: { model_mapping: { m: 'm' } } })).not.toThrow();
    for (const bad of [
      { ...good, filters: {} },
      { filters: { platform: 'openai' }, credentials: good.credentials },
      { account_ids: [103, 104], credentials: good.credentials },
      { account_ids: [], credentials: good.credentials },
      { account_ids: ['103'], credentials: good.credentials },
      { account_ids: [0], credentials: good.credentials },
      { account_ids: [1.5], credentials: good.credentials },
      { account_ids: [103], credentials: { base_url: 'https://a.example', model_mapping: { m: 'm' } } },
      { account_ids: [103], credentials: {} },
      { account_ids: [103], credentials: { api_key: 'sk-x' } },
      { account_ids: [103], credentials: { model_mapping: {} } },
      { account_ids: [103], credentials: { base_url: 'not a url' } },
      { ...good, schedulable: true },
      { ...good, group_ids: [11] },
      null,
    ]) expect(() => assertBulkUpdateBody(bad), JSON.stringify(bad)).toThrow(UpstreamsError);
    // Only the undo of a list written out in full may put the empty one (every model) back (review).
    expect(() => assertBulkUpdateBody({ account_ids: [103], credentials: { model_mapping: {} } }, { restoreAll: true })).not.toThrow();
    expect(() => assertBulkUpdateBody({ account_ids: [103], credentials: { base_url: 'not a url' } }, { restoreAll: true })).toThrow(UpstreamsError);
  });

  it('FakeSub2Api refuses the same, and reports a missing id as a success (A11)', async () => {
    const fake = new FakeSub2Api();
    for (const bad of [
      { account_ids: [103], credentials: { base_url: HARBOR }, filters: {} },
      { filters: { platform: 'openai' }, credentials: { base_url: HARBOR } },
      { account_ids: [103, 104], credentials: { base_url: HARBOR } },
      { account_ids: [103], credentials: { base_url: HARBOR, model_mapping: {} } },
      { account_ids: [103], credentials: { base_url: HARBOR }, schedulable: false },
    ]) await expect(fake.request('POST', 'admin/accounts/bulk-update', bad), JSON.stringify(bad)).rejects.toMatchObject({ status: 400 });
    expect(await fake.request('POST', 'admin/accounts/bulk-update', { account_ids: [999], credentials: { base_url: HARBOR } })).toMatchObject({ success_ids: [999], failed_ids: [] });
  });

  it('does not count `success_ids` as proof: a missing account is not done', async () => {
    const env = world();
    const op: OwnUpdateAccountOp = { kind: 'own.updateAccount', accountId: '999', accountName: 'gone-one', groupIds: ['13'], field: 'base_url', before: 'https://a.example', after: 'https://b.example' };
    const outcome = await env.handlers['own.updateAccount'].send(op, env.ctx(0));
    expect(env.writes()).toHaveLength(1);
    expect(outcome.state).toBe('unknown');
    expect(await env.handlers['own.updateAccount'].readBack(op, env.ctx(0), env.now)).toMatchObject({ state: 'unknown' });
  });
});

describe('the group PUT carries the map as read, with only this change’s keys changed', () => {
  const op = (keys: OwnSetGroupRoutingOp['keys'], enabled = { before: true, after: true }): OwnSetGroupRoutingOp => ({ kind: 'own.setGroupRouting', groupId: '11', groupName: 'claude', keys, enabled, updatedAt: null });

  it('sends exactly model_routing and model_routing_enabled: A and B unchanged, only K set', async () => {
    const env = world();
    env.fake.editGroup(11, { model_routing: { 'claude-a': [101], 'claude-b': [102, 101] }, model_routing_enabled: true });
    const { outcome } = await env.run(op({ 'claude-k': { before: null, after: ['101'] } }), 0);
    const put = env.writes()[0]!;
    expect(put).toMatchObject({ method: 'PUT', path: 'admin/groups/11' });
    expect(Object.keys(put.body as object).sort()).toEqual(['model_routing', 'model_routing_enabled']);
    expect(put.body).toEqual({ model_routing: { 'claude-a': [101], 'claude-b': [102, 101], 'claude-k': [101] }, model_routing_enabled: true });
    expect(outcome).toMatchObject({ state: 'done', before: { modelRouting: { 'claude-a': ['101'], 'claude-b': ['102', '101'] }, enabled: true } });
    expect(outcome).not.toHaveProperty('warning');
  });

  it('flags a change to A made between the check and the read after the write', async () => {
    const env = world();
    env.fake.editGroup(11, { model_routing: { 'claude-a': [101], 'claude-k': [102] }, model_routing_enabled: true });
    env.fake.after({ method: 'PUT', path: 'admin/groups/11' }, () => env.fake.editGroup(11, { model_routing: { ...(env.fake.group(11)!.model_routing as object), 'claude-a': [102] }, description: 'Edited in Sub2API' }));
    const { outcome } = await env.run(op({ 'claude-k': { before: ['102'], after: ['101'] } }), 0);
    expect(outcome).toMatchObject({ state: 'done' });
    expect(outcome!.state === 'done' && outcome!.warning).toMatch(/Changed by someone else between the two reads: model_routing\["claude-a"\]/);
    expect(outcome!.state === 'done' && outcome!.warning).toMatch(/Other settings of claude read back differently: description/);
  });

  it('sends {} when the last key goes, never null, and never a key with []', async () => {
    const env = world();
    env.fake.editGroup(11, { model_routing: { 'claude-k': [101] }, model_routing_enabled: true });
    await env.run(op({ 'claude-k': { before: ['101'], after: null } }), 0);
    expect(env.writes()[0]!.body).toEqual({ model_routing: {}, model_routing_enabled: true });
    expect(env.fake.group(11)).toMatchObject({ model_routing: {} });

    const empty = world();
    empty.fake.editGroup(11, { model_routing: { 'claude-x': [], 'claude-k': [101] }, model_routing_enabled: true });
    await empty.run(op({ 'claude-k': { before: ['101'], after: ['102'] } }), 0);
    expect(empty.writes()[0]!.body).toEqual({ model_routing: { 'claude-k': [102] }, model_routing_enabled: true });
  });

  it('stops when a key or the switch moved since the plan', async () => {
    const env = world();
    env.fake.editGroup(11, { model_routing: { 'claude-k': [102] }, model_routing_enabled: false });
    const checked = await env.handlers['own.setGroupRouting'].check(op({ 'claude-k': { before: ['101'], after: ['103'] } }), env.ctx(0));
    expect(checked).toEqual([
      { object: 'claude', field: 'model_routing["claude-k"]', expected: '101', now: '102' },
      { object: 'claude', field: 'model_routing_enabled', expected: 'on', now: 'off' },
    ]);
  });
});

describe('replies are classified by `reason`, never by `code` alone (4.6)', () => {
  const error = (status: number, code?: string | number, reason?: string, message = 'refused') => new Sub2ApiError({ status, ...(code === undefined ? {} : { code }), message, ...(reason ? { reason } : {}) });
  const rows: Array<[string, unknown, { create?: boolean }, Partial<Record<'state' | 'notSent' | 'definite', unknown>>]> = [
    ['401 TOKEN_EXPIRED (not wrapped)', error(401, 'TOKEN_EXPIRED'), {}, { state: 'failed', notSent: true }],
    ['403 from the admin check', error(403, 'FORBIDDEN'), {}, { state: 'failed', notSent: true }],
    ['423 ADMIN_COMPLIANCE_ACK_REQUIRED', error(423, 'ADMIN_COMPLIANCE_ACK_REQUIRED'), {}, { state: 'failed', notSent: true }],
    ['429 RATE_LIMITED', error(429, 'RATE_LIMITED'), {}, { state: 'failed', notSent: true }],
    ['409 IDEMPOTENCY_RETRY_BACKOFF', error(409, 409, 'IDEMPOTENCY_RETRY_BACKOFF'), { create: true }, { state: 'failed', notSent: true }],
    ['400 validation', error(400, 400, undefined, 'Invalid request: json: cannot unmarshal string'), {}, { state: 'failed', definite: true, notSent: undefined }],
    ['404 ACCOUNT_NOT_FOUND on an update', error(404, 404, 'ACCOUNT_NOT_FOUND'), {}, { state: 'failed', definite: true, notSent: undefined }],
    ['404 GROUP_NOT_FOUND on a group PUT', error(404, 404, 'GROUP_NOT_FOUND'), {}, { state: 'failed', definite: true }],
    ['409 mixed channel ({error}, no reason)', error(409, undefined, undefined, 'mixed channel'), { create: true }, { state: 'failed', definite: true }],
    ['409 IDEMPOTENCY_KEY_CONFLICT', error(409, 409, 'IDEMPOTENCY_KEY_CONFLICT'), { create: true }, { state: 'failed', definite: true }],
    ['404 GROUP_NOT_FOUND on a create (made before the bind, C4)', error(404, 404, 'GROUP_NOT_FOUND'), { create: true }, { state: 'unknown' }],
    ['409 IDEMPOTENCY_IN_PROGRESS', error(409, 409, 'IDEMPOTENCY_IN_PROGRESS'), { create: true }, { state: 'unknown' }],
    ['503 IDEMPOTENCY_STORE_UNAVAILABLE', error(503, 503, 'IDEMPOTENCY_STORE_UNAVAILABLE'), { create: true }, { state: 'unknown' }],
    ['500 internal error', error(500, 500), {}, { state: 'unknown' }],
    ['timeout (Sub2ApiClient 504 UPSTREAM_TIMEOUT)', error(504, 'UPSTREAM_TIMEOUT'), {}, { state: 'unknown' }],
    ['connection lost (502 UPSTREAM_UNAVAILABLE)', error(502, 'UPSTREAM_UNAVAILABLE'), {}, { state: 'unknown' }],
    ['unreadable reply (502 UPSTREAM_INVALID_RESPONSE)', error(502, 'UPSTREAM_INVALID_RESPONSE'), {}, { state: 'unknown' }],
    ['404 without a reason (an HTML page)', error(404), {}, { state: 'unknown' }],
    ['404 with only the status in code', error(404, 404), {}, { state: 'unknown' }],
    ['404 with the word in code (middleware style)', error(404, 'ACCOUNT_NOT_FOUND'), {}, { state: 'failed', definite: true }],
    ['an Error that is not a reply', new Error('socket hang up'), {}, { state: 'unknown' }],
  ];
  it.each(rows)('%s', (_name, failure, options, expected) => {
    const outcome = classifyOwnFailure(failure, options) as Record<string, unknown>;
    for (const [field, value] of Object.entries(expected)) expect(outcome[field], field).toBe(value);
    expect(String(outcome.message).length).toBeLessThanOrEqual(200);
  });

  it('passes your own session’s end on to the executor', () => {
    expect(() => classifyOwnFailure(new OwnSessionExpired(error(401, 'TOKEN_EXPIRED')))).toThrow(OwnSessionExpired);
  });

  it('scrubs keys out of the message before cutting it', () => {
    const outcome = classifyOwnFailure(error(400, 400, undefined, `bad credentials ${KEY} ${'x'.repeat(300)}`), { secrets: [KEY] });
    expect(outcome.message).not.toContain(KEY);
    expect(outcome.message).not.toContain('0123456789abcdef');
    expect(outcome.message.length).toBeLessThanOrEqual(200);
  });
});

describe('outcomes that are not known are read back (7.4)', () => {
  it('a 401 on a write is passed on as OwnSessionExpired, and nothing was written', async () => {
    const env = world();
    await env.run(create, 2);
    env.fake.failNext({ method: 'POST', path: 'admin/accounts/301/schedulable', as: '401', applied: false });
    await expect(env.handlers['own.setSchedulable'].send(pauseNew, env.ctx(3))).rejects.toBeInstanceOf(OwnSessionExpired);
    expect(env.fake.account(301)).toMatchObject({ schedulable: true });
  });

  it('a 423 or 429 means not sent', async () => {
    for (const as of ['423', '429'] as const) {
      const env = world();
      env.fake.failNext({ method: 'PUT', path: 'admin/groups/11', as, applied: false });
      const { outcome } = await env.run({ ...routeNew, keys: { 'claude-sonnet-5-5': { before: null, after: ['101'] } } }, 4);
      expect(outcome).toMatchObject({ state: 'failed', notSent: true });
      expect(env.fake.group(11)).toMatchObject({ model_routing: {} });
    }
  });

  it('an HTML 404 on the confirming GET gives unknown, not done; the read-back then settles it', async () => {
    const env = world();
    const op: OwnSetSchedulableOp = { kind: 'own.setSchedulable', accountId: '106', accountName: 'lumen-default', before: true, after: false, groupIds: ['15'] };
    expect(await env.handlers['own.setSchedulable'].check(op, env.ctx(0))).toBe('send');
    env.fake.failNext({ method: 'GET', path: 'admin/accounts/106', as: 'html404', applied: false });
    expect(await env.handlers['own.setSchedulable'].send(op, env.ctx(0))).toMatchObject({ state: 'unknown' });
    expect(await env.handlers['own.setSchedulable'].readBack(op, env.ctx(0), env.now)).toMatchObject({ state: 'done', after: false });
  });

  it('a create whose group vanished (404 GROUP_NOT_FOUND after the row) is unknown, and the read-back finds the stray account for Clean up', async () => {
    const env = world();
    expect(await env.handlers['own.createAccount'].check(create, env.ctx(2))).toBe('send');
    env.fake.removeGroup(11);
    const sent = await env.handlers['own.createAccount'].send(create, env.ctx(2));
    expect(sent).toMatchObject({ state: 'unknown' });
    const back = await env.handlers['own.createAccount'].readBack(create, env.ctx(2), env.now);
    expect(back).toMatchObject({ state: 'unknown', foundId: '301', message: expect.stringMatching(/exists but is in no group instead of claude: press Clean up/) });
  });

  it('a create that is not found yet stays unknown until 60 s after sending, then counts as not made', async () => {
    const env = world();
    expect(await env.handlers['own.createAccount'].check(create, env.ctx(2))).toBe('send');
    const sentAt = env.now;
    env.fake.failNext({ method: 'POST', path: 'admin/accounts', as: 'timeout', applied: false });
    expect(await env.handlers['own.createAccount'].send(create, env.ctx(2))).toMatchObject({ state: 'unknown' });
    env.tick(CREATE_SETTLE_MS - 1);
    expect(await env.handlers['own.createAccount'].readBack(create, env.ctx(2), sentAt)).toMatchObject({ state: 'unknown', message: 'Not found yet: Check again in a minute.' });
    env.tick(1);
    expect(await env.handlers['own.createAccount'].readBack(create, env.ctx(2), sentAt)).toMatchObject({ state: 'failed', definite: false });
  });

  it('a create that appears late is found and done, with the id from the read', async () => {
    const env = world();
    await env.handlers['own.createAccount'].check(create, env.ctx(2));
    const sentAt = env.now;
    env.fake.failNext({ method: 'POST', path: 'admin/accounts', as: 'timeout', applied: true, appearAfterMs: 20_000 });
    expect(await env.handlers['own.createAccount'].send(create, env.ctx(2))).toMatchObject({ state: 'unknown' });
    expect(await env.handlers['own.createAccount'].readBack(create, env.ctx(2), sentAt)).toMatchObject({ state: 'unknown' });
    env.tick(20_000);
    expect(await env.handlers['own.createAccount'].readBack(create, env.ctx(2), sentAt)).toMatchObject({ state: 'done', result: { id: '301', name: SENT_NAME } });
  });

  it('two accounts with the name: unknown', async () => {
    const env = world();
    for (let index = 0; index < 2; index++) {
      await env.fake.request('POST', 'admin/accounts', { name: SENT_NAME, platform: 'anthropic', type: 'apikey', credentials: { base_url: HARBOR, api_key: 'sk-other' }, group_ids: [11] });
    }
    expect(await env.handlers['own.createAccount'].readBack(create, env.ctx(2), env.now)).toMatchObject({ state: 'unknown', message: expect.stringMatching(/^2 accounts are named/) });
    expect(await env.handlers['own.createAccount'].check(create, env.ctx(2))).toEqual([expect.objectContaining({ field: 'name', now: '2 accounts have it' })]);
  });

  it('a Retry after a lost reply adopts the account instead of making a second one', async () => {
    const env = world();
    await env.handlers['own.createAccount'].check(create, env.ctx(2));
    env.fake.failNext({ method: 'POST', path: 'admin/accounts', as: '500', applied: true });
    expect(await env.handlers['own.createAccount'].send(create, env.ctx(2))).toMatchObject({ state: 'unknown' });
    // Retry: the stored op again, checked first.
    expect(await env.handlers['own.createAccount'].check(create, env.ctx(2))).toBe('send');
    const retried = await env.handlers['own.createAccount'].send(create, env.ctx(2));
    expect(retried).toMatchObject({ state: 'done', result: { id: '301' }, note: expect.stringMatching(/^Already on your Sub2API from an earlier try: nothing sent\./) });
    expect(env.writes().filter(request => request.path === 'admin/accounts')).toHaveLength(1);
  });

  it('the same Idempotency-Key and body get Sub2API’s first reply again', async () => {
    const env = world();
    await env.handlers['own.createAccount'].check(create, env.ctx(2));
    env.fake.failNext({ method: 'POST', path: 'admin/accounts', as: 'timeout', applied: true });
    await env.handlers['own.createAccount'].send(create, env.ctx(2));
    // A resend without the check (the executor never does this; the key makes it harmless).
    expect(await env.handlers['own.createAccount'].send(create, env.ctx(2))).toMatchObject({ state: 'done', result: { id: '301' } });
    expect((await env.fake.request('GET', `admin/accounts?search=${SENT_NAME}`) as { total: number }).total).toBe(1);
  });

  it('a write that returns while the server drains is unknown without its read-back', async () => {
    const env = world();
    await env.handlers['own.createAccount'].check(create, env.ctx(2));
    env.drain();
    const before = env.fake.requests.length;
    expect(await env.handlers['own.createAccount'].send(create, env.ctx(2))).toMatchObject({ state: 'unknown', foundId: '301' });
    expect(env.fake.requests.length).toBe(before + 1);
  });

  it('refuses to send the key anywhere it was not sealed for', async () => {
    const env = world();
    env.sealed.set(0, keys.seal({ providerId: 'harbor-relay', origins: [OWN_ORIGIN], keyId: '9001', key: KEY }));
    await env.handlers['own.createAccount'].check(create, env.ctx(2));
    expect(await env.handlers['own.createAccount'].send(create, env.ctx(2))).toMatchObject({ state: 'failed', notSent: true });
    env.sealed.delete(0);
    expect(await env.handlers['own.createAccount'].send(create, env.ctx(2))).toMatchObject({ state: 'failed', notSent: true, message: expect.stringMatching(/no longer kept/) });
    expect(env.writes()).toEqual([]);
  });
});

describe('deleting an account this change made', () => {
  async function made() {
    const env = world();
    await setUp(env);
    return env;
  }
  const remove: OwnDeleteAccountOp = { kind: 'own.deleteAccount', accountId: '301', accountName: SENT_NAME, identity: { platform: 'anthropic', host: 'api.harbor-relay.example', groupIds: ['11'], name: SENT_NAME } };

  it('needs it paused and out of every Model Routing rule (A12), then counts only a 404 ACCOUNT_NOT_FOUND as gone (C14)', async () => {
    const env = await made();
    expect(await env.handlers['own.deleteAccount'].check(remove, env.ctx(0))).toEqual([{ object: SENT_NAME, field: 'schedulable', expected: 'false (paused first)', now: 'true' }]);
    await env.fake.request('POST', 'admin/accounts/301/schedulable', { schedulable: false });
    expect(await env.handlers['own.deleteAccount'].check(remove, env.ctx(0))).toEqual([{ object: 'claude', field: 'model_routing["claude-sonnet-5-5"]', expected: `without ${SENT_NAME}`, now: '301' }]);
    env.fake.editGroup(11, { model_routing: {} });
    const { outcome } = await env.run(remove, 0);
    expect(env.writes().at(-1)).toMatchObject({ method: 'DELETE', path: 'admin/accounts/301' });
    expect(outcome).toMatchObject({ state: 'done', note: 'read back: gone (404 ACCOUNT_NOT_FOUND)' });
    // Gone already: nothing to send.
    expect(await env.handlers['own.deleteAccount'].check(remove, env.ctx(0))).toBe('already');
  });

  it('checks the name as made, unless group sync renames it (C18)', async () => {
    const env = await made();
    await env.fake.request('POST', 'admin/accounts/301/schedulable', { schedulable: false });
    env.fake.editGroup(11, { model_routing: {} });
    env.fake.editAccount(301, { name: 'renamed' });
    expect(await env.handlers['own.deleteAccount'].check(remove, env.ctx(0))).toEqual([{ object: SENT_NAME, field: 'name', expected: SENT_NAME, now: 'renamed' }]);
    env.fake.editAccount(301, { extra: { upstream_billing_probe_enabled: true, upstream_billing_group_sync_enabled: true } });
    expect(await env.handlers['own.deleteAccount'].check(remove, env.ctx(0))).toBe('send');
  });

  it('an HTML 404 on the confirming GET is unknown, not done', async () => {
    const env = await made();
    await env.fake.request('POST', 'admin/accounts/301/schedulable', { schedulable: false });
    env.fake.editGroup(11, { model_routing: {} });
    expect(await env.handlers['own.deleteAccount'].check(remove, env.ctx(0))).toBe('send');
    env.fake.failNext({ method: 'GET', path: 'admin/accounts/301', as: 'html404', applied: false });
    expect(await env.handlers['own.deleteAccount'].send(remove, env.ctx(0))).toMatchObject({ state: 'unknown' });
    expect(await env.handlers['own.deleteAccount'].readBack(remove, env.ctx(0), env.now)).toMatchObject({ state: 'done' });
  });
});

describe('simple mode (C27) and what your Sub2API says about itself', () => {
  it('reads the version, run mode and session binding, and leaves a failed read null', async () => {
    expect(await readOwnStatus(new FakeSub2Api())).toEqual({ version: '0.2.26', runMode: 'standard', sessionBinding: false });
    expect(await readOwnStatus(new FakeSub2Api({ runMode: 'simple', sessionBinding: true }))).toEqual({ version: '0.2.26', runMode: 'simple', sessionBinding: true });
    const fake = new FakeSub2Api();
    fake.failNext({ path: 'auth/me', as: '500', applied: false });
    expect(await readOwnStatus(fake)).toEqual({ version: '0.2.26', runMode: null, sessionBinding: false });
  });

  it('stops routing and set-up when the group reads without model_routing', async () => {
    const env = world({ runMode: 'simple' });
    expect(env.fake.group(11)).not.toHaveProperty('model_routing');
    expect(await env.handlers['own.setGroupRouting'].check(routeNew, env.ctx(4))).toEqual([{ object: 'claude', field: 'model_routing', expected: 'present', now: SIMPLE_MODE_MESSAGE }]);
    expect(await env.handlers['own.createAccount'].check(create, env.ctx(2))).toEqual([{ object: 'claude', field: 'run mode', expected: 'standard', now: SIMPLE_MODE_MESSAGE }]);
    // The short shape reads as simple mode in normalizeOwn too.
    expect(normalizeOwn(env.fake.overlay(ownPayloads(T0))).groups[0]).toMatchObject({ routingMissing: true });
    expect(env.writes()).toEqual([]);
  });
});

describe('single-object reads keep Sub2API’s own error (4.0)', () => {
  it('a gone account is a difference, a 423 is shown as Sub2API said it, a 401 is passed on', async () => {
    const env = world();
    const op: OwnSetSchedulableOp = { kind: 'own.setSchedulable', accountId: '106', accountName: 'lumen-default', before: true, after: false, groupIds: ['15'] };
    env.fake.failNext({ method: 'GET', path: 'admin/accounts/106', as: '423', applied: false });
    expect(await env.handlers['own.setSchedulable'].check(op, env.ctx(0))).toEqual([{ object: 'lumen-default', field: 'read', expected: 'a reply from your Sub2API', now: expect.stringMatching(/^423 ADMIN_COMPLIANCE_ACK_REQUIRED/) }]);
    env.fake.failNext({ method: 'GET', path: 'admin/accounts/106', as: '401', applied: false });
    await expect(env.handlers['own.setSchedulable'].check(op, env.ctx(0))).rejects.toBeInstanceOf(OwnSessionExpired);
  });
});

describe('after-read differences are warnings on a done step', () => {
  it('another credential key changed between the reads', async () => {
    const env = world();
    const op: OwnUpdateAccountOp = { kind: 'own.updateAccount', accountId: '103', accountName: 'harbor-codex', groupIds: ['13'], field: 'base_url', before: 'https://edge.harbor-relay.example', after: 'https://hk.harbor-relay.example' };
    env.fake.after({ method: 'POST', path: 'admin/accounts/bulk-update' }, () => env.fake.editAccount(103, { credentials: { custom_error_codes: [500] } }));
    const { outcome } = await env.run(op, 0);
    expect(outcome).toMatchObject({ state: 'done', warning: expect.stringMatching(/custom_error_codes/) });
  });

  it('a value that reads back otherwise is unknown, with the read-back deciding', async () => {
    const env = world();
    const op: OwnUpdateAccountOp = { kind: 'own.updateAccount', accountId: '103', accountName: 'harbor-codex', groupIds: ['13'], field: 'base_url', before: 'https://edge.harbor-relay.example', after: 'https://hk.harbor-relay.example' };
    env.fake.after({ method: 'POST', path: 'admin/accounts/bulk-update' }, () => env.fake.editAccount(103, { credentials: { base_url: 'https://elsewhere.example' } }));
    expect(await env.handlers['own.updateAccount'].check(op, env.ctx(0))).toBe('send');
    expect(await env.handlers['own.updateAccount'].send(op, env.ctx(0))).toMatchObject({ state: 'unknown' });
    expect(await env.handlers['own.updateAccount'].readBack(op, env.ctx(0), env.now)).toMatchObject({ state: 'unknown', message: expect.stringMatching(/changed by someone else/) });
  });
});

describe('inverses and keepers', () => {
  it('each step’s inverse, newest first, is what plan.ts inverseOps gives for the change', async () => {
    const env = world();
    const outcomes = await setUp(env);
    const keyOp: Op = { kind: 'provider.createKey', upstreamId: 'harbor-relay', upstreamName: 'Harbor Relay', platform: 'sub2api', providerGroup: 'claude-pro', name: keyNameFor('claude'), purpose: 'setup', quota: 'none', expiry: 'never', idempotencyKey: idempotencyKeyFor(0) };
    const checkOp: Op = { kind: 'provider.checkKey', upstreamId: 'harbor-relay', upstreamName: 'Harbor Relay', platform: 'sub2api', key: refTo(0), name: keyNameFor('claude'), providerGroup: 'claude-pro', billing: true, capped: false };
    const at = new Date(T0).toISOString();
    const steps: StepRecord[] = [
      { position: 0, op: keyOp, state: 'done', result: { id: '9001', name: `kr-claude-${CHANGE}`, hint: 'mnop' }, updatedAt: at },
      { position: 1, op: checkOp, state: 'done', updatedAt: at },
      ...SETUP.map((op, index): StepRecord => {
        const outcome = outcomes[index]!;
        return { position: index + 2, op, state: 'done', ...(outcome.state === 'done' && outcome.result ? { result: outcome.result } : {}), updatedAt: at };
      }),
    ];
    const own = [...steps].reverse().filter(step => step.op.kind.startsWith('own.')).flatMap(step => {
      const back = env.handler(step.op).inverse(step, steps);
      return isRefusal(back) ? [] : back;
    });
    expect(own).toEqual(inverseOps(steps).ops.filter(op => op.kind.startsWith('own.')));
    expect(own.map(op => op.kind)).toEqual(['own.setSchedulable', 'own.setGroupRouting', 'own.deleteAccount']);
    expect(env.handler(SETUP[0]!).inverse({ position: 9, op: { kind: 'own.deleteAccount', accountId: '1', accountName: 'x', identity: { platform: 'anthropic', host: null, groupIds: [], name: null } }, state: 'done', updatedAt: at }, [])).toEqual({ reason: 'A delete cannot be undone.' });
  });

  it('an undo of a set-up runs on the fake: paused, out of the rule, deleted', async () => {
    const env = world();
    const outcomes = await setUp(env);
    const at = new Date(T0).toISOString();
    const steps = SETUP.map((op, index): StepRecord => {
      const outcome = outcomes[index]!;
      return { position: index + 2, op, state: 'done', ...(outcome.state === 'done' && outcome.result ? { result: outcome.result } : {}), updatedAt: at };
    });
    const undo = inverseOps(steps).ops;
    for (const [index, op] of undo.entries()) expect((await env.run(op, 100 + index)).outcome, op.kind).toMatchObject({ state: 'done' });
    expect(env.fake.account(301)).toBeUndefined();
    expect(env.fake.group(11)).toMatchObject({ model_routing: {}, model_routing_enabled: false });
  });

  it('a keeper is an account in the group that can be scheduled and serves the model now', async () => {
    const env = world();
    const keeper = { groupId: '11', model: 'claude-sonnet-5-5', accountIds: ['101'] };
    expect(await checkKeepers([keeper], env.ctx(0))).toEqual([]);
    env.fake.editAccount(101, { schedulable: false });
    expect(await checkKeepers([keeper], env.ctx(0))).toEqual([{ object: 'group 11', field: 'claude-sonnet-5-5', expected: 'served by another account', now: 'nothing else serving it now' }]);
    env.fake.editAccount(101, { schedulable: true, expires_at: Math.floor(T0 / 1000) - 60 });
    expect(await checkKeepers([keeper], env.ctx(0))).toHaveLength(1);
    expect(await checkKeepers([{ ...keeper, accountIds: ['101', '102'] }], env.ctx(0))).toEqual([]);
  });
});

describe('FakeSub2Api behaves as Sub2API 0.2.26 does (the table the writer relies on)', () => {
  type Row = { name: string; method: 'GET' | 'POST' | 'PUT' | 'DELETE'; path: string; body?: unknown; headers?: Record<string, string>; reply?: Record<string, unknown>; error?: { status: number; reason?: string; message?: RegExp }; as?: ReturnType<typeof classifyOwnFailure>['state'] };
  const rows: Row[] = [
    { name: 'an account never shows its key', method: 'GET', path: 'admin/accounts/101', reply: { id: 101, credentials: { base_url: 'https://cdn.lumenapi.example', model_mapping: {} }, credentials_status: { has_api_key: true }, group_ids: [11], groups: [expect.objectContaining({ id: 11, name: 'claude' })], expires_at: null, auto_pause_on_expired: true } },
    { name: 'a missing account', method: 'GET', path: 'admin/accounts/999', error: { status: 404, reason: 'ACCOUNT_NOT_FOUND' } },
    { name: 'a path id that is not a number', method: 'GET', path: 'admin/accounts/abc', error: { status: 400, message: /Invalid account ID/ } },
    { name: 'a group with its routing', method: 'GET', path: 'admin/groups/11', reply: { id: 11, model_routing: {}, model_routing_enabled: false } },
    { name: 'a missing group', method: 'GET', path: 'admin/groups/99', error: { status: 404, reason: 'GROUP_NOT_FOUND' } },
    { name: 'schedulable without the field is false', method: 'POST', path: 'admin/accounts/101/schedulable', body: {}, reply: { schedulable: false } },
    { name: 'schedulable on a missing account', method: 'POST', path: 'admin/accounts/999/schedulable', body: { schedulable: true }, error: { status: 404, reason: 'ACCOUNT_NOT_FOUND' }, as: 'failed' },
    { name: 'DELETE of a missing account still answers 200', method: 'DELETE', path: 'admin/accounts/999', reply: { message: 'Account deleted successfully' } },
    { name: 'model_routing null leaves the map', method: 'PUT', path: 'admin/groups/11', body: { model_routing: null }, reply: { model_routing: {}, updated_at: new Date(T0).toISOString() } },
    { name: 'a string in a routing list', method: 'PUT', path: 'admin/groups/11', body: { model_routing: { m: ['1'] } }, error: { status: 400, message: /Invalid request/ }, as: 'failed' },
    { name: 'a create in a missing group is made, then refused (A4)', method: 'POST', path: 'admin/accounts', body: { name: 'stray', platform: 'anthropic', type: 'apikey', credentials: { base_url: HARBOR, api_key: 'sk-x' }, group_ids: [99] }, error: { status: 404, reason: 'GROUP_NOT_FOUND' } },
    { name: 'a create is schedulable whatever it asks', method: 'POST', path: 'admin/accounts', body: { name: 'n', platform: 'anthropic', type: 'apikey', credentials: { base_url: HARBOR, api_key: 'sk-x' }, group_ids: [11], schedulable: false, expires_at: 1 }, reply: { schedulable: true, expires_at: 1, auto_pause_on_expired: true, concurrency: 0, priority: 0 } },
    { name: 'a create needs a type Sub2API knows', method: 'POST', path: 'admin/accounts', body: { name: 'n', platform: 'anthropic', type: 'key', credentials: {} }, error: { status: 400 }, as: 'failed' },
    { name: 'Gin’s own 404', method: 'GET', path: 'admin/nothing-here', error: { status: 404 }, as: 'unknown' },
  ];
  it.each(rows)('$name', async row => {
    const fake = new FakeSub2Api({ now: () => T0 });
    const sent = fake.request(row.method, row.path, row.body, row.headers);
    if (row.reply) {
      expect(await sent).toMatchObject(row.reply);
      return;
    }
    const failure = await sent.then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Sub2ApiError);
    const error = failure as Sub2ApiError;
    expect(error.status).toBe(row.error!.status);
    expect(error.reason).toBe(row.error!.reason);
    if (row.error!.message) expect(error.message).toMatch(row.error!.message);
    if (row.as) expect(classifyOwnFailure(error).state).toBe(row.as);
  });

  it('a whole-credentials PUT drops every key it leaves out but the secret ones (why the writer uses bulk-update)', async () => {
    const fake = new FakeSub2Api();
    const reply = await fake.request('PUT', 'admin/accounts/103', { credentials: { base_url: 'https://hk.harbor-relay.example' } }) as Record<string, unknown>;
    expect(reply.credentials).toEqual({ base_url: 'https://hk.harbor-relay.example' });
    expect(reply.credentials_status).toEqual({ has_api_key: true });
    await fake.request('POST', 'admin/accounts/bulk-update', { account_ids: [104], credentials: { base_url: 'https://pine-proxy.example/v2' } });
    expect(fake.account(104)!.credentials).toEqual({ base_url: 'https://pine-proxy.example/v2', model_mapping: {} });
  });

  it('keeps the account a failed create made, ungrouped', async () => {
    const fake = new FakeSub2Api();
    await fake.request('POST', 'admin/accounts', { name: 'stray', platform: 'anthropic', type: 'apikey', credentials: { api_key: 'sk-x' }, group_ids: [99] }).catch(() => undefined);
    const found = await fake.request('GET', 'admin/accounts?search=stray&page=1&page_size=50') as { items: Array<Record<string, unknown>> };
    expect(found.items).toEqual([expect.objectContaining({ name: 'stray', schedulable: true })]);
    expect(found.items[0]).not.toHaveProperty('group_ids');
  });

  it('replays an Idempotency-Key, refuses it with another body, and lets a failed create run again after 5 s', async () => {
    let clock = T0;
    const fake = new FakeSub2Api({ now: () => clock });
    const body = { name: 'idem', platform: 'anthropic', type: 'apikey', credentials: { api_key: 'sk-x' }, group_ids: [11] };
    const first = await fake.request('POST', 'admin/accounts', body, { 'Idempotency-Key': 'kr-a-s2' }) as { id: number };
    expect(await fake.request('POST', 'admin/accounts', body, { 'Idempotency-Key': 'kr-a-s2' })).toMatchObject({ id: first.id });
    await expect(fake.request('POST', 'admin/accounts', { ...body, name: 'other' }, { 'Idempotency-Key': 'kr-a-s2' })).rejects.toMatchObject({ status: 409, reason: 'IDEMPOTENCY_KEY_CONFLICT' });
    const stray = { ...body, name: 'stray', group_ids: [99] };
    await expect(fake.request('POST', 'admin/accounts', stray, { 'Idempotency-Key': 'kr-b-s2' })).rejects.toMatchObject({ reason: 'GROUP_NOT_FOUND' });
    await expect(fake.request('POST', 'admin/accounts', stray, { 'Idempotency-Key': 'kr-b-s2' })).rejects.toMatchObject({ status: 409, reason: 'IDEMPOTENCY_RETRY_BACKOFF' });
    clock += 5_000;
    await expect(fake.request('POST', 'admin/accounts', stray, { 'Idempotency-Key': 'kr-b-s2' })).rejects.toMatchObject({ reason: 'GROUP_NOT_FOUND' });
    // Run again: a second stray account, as Sub2API would make (A13).
    expect((await fake.request('GET', 'admin/accounts?search=stray') as { total: number }).total).toBe(2);
  });

  it('pauses expired accounts only when the minute job runs, and moves updated_at on every group write', async () => {
    let clock = T0;
    const fake = new FakeSub2Api({ now: () => clock });
    const made = await fake.request('POST', 'admin/accounts', { name: 'born', platform: 'anthropic', type: 'apikey', credentials: { api_key: 'sk-x' }, group_ids: [11], expires_at: 1, auto_pause_on_expired: true }) as { id: number };
    expect(fake.account(made.id)).toMatchObject({ schedulable: true });
    fake.tickExpiry();
    expect(fake.account(made.id)).toMatchObject({ schedulable: false });
    clock += 1_000;
    await fake.request('PUT', 'admin/groups/12', { model_routing_enabled: false });
    expect(fake.group(12)).toMatchObject({ updated_at: new Date(T0 + 1_000).toISOString() });
  });

  it('answers faults as the live wire would', async () => {
    const fake = new FakeSub2Api();
    fake.failNext({ path: 'admin/groups/11', as: '401', applied: false });
    await expect(fake.request('GET', 'admin/groups/11')).rejects.toBeInstanceOf(OwnSessionExpired);
    fake.failNext({ method: 'GET', path: /^admin\/accounts\/101$/, as: 'html404', applied: false });
    await expect(fake.request('GET', 'admin/accounts/101')).rejects.toMatchObject({ status: 404, code: 'HTTP_404', reason: undefined });
    fake.failNext({ method: 'PUT', path: 'admin/groups/11', as: 'timeout', applied: true });
    await expect(fake.request('PUT', 'admin/groups/11', { model_routing: { m: [101] } })).rejects.toMatchObject({ status: 504, code: 'UPSTREAM_TIMEOUT' });
    expect(fake.group(11)).toMatchObject({ model_routing: { m: [101] } });
  });
});

describe('demo mode reads what the changes wrote', () => {
  it('DemoOwnGateway with the demo’s FakeSub2Api shows a routing write in the next read', async () => {
    const env = world();
    const gateway = new DemoOwnGateway(env.fake);
    const before = normalizeOwn({ ...ownPayloads(T0), groups: await gateway.read('groups', { until: T0 }), accounts: await gateway.read('accounts', { until: T0 }) });
    expect(before.groups.find(group => group.id === '11')).toMatchObject({ modelRouting: {}, modelRoutingEnabled: false });
    await env.run({ ...routeNew, keys: { 'claude-sonnet-5-5': { before: null, after: ['101'] } } }, 0);
    const after = normalizeOwn({ ...ownPayloads(T0), groups: await gateway.read('groups', { until: T0 }), accounts: await gateway.read('accounts', { until: T0 }) });
    expect(after.groups.find(group => group.id === '11')).toMatchObject({ modelRouting: { 'claude-sonnet-5-5': ['101'] }, modelRoutingEnabled: true });
    // The sample accounts read the same through the fake as from the payloads.
    expect(after.accounts).toEqual(normalizeOwn(ownPayloads(T0)).accounts);
  });
});
