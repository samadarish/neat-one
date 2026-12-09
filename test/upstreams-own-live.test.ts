import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCapabilities, Sub2ApiClient, Sub2ApiError } from '@kineticrouter/sub2api-client';
import type { OwnAccount } from '@kineticrouter/portal-contract/upstreams';
import {
  errorReport, healthReport, matchAccounts, normalizeOwn, retriedOnly, routingFromSub2Api, ruleRouting, servesModel,
  type OwnAccountRaw, type OwnGroupRaw, type OwnUsage,
} from '@kineticrouter/upstream-client';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { createSession } from '../apps/bff/src/session-store';
import { createBackgroundReader } from '../apps/bff/src/upstreams/background-reader';
import { FakeSub2Api } from '../apps/bff/src/upstreams/fixtures/fake-sub2api';
import { ownPayloads } from '../apps/bff/src/upstreams/fixtures/own';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import { OwnService } from '../apps/bff/src/upstreams/own';
import { DemoOwnGateway, LiveOwnGateway, OwnReadError, ownPath, ownReadError, readOwnPayloads, type OwnGateway } from '../apps/bff/src/upstreams/own-gateway';
import { applyOps, buildPlan } from '../apps/bff/src/upstreams/plan';
import { resolveRef } from '../apps/bff/src/upstreams/ops';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore } from '../apps/bff/src/upstreams/store';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';
import { changesWorld } from './fixtures/upstreams-changes';

vi.mock('@hono/node-server/conninfo', () => ({ getConnInfo: () => ({ remote: { address: '127.0.0.1' } }) }));

const now = Date.UTC(2026, 10, 30, 18);
const minutes = (value: number) => new Date(now - value * 60_000).toISOString();

/**
 * A fresh demo: the sample providers and a sample Sub2API (FakeSub2Api, which
 * the owner can edit as in Sub2API itself), with no delays. `gateway`
 * replaces the sample Sub2API.
 */
async function demo(options: { gateway?: OwnGateway } = {}) {
  const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
  await service.seed(now);
  const fake = new FakeSub2Api({ now: () => now });
  const sample = new DemoOwnGateway(fake);
  const own = new OwnService(service, () => 0, { gateway: () => options.gateway ?? sample, demo: true });
  await own.refresh(now, true);
  const at = new Date(now);
  const group = async (name: string) => (await own.margins(at)).groups.find(item => item.group.name === name)!;
  const row = async (name: string, model: string) => (await group(name)).rows.find(item => item.model === model)!;
  return { service, own, fake, group, row, account: async (name: string) => (await own.platform()).accounts.find(item => item.name === name)! };
}

describe('who serves a model, read from Sub2API', () => {
  const group = (extra: Partial<OwnGroupRaw> = {}): OwnGroupRaw => ({ id: 'g', name: 'g', description: '', platform: 'anthropic', multiplier: 1, status: 'active', exclusive: false, subscription: false, modelRoutingEnabled: true, modelRouting: {}, ...extra });
  const account = (id: string, extra: Partial<Pick<OwnAccount, 'models' | 'schedulable' | 'priority' | 'status'>> = {}) => ({ id, groupIds: ['g'], status: 'active', models: [] as string[], schedulable: true, priority: 1 as number | null, ...extra });
  const sold = (...models: string[]) => models.map(model => ({ groupId: 'g', model }));
  const route = (groups: OwnGroupRaw[], accounts: Array<ReturnType<typeof account>>, model: string) => routingFromSub2Api(groups, accounts, sold(model)).g![model]!;

  it('uses an exact rule first, then the longest prefix*, and makes every other serving account a backup', () => {
    const accounts = [account('a'), account('b'), account('c')];
    const routing = { 'claude-*': ['b'], 'claude-opus-*': ['c'], 'claude-x': ['a'] };
    expect(route([group({ modelRouting: routing })], accounts, 'claude-x')).toEqual({ mode: 'rule', rule: 'claude-x', on: ['a'], backup: ['b', 'c'], composite: null });
    expect(route([group({ modelRouting: routing })], accounts, 'claude-y')).toMatchObject({ mode: 'rule', rule: 'claude-*', on: ['b'], backup: ['a', 'c'] });
    expect(route([group({ modelRouting: routing })], accounts, 'claude-opus-9')).toMatchObject({ rule: 'claude-opus-*', on: ['c'] });
  });

  it('lets Sub2API decide with no rule, with the switch off, or in a group Model Routing does not cover', () => {
    const accounts = [account('a'), account('b')];
    expect(route([group()], accounts, 'm')).toEqual({ mode: 'sub2api', rule: null, on: ['a', 'b'], backup: [], composite: null });
    expect(route([group({ modelRouting: { m: ['a'] }, modelRoutingEnabled: false })], accounts, 'm')).toMatchObject({ mode: 'sub2api', rule: null, on: ['a', 'b'] });
    expect(route([group({ platform: 'gemini', modelRouting: { m: ['a'] } })], accounts, 'm')).toMatchObject({ mode: 'sub2api', on: ['a', 'b'] });
    // Without a rule, the lowest priority value goes first and the others wait.
    expect(route([group()], [account('a', { priority: 5 }), account('b', { priority: 1 })], 'm')).toMatchObject({ on: ['b'], backup: ['a'] });
  });

  it('leaves out paused accounts and accounts whose model list leaves the model out', () => {
    const accounts = [account('a', { schedulable: false }), account('b', { models: ['other'] }), account('c', { models: ['m', 'x'] }), account('d', { status: 'disabled' }), account('e', { models: ['m*'] })];
    expect(route([group({ modelRouting: { m: ['a', 'c'] } })], accounts, 'm')).toEqual({ mode: 'rule', rule: 'm', on: ['c'], backup: ['e'], composite: null });
    // Every listed account out: Sub2API falls back to normal selection, and says which rule it skipped.
    expect(route([group({ modelRouting: { m: ['a', 'b'] } })], accounts, 'm')).toMatchObject({ mode: 'sub2api', rule: 'm', on: ['c', 'e'] });
    expect(servesModel([], 'anything')).toBe(true);
    expect(servesModel(['claude-*'], 'claude-x')).toBe(true);
    expect(servesModel(['gpt-x'], 'claude-x')).toBe(false);
  });

  it('marks a model a composite route covers, and counts routed accounts with no known provider group as unknown', () => {
    expect(route([group({ composite: [{ model: 'claude-*', platform: 'anthropic' }] })], [account('a')], 'claude-x').composite).toBe('claude-* → anthropic');
    const refs = [{ upstreamId: 'p', upstreamName: 'P', baseUrl: 'https://p.example', groups: ['x'] }];
    const raw = (id: string, baseUrl: string | null): OwnAccountRaw => ({ id, name: id, platform: 'anthropic', type: 'apikey', baseUrl, groupIds: ['g'], status: 'active', costMultiplier: null, billingGroup: null });
    const matched = matchAccounts([raw('a', 'https://p.example'), raw('u', 'https://elsewhere.example'), raw('b', 'https://p.example')], [], refs);
    const ruled = route([group({ modelRouting: { m: ['a', 'u'] } })], matched, 'm');
    expect(ruled).toMatchObject({ on: ['a', 'u'], backup: ['b'] });
    expect(ruleRouting(ruled, matched)).toMatchObject({ unknownShare: 50, sources: [{ upstreamId: 'p', group: 'x', share: 50, accounts: ['a', 'b'] }] });
  });
});

describe('the sample Sub2API, read the way the live one is', () => {
  it('has no rules, pauses or model lists, so Sub2API decides every model as before', async () => {
    const { own } = await demo();
    const report = await own.margins(new Date(now));
    expect(report.groups.flatMap(group => group.rows).every(row => row.routingMode === 'auto' && row.routingRule === null && row.composite === null)).toBe(true);
    expect(report.notes).toEqual([]);
    const accounts = (await own.platform()).accounts;
    expect(accounts.every(account => account.schedulable && account.models.length === 0 && account.priority === 1)).toBe(true);
  });

  it('reads back a rule set on Sub2API itself, and plans from it: on is listed, backup is the rest that serves, off is out of the list', async () => {
    const { own, fake, group, row } = await demo();
    const claude = (await group('claude')).group.id;
    fake.editGroup(claude, { model_routing: { 'claude-sonnet-5-5': [102] }, model_routing_enabled: true });
    await own.refresh(now, true);
    const sonnet = await row('claude', 'claude-sonnet-5-5');
    expect(sonnet).toMatchObject({ routingMode: 'model', routingRule: 'claude-sonnet-5-5' });
    expect(sonnet.sources.map(source => `${source.upstreamId}:${source.role}:${source.share}`)).toEqual(['harbor-relay:on:100', 'lumen-api:backup:0']);
    // Lumen is a backup today; switching it off takes the model out of its own (unshared) account's list. The rule already says Harbor.
    // Its list is empty (every model), so Stage 3 writes it out in full only once that is ticked.
    const unticked = await own.plan({ kind: 'model_routing', groupId: claude, model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'harbor-relay', group: 'claude-pro', role: 'on' }] }, now);
    expect(unticked.blocked).toMatch(/model list is empty, which means every model/);
    const off = await own.plan({ kind: 'model_routing', groupId: claude, model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'harbor-relay', group: 'claude-pro', role: 'on' }], allowExplicitList: true }, now);
    expect(off.steps.map(step => step.text)).toEqual(['Take claude-sonnet-5-5 out of lumen-claude-svip’s model list']);
    expect(off.effects[0]!.after.backup).toEqual([]);
    // Handing it back removes the rule.
    const back = await own.plan({ kind: 'model_routing', groupId: claude, model: 'claude-sonnet-5-5', sources: null }, now);
    expect(back.steps.map(step => step.text)).toEqual([expect.stringMatching(/^Remove the routing rule for claude-sonnet-5-5 in claude/)]);
    expect(back.effects[0]!.after.servedBy.sort()).toEqual(['Harbor Relay · claude-pro', 'Lumen API · svip']);
  });

  it('blocks a per-model choice that a prefix* rule or a composite route decides', async () => {
    const { own, fake, group } = await demo();
    const claude = (await group('claude')).group.id;
    fake.editGroup(claude, { model_routing: { 'claude-*': [101] }, model_routing_enabled: true });
    await own.refresh(now, true);
    // Stage 3 (C6): a rule for the model alone is written, which Sub2API uses instead of the prefix rule, and the preview says so.
    const plan = await own.plan({ kind: 'model_routing', groupId: claude, model: 'claude-sonnet-5-5', sources: [{ upstreamId: 'harbor-relay', group: 'claude-pro', role: 'on' }], allowExplicitList: true }, now);
    expect(plan.warnings.join(' ')).toMatch(/The Model Routing rule claude-\* in claude covers claude-sonnet-5-5 today/);

    const base = new DemoOwnGateway();
    const mixed: OwnGateway = {
      read: async (endpoint, params) => endpoint === 'compositeRoutes' && params?.groupId === '15'
        ? { code: 0, data: [{ model_pattern: 'grok-*', platform: 'openai' }] }
        : base.read(endpoint, params),
    };
    const composite = await demo({ gateway: mixed });
    const cn = (await composite.group('cn-models')).group.id;
    expect((await composite.row('cn-models', 'grok-4.7')).composite).toBe('grok-* → openai');
    const blocked = await composite.own.plan({ kind: 'model_routing', groupId: cn, model: 'grok-4.7', sources: [{ upstreamId: 'lumen-api', group: 'default', role: 'on' }] }, now);
    expect(blocked.blocked).toMatch(/composite route \(grok-\* → openai\)/);
  });

  it('leaves a paused account out of who serves a model and out of the providers you have an account at', async () => {
    const { own, fake, row } = await demo();
    const before = await row('cn-models', 'deepseek-v4-pro');
    expect(before.sources.some(source => source.upstreamId === 'orbit-gate')).toBe(true);
    fake.editAccount(108, { schedulable: false });
    await own.refresh(now, true);
    const after = await row('cn-models', 'deepseek-v4-pro');
    expect(after.sources.some(source => source.upstreamId === 'orbit-gate')).toBe(false);
    expect(after.options.filter(option => option.upstreamId === 'orbit-gate').every(option => option.account === 'no')).toBe(true);
  });

  it('prefers Sub2API’s billing snapshot over a group you chose, and says so', async () => {
    const { own, account } = await demo();
    await own.setAccountGroup('102', { upstreamId: 'harbor-relay', group: 'default' });
    expect((await account('harbor-claude-pro')).match).toMatchObject({ group: 'claude-pro', groupSource: 'billing_snapshot', conflict: { chosen: 'default' } });
  });
});

describe('a change, previewed and read back from the sample Sub2API', () => {
  it('reads back from Sub2API as the preview predicts (applyOps): the new account, its routing and an address switch', async () => {
    const w = await changesWorld(now);
    const groupId = (await w.group('claude-max')).group.id;
    const request = { kind: 'setup' as const, upstreamId: 'lumen-api', group: 'svip', groupId, models: ['claude-sonnet-5-5'], start: 'main' as const };
    const world = await w.own.changeWorld({ fresh: false, removed: [] });
    const built = buildPlan(world.context, request);
    const change = await w.apply(request);
    expect(change.state).toBe('applied');
    const steps = (await w.store.getChange(change.id))!.steps;
    const predicted = applyOps(world.own, built.ops, ref => resolveRef(ref, steps)!);
    const read = normalizeOwn(w.fake.overlay(ownPayloads(now)));
    const created = built.ops.findIndex(op => op.kind === 'own.createAccount');
    const id = resolveRef({ step: created, field: 'id' }, steps)!;
    const pick = (account: OwnAccountRaw | undefined) => account && { groupIds: account.groupIds, modelMapping: account.modelMapping, baseUrl: account.baseUrl, schedulable: account.schedulable, priority: account.priority, concurrency: account.concurrency };
    expect(pick(read.accounts.find(account => account.id === id))).toEqual(pick(predicted.accounts.find(account => account.id === id)));
    const routing = (snapshot: typeof read) => snapshot.groups.find(group => group.id === groupId)!;
    expect(routing(read).modelRouting).toEqual(routing(predicted).modelRouting);
    expect(routing(read).modelRoutingEnabled).toBe(routing(predicted).modelRoutingEnabled);
    // Every other account and group reads back as before.
    const others = (snapshot: typeof read) => ({ accounts: snapshot.accounts.filter(account => account.id !== id).map(pick), groups: snapshot.groups.filter(group => group.id !== groupId).map(group => group.modelRouting) });
    expect(others(read)).toEqual(others(world.own));

    const move = { kind: 'accounts_route' as const, accountIds: ['105'], url: 'https://cdd.cobalt-hub.example' };
    const before = await w.own.changeWorld({ fresh: true, removed: [] });
    const moved = buildPlan(before.context, move);
    expect((await w.apply(move)).state).toBe('applied');
    const after = normalizeOwn(w.fake.overlay(ownPayloads(now)));
    expect(after.accounts.find(account => account.id === '105')!.baseUrl).toBe(applyOps(before.own, moved.ops, () => '').accounts.find(account => account.id === '105')!.baseUrl);
    expect(after.accounts.find(account => account.id === '105')!.baseUrl).toBe('https://cdd.cobalt-hub.example/v1');
  });
});

describe('two error lists, kept apart', () => {
  const failure = (id: number, requestId: string | null, accountId: string, at: string, status = 502, message = 'Upstream returned 502 Bad Gateway') => ({ id, ...(requestId ? { request_id: requestId } : {}), created_at: at, account_id: accountId, group_id: '1', model: 'claude-x', status_code: status, error_type: 'upstream_error', message });

  it('keeps what customers got as errors, and the rest of the provider failures as retried, once each', () => {
    const snapshot = normalizeOwn({
      requestErrors: { items: [failure(1, 'r1', 'a', minutes(30)), failure(2, 'r2', 'b', minutes(20))] },
      upstreamErrors: { items: [
        failure(10, 'r1', 'a', minutes(30)), // the same failure the customer got: counted once, as theirs
        failure(11, 'r1', 'c', minutes(31)), // the attempt before it, on another account: retried
        failure(11, 'r1', 'c', minutes(31)), // the same row twice
        failure(12, 'r3', 'a', minutes(10), 529, 'Overloaded'), // recovered on another account
        failure(13, null, 'b', minutes(5)), // no request id: kept
      ] },
    });
    expect(snapshot.errors.map(error => [error.id, error.requestId])).toEqual([['1', 'r1'], ['2', 'r2']]);
    expect(snapshot.retried!.map(error => error.id)).toEqual(['11', '12', '13']);
    expect(retriedOnly([], snapshot.retried!)).toHaveLength(3);
  });

  it('counts retried failures against the account that failed, never in its success rate or as yours', () => {
    const account = (id: string, upstreamId: string): OwnAccount => ({
      id, name: `acct-${id}`, platform: 'anthropic', type: 'apikey', baseUrl: null, groupIds: ['1'], status: 'active', costMultiplier: null, schedulable: true, priority: 1, models: [], requests: 0,
      match: { upstreamId, upstreamName: upstreamId.toUpperCase(), group: 'g', groupSource: 'manual', reason: '', via: 'address', route: null },
    });
    const accounts = [account('a', 'p'), account('c', 'q')];
    const usage: OwnUsage[] = Array.from({ length: 20 }, (_, index) => ({ id: `u${index}`, at: minutes(index * 10 + 1), groupId: '1', accountId: 'a', model: 'claude-x', inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 0, stream: true, firstTokenMs: 500, durationMs: 2_000 }));
    const errors = [{ id: 'e1', at: minutes(15), groupId: '1', accountId: 'a', model: 'claude-x', status: 502, type: '', message: 'Upstream returned 502 Bad Gateway' }];
    const retried = [
      { id: 'r1', at: minutes(12), groupId: '1', accountId: 'a', model: 'claude-x', status: 529, type: 'upstream_error', message: 'Overloaded' },
      { id: 'r2', at: minutes(14), groupId: '1', accountId: 'c', model: 'claude-x', status: 529, type: 'upstream_error', message: 'Overloaded' },
    ];
    const health = (withRetried: boolean) => healthReport({
      usage, errors, ...(withRetried ? { retried } : {}), accounts, window: '24h', now, listed: [],
      key: model => ({ id: model, catalogModelId: model }), price: () => null,
    });
    const row = health(true).rows.find(item => item.upstreamId === 'p')!;
    expect(row).toMatchObject({ requests: 20, failed: 1, retried: 1, successPct: health(false).rows.find(item => item.upstreamId === 'p')!.successPct });
    expect(health(true).totals).toMatchObject({ failed: 1, retried: 2 });

    const report = errorReport({ window: '24h', now, own: errors, retried, accounts, panels: [] });
    const overloaded = report.issues.find(issue => issue.upstreamId === 'p' && issue.kind === 'vendor_overloaded')!;
    expect(overloaded).toMatchObject({ own: 0, retried: 1, panel: 0 });
    expect(overloaded.recent[0]).toMatchObject({ source: 'retried', account: 'acct-a' });
    expect(report.totals).toMatchObject({ own: 1, retried: 2 });
    expect(errorReport({ window: '24h', now, own: errors, accounts, panels: [] }).totals.own).toBe(report.totals.own);
  });

  it('in the demo, retried failures add a count and change nothing your customers saw', async () => {
    const { own, service } = await demo();
    const snapshot = normalizeOwn(ownPayloads(now));
    expect(snapshot.retried!.length).toBeGreaterThan(0);
    // Every customer-facing failure at a provider is in both lists; only Harbor's recovered ones are left as retried.
    expect(new Set(snapshot.retried!.map(error => `${error.accountId}:${error.status}`))).toEqual(new Set(['102:529']));
    const report = await own.errors('7d', now);
    const accounts = (await own.platform()).accounts;
    const without = errorReport({ window: '7d', now, own: snapshot.errors, accounts, panels: await service.errorPanels() });
    expect(report.totals).toMatchObject({ own: without.totals.own, panel: without.totals.panel, byCause: without.totals.byCause, urgent: without.totals.urgent });
    expect(report.totals.retried).toBe(snapshot.retried!.length);
    expect(Object.fromEntries(report.issues.map(issue => [issue.id, issue.own]))).toEqual(Object.fromEntries(without.issues.map(issue => [issue.id, issue.own])));
    const health = await own.health('7d', now);
    expect(health.rows.filter(row => row.retried > 0).every(row => row.upstreamId === 'harbor-relay' && row.group === 'claude-pro')).toBe(true);
  });
});

describe('reading your Sub2API in live mode', () => {
  it('builds every read from its name and typed parameters', () => {
    const window = { since: Date.UTC(2026, 10, 23, 18), until: now };
    expect(ownPath('groups')).toBe('admin/groups/all?include_inactive=true');
    expect(ownPath('usage', { ...window, page: 2, pageSize: 1000 })).toBe('admin/usage?page=2&page_size=1000&start_date=2026-11-22&end_date=2026-12-01&sort_by=created_at&sort_order=desc&timezone=UTC');
    expect(ownPath('requestErrors', { ...window, page: 1, pageSize: 1000 })).toBe('admin/ops/request-errors?page=1&page_size=1000&start_time=2026-11-23T18%3A00%3A00.000Z&end_time=2026-11-30T18%3A00%3A00.000Z');
    expect(ownPath('upstreamErrors', window)).toMatch(/^admin\/ops\/upstream-errors\?/);
    expect(ownPath('catalogue', { model: 'gemini 3/pro' })).toBe('admin/channels/model-pricing?model=gemini+3%2Fpro');
    expect(ownPath('compositeRoutes', { groupId: '15' })).toBe('admin/groups/15/composite-routes');
  });

  it('answers 423 when the administrator has not accepted the compliance notice, and lets their own sign-out through', async () => {
    const reading = (error: Sub2ApiError) => new LiveOwnGateway(async () => { throw error; }).read('groups', { until: now });
    await expect(reading(new Sub2ApiError({ status: 423, code: 'COMPLIANCE_REQUIRED', message: 'Locked' }))).rejects.toMatchObject({ name: 'UpstreamsError', status: 423, code: 'SUB2API_COMPLIANCE_REQUIRED', message: expect.stringMatching(/compliance notice/) });
    await expect(reading(new Sub2ApiError({ status: 401, code: 'SESSION_EXPIRED', message: 'Expired' }))).rejects.toBeInstanceOf(Sub2ApiError);
    const failed = reading(new Sub2ApiError({ status: 503, code: 'UNAVAILABLE', message: 'Down' }));
    await expect(failed).rejects.toBeInstanceOf(OwnReadError);
    await expect(failed).rejects.toMatchObject({ status: 502, code: 'OWN_READ_FAILED', upstreamStatus: 503 });
    await expect(new LiveOwnGateway().read('groups')).rejects.toMatchObject({ status: 503, code: 'OWN_READER_MISSING' });
  });

  it('reads the newest pages up to a limit, and says what it left out', async () => {
    const base = new DemoOwnGateway();
    const seen: number[] = [];
    const busy: OwnGateway = {
      async read(endpoint, params = {}) {
        if (endpoint !== 'usage') return base.read(endpoint, params);
        seen.push(params.page!);
        const items = Array.from({ length: params.pageSize! }, (_, index) => ({ id: `${params.page}-${index}`, created_at: new Date(now - ((params.page! - 1) * params.pageSize! + index) * 10_000).toISOString(), group_id: 11, account_id: 101, model: 'claude-sonnet-5-5', input_tokens: 1, output_tokens: 1 }));
        return { items, total: 50_000, page: params.page, page_size: params.pageSize, pages: 50 };
      },
    };
    const { payloads, notes } = await readOwnPayloads(busy, now);
    expect(seen).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
    expect((payloads.usage as { items: unknown[] }).items).toHaveLength(20_000);
    expect(notes).toEqual([{ kind: 'usage_capped', text: expect.stringMatching(/^Showing the last 20,000 of about 50,000 requests of the last 7 days, since 28 Nov 2026, 10:26 UTC\. Margins, health/) }]);
  });

  it('leaves failures empty with a note when ops monitoring is off, or says to check when there are none', async () => {
    const base = new DemoOwnGateway();
    const off: OwnGateway = { read: async (endpoint, params) => endpoint === 'requestErrors' || endpoint === 'upstreamErrors' ? Promise.reject(new OwnReadError(404, 'Not found')) : base.read(endpoint, params) };
    const read = await readOwnPayloads(off, now);
    expect(normalizeOwn(read.payloads)).toMatchObject({ errors: [], retried: [] });
    expect(read.notes).toEqual([{ kind: 'ops_monitoring_off', text: expect.stringMatching(/did not give its failed requests \(it answered 404\)\. It keeps them only while ops monitoring is on/) }]);
    const quiet: OwnGateway = { read: async (endpoint, params) => endpoint === 'requestErrors' || endpoint === 'upstreamErrors' ? { items: [], total: 0 } : base.read(endpoint, params) };
    expect((await readOwnPayloads(quiet, now)).notes).toEqual([{ kind: 'no_failures', text: expect.stringMatching(/reported no failed requests in the last 7 days/) }]);
  });

  it('reads when a page needs it: once within a minute, again after, and one read for callers at the same time', async () => {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
    await service.seed(now);
    const base = new DemoOwnGateway();
    let reads = 0;
    let readers: Array<string | undefined> = [];
    const gateways = (read?: (path: string) => Promise<unknown>): OwnGateway => ({
      async read(endpoint, params) {
        if (endpoint === 'groups') { reads += 1; readers.push(read ? String(await read('who')) : undefined); }
        return base.read(endpoint, params);
      },
    });
    let clock = now;
    const own = new OwnService(service, () => 0, { gateway: gateways, demo: false, now: () => clock });
    const admin = own.withReader(async () => 'admin');
    const first = await admin.margins(new Date(clock));
    expect(reads).toBe(1);
    expect(readers).toEqual(['admin']);
    expect(first.readAt).toBe(new Date(now).toISOString());
    clock += 59_000;
    await admin.health('24h', clock);
    await admin.errors('24h', clock);
    expect(reads).toBe(1);
    clock += 2_000;
    const second = await admin.platform();
    expect(reads).toBe(2);
    expect(second.syncedAt).toBe(new Date(now + 61_000).toISOString());
    clock += 61_000;
    readers = [];
    await Promise.all([admin.margins(new Date(clock)), admin.health('24h', clock), admin.errors('24h', clock), admin.runway(clock), admin.platform()]);
    expect(reads).toBe(3);
  });

  it('never hands one administrator another’s session failure from a read they shared: it reads again with its own', async () => {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
    await service.seed(now);
    const base = new DemoOwnGateway();
    // Like LiveOwnGateway: the reader of the request reads, and its errors are converted.
    const gateways = (read?: (path: string) => Promise<unknown>): OwnGateway => ({
      async read(endpoint, params) {
        if (endpoint === 'groups') {
          try { await read!(ownPath(endpoint, params)); } catch (error) { throw ownReadError(error, endpoint); }
        }
        return base.read(endpoint, params);
      },
    });
    const failures: Array<[number, Record<string, unknown>, boolean]> = [
      [401, { name: 'Sub2ApiError', status: 401 }, true],
      [423, { name: 'UpstreamsError', status: 423, code: 'SUB2API_COMPLIANCE_REQUIRED' }, true],
      [403, { name: 'OwnReadError', status: 502, upstreamStatus: 403 }, true],
      // Your Sub2API failing is not about a session: everyone waiting gets it, and nobody reads again.
      [503, { name: 'OwnReadError', status: 502, upstreamStatus: 503 }, false],
    ];
    for (const [status, rejection, retried] of failures) {
      const own = new OwnService(service, () => 0, { gateway: gateways, demo: false, now: () => now });
      const calls: string[] = [];
      let fail = () => undefined as void;
      const failed = new Promise<void>(resolve => { fail = resolve; });
      const other = own.withReader(async () => {
        calls.push('other');
        await failed;
        throw new Sub2ApiError({ status, code: 'FAILED', message: 'Failed' });
      });
      const mine = own.withReader(async () => { calls.push('mine'); return {}; });
      const theirs = other.health('24h', now);
      theirs.catch(() => undefined);
      await vi.waitFor(() => expect(calls).toEqual(['other']));
      // This request joins the read the other administrator started, which then fails.
      const ours = mine.health('24h', now);
      ours.catch(() => undefined);
      await new Promise(resolve => setTimeout(resolve, 10));
      fail();
      await expect(theirs, String(status)).rejects.toMatchObject(rejection);
      if (retried) {
        expect((await ours).window, String(status)).toBe('24h');
        expect(calls, String(status)).toEqual(['other', 'mine']);
      } else {
        await expect(ours, String(status)).rejects.toMatchObject(rejection);
        expect(calls, String(status)).toEqual(['other']);
      }
    }
  });
});

describe('live mode through the BFF', () => {
  const instances: Array<ReturnType<typeof createApp>> = [];
  afterEach(async () => {
    for (const instance of instances.splice(0)) {
      await Promise.all([instance.store.close(), instance.analytics.close(), instance.websiteSettings.close(), instance.playgroundSettings.close(), instance.conversations.close(), instance.authFlows.close(), instance.upstreams.close()]);
    }
  });
  const profile = { id: '42', role: 'admin', status: 'active', username: 'Administrator', email: 'admin@example.test', avatarUrl: null, balance: '0', concurrency: 1 };

  it('answers 423 SUB2API_COMPLIANCE_REQUIRED, without signing the administrator out, until the notice is accepted', async () => {
    const methods: string[] = [];
    const client = new Sub2ApiClient('https://account.test/api/v1', async (input, init) => {
      const path = new URL(String(input)).pathname.replace('/api/v1/', '');
      if (path === 'user/profile') return new Response(JSON.stringify({ code: 0, data: profile }), { headers: { 'content-type': 'application/json' } });
      if (path.startsWith('admin/')) {
        methods.push(init?.method ?? 'GET');
        return new Response(JSON.stringify({ code: 423, message: 'Accept the compliance notice first' }), { status: 423, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected upstream request: ${path}`);
    });
    const instance = createApp(undefined, { client, analyticsEnabled: false, upstreams: { enabled: true, mode: 'live', encryptionKey: 'c'.repeat(24) + '-live-sealing-key-for-tests' } });
    instances.push(instance);
    const session = createSession({
      user: profile,
      tokens: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000 },
      capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
    });
    await instance.store.set(session);
    const headers = { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' };
    for (const path of ['/margins', '/health', '/own']) {
      const response = await instance.app.request(`/portal/v1/admin/upstreams${path}`, { headers });
      expect(response.status, path).toBe(423);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe('SUB2API_COMPLIANCE_REQUIRED');
    }
    // Still signed in, and only GETs were sent.
    expect(await instance.store.get(session.id)).toBeTruthy();
    expect(methods.every(method => method === 'GET')).toBe(true);
  });
});

/**
 * Stage 4 (design 7.3): your Sub2API read by the background reader (with the
 * admin key) and by the pages (with an administrator's session) into one
 * rolling store, in turns and at the same moment. Requests and failures show
 * up over time, some a few minutes after they happened.
 */
describe('the background reader beside the signed-in read', () => {
  const MINUTE = 60_000;
  const T = Date.UTC(2026, 11, 6, 12);
  type Row = { at: number; shows: number; body: Record<string, unknown> };

  /** A Sub2API whose traffic shows up over time: each read sees what had shown up by `clock`, newest first, paged. */
  function arrivingSub2Api(lists: { usage: Row[]; requestErrors: Row[]; upstreamErrors: Row[] }) {
    let clock = T;
    const sorted = Object.fromEntries(Object.entries(lists).map(([name, rows]) => [name, [...rows].sort((left, right) => right.at - left.at)])) as typeof lists;
    const page = (rows: Row[], url: URL) => {
      const number = Number(url.searchParams.get('page') ?? 1), size = Number(url.searchParams.get('page_size') ?? 1000);
      return { items: rows.slice((number - 1) * size, number * size).map(row => row.body), total: rows.length, page: number, page_size: size, pages: Math.max(1, Math.ceil(rows.length / size)) };
    };
    const visible = (rows: Row[], from: number, to: number) => rows.filter(row => row.shows <= clock && row.at >= from && row.at <= to);
    const reads: string[] = [];
    /** One read, by path as both readers send it (relative to /api/v1), answered without the envelope. */
    const answer = (path: string): unknown => {
      const url = new URL(path, 'https://sub2api.test/');
      const name = url.pathname.slice(1);
      if (name === 'admin/usage') {
        reads.push(name);
        // Whole days, as Sub2API takes them.
        const from = Date.parse(`${url.searchParams.get('start_date')}T00:00:00.000Z`), to = Date.parse(`${url.searchParams.get('end_date')}T00:00:00.000Z`) + 86_400_000 - 1;
        return page(visible(sorted.usage, from, to), url);
      }
      if (name === 'admin/ops/request-errors' || name === 'admin/ops/upstream-errors') {
        reads.push(name);
        const rows = name === 'admin/ops/request-errors' ? sorted.requestErrors : sorted.upstreamErrors;
        return page(visible(rows, Date.parse(url.searchParams.get('start_time')!), Date.parse(url.searchParams.get('end_time')!)), url);
      }
      if (name === 'admin/groups/all' || name === 'admin/accounts/upstream-billing-rates') return [];
      if (name === 'admin/channels' || name === 'admin/accounts') return { items: [], total: 0 };
      if (name === 'admin/channels/model-pricing') return { found: false };
      throw new Error(`Unexpected read: ${path}`);
    };
    const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      expect((init.method ?? 'GET').toUpperCase()).toBe('GET');
      const url = new URL(String(input));
      const data = answer(url.pathname.replace(/^\/api\/v1\//, '') + url.search);
      return new Response(JSON.stringify({ code: 0, message: 'success', data }), { headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    return { answer, fetch, reads, setClock: (time: number) => { clock = time; } };
  }

  const request = (id: number, at: number, lateMs = 0): Row => ({
    at, shows: at + lateMs,
    body: { id, created_at: new Date(at).toISOString(), group_id: 11, account_id: 101, model: 'claude-sonnet-5-5', input_tokens: 1_000, output_tokens: 200, cache_read_tokens: 0, cache_creation_tokens: 0, actual_cost: 0.01, first_token_ms: 800, duration_ms: 4_000, stream: true },
  });
  const failure = (id: number, at: number, lateMs = 0): Row => ({
    at, shows: at + lateMs,
    body: { id, created_at: new Date(at).toISOString(), group_id: 11, account_id: 101, model: 'claude-sonnet-5-5', status_code: 529, message: 'overloaded' },
  });

  /**
   * Both readers on one memory store, at T + each step's minutes: the
   * background reader, the signed-in read (OwnService with LiveOwnGateway on
   * a fake admin read), or both at the same moment. Returns the store and the
   * cursors after each step.
   */
  async function interleave(lists: { usage: Row[]; requestErrors: Row[]; upstreamErrors: Row[] }) {
    const sub2api = arrivingSub2Api(lists);
    const store = new MemoryUpstreamStore();
    let clock = T;
    const service = new UpstreamService(store, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
    const own = new OwnService(service, () => 0, { gateway: () => new LiveOwnGateway(async path => sub2api.answer(path)), demo: false, now: () => clock, maxAgeMs: 0 });
    const reader = createBackgroundReader({ baseUrl: 'https://sub2api.test/api/v1', key: `adm_sc_${'k'.repeat(32)}`, signal: new AbortController().signal, store, fetch: sub2api.fetch });
    const both = { background: () => reader.ingest(clock), page: () => own.refresh(clock, true) };
    const steps: Array<[number, Array<keyof typeof both>]> = [[0, ['background', 'page']], [0.5, ['background']], [1, ['page']], [16, ['background', 'page']], [31, ['background']], [31, ['page']]];
    const cursors = [];
    const outcomes = [];
    for (const [minutes, who] of steps) {
      clock = T + minutes * MINUTE;
      sub2api.setClock(clock);
      const results = await Promise.all(who.map(name => both[name]()));
      outcomes.push(...results.filter(Boolean));
      cursors.push(await store.readOwnCursors());
    }
    return { store, cursors, outcomes, reads: sub2api.reads };
  }

  const expectMonotonic = (cursors: Array<Awaited<ReturnType<MemoryUpstreamStore['readOwnCursors']>>>) => {
    for (const [index, current] of cursors.entries()) {
      const before = cursors[index - 1];
      if (!before) continue;
      for (const list of ['usage', 'requestErrors', 'upstreamErrors'] as const) {
        expect(current[list]!.through >= before[list]!.through, `${list} through at step ${index}`).toBe(true);
        expect(current[list]!.coveredFrom >= before[list]!.coveredFrom, `${list} coveredFrom at step ${index}`).toBe(true);
      }
      expect(current.usage!.rawFrom >= before.usage!.rawFrom, `rawFrom at step ${index}`).toBe(true);
    }
  };

  it('counts every request and failure exactly once, whoever reads it and when', async () => {
    // 400 requests from 2 hours before to 26 minutes after the first read, every 4th showing up 4 minutes late; failures likewise.
    const spread = (count: number, index: number) => T - 120 * MINUTE + Math.floor(index * (146 * MINUTE) / count);
    const usage = Array.from({ length: 400 }, (_, index) => request(index + 1, spread(400, index), index % 4 === 0 ? 4 * MINUTE : 0));
    const requestErrors = Array.from({ length: 60 }, (_, index) => failure(index + 1, spread(60, index), index % 3 === 0 ? 2 * MINUTE : 0));
    const upstreamErrors = Array.from({ length: 30 }, (_, index) => failure(index + 1, spread(30, index) + 7_000));
    const { store, cursors, outcomes, reads } = await interleave({ usage, requestErrors, upstreamErrors });

    expect(outcomes).toHaveLength(4);
    expect(outcomes.every(outcome => typeof outcome === 'object' && outcome.ok)).toBe(true);
    expect(reads.filter(read => read === 'admin/usage').length).toBeGreaterThanOrEqual(8);
    const traffic = await store.readOwnTraffic('');
    expect(traffic.totals.reduce((sum, total) => sum + total.requests, 0)).toBe(usage.length);
    expect(traffic.requestErrors).toHaveLength(requestErrors.length);
    expect(traffic.upstreamErrors).toHaveLength(upstreamErrors.length);
    expect(new Set(traffic.requestErrors.map(row => row.id)).size).toBe(requestErrors.length);
    expectMonotonic(cursors);
    expect(cursors.at(-1)!.usage!.through).toBe(new Date(T + 31 * MINUTE).toISOString());
  });

  it('counts an incomplete first read (more than 20,000 requests) once, and everything after it', async () => {
    // 25,000 requests 10 seconds apart before the first read: each reader's first read stops after its 20,000 newest.
    const before = Array.from({ length: 25_000 }, (_, index) => request(index + 1, T - (index + 1) * 10_000));
    const after = Array.from({ length: 50 }, (_, index) => request(25_001 + index, T + MINUTE + index * 29_000, index % 5 === 0 ? 3 * MINUTE : 0));
    const { store, cursors, outcomes } = await interleave({ usage: [...before, ...after], requestErrors: [], upstreamErrors: [] });

    expect(outcomes[0]).toMatchObject({ ok: true, complete: false });
    const traffic = await store.readOwnTraffic('');
    expect(traffic.totals.reduce((sum, total) => sum + total.requests, 0)).toBe(20_000 + after.length);
    expectMonotonic(cursors);
    // Complete from the oldest of those 20,000 on.
    expect(cursors.at(-1)!.usage!.coveredFrom).toBe(new Date(T - 20_000 * 10_000).toISOString());
  }, 60_000);
});
