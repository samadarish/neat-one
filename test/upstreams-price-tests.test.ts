import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SPEND_LIMITS, probePlanInputSchema, routeTestInputSchema, spendLimitsOf, type ProbePlanInput, type ProbeResult, type SpeedTestPlanInput, type UsageLog,
} from '@kineticrouter/portal-contract/upstreams';
import { newApiLogs } from '@kineticrouter/upstream-client';
import { FakePanels } from '../apps/bff/src/upstreams/fixtures/fake-panels';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import {
  AllowList, isRef, newChangeId, type HandlerRegistry, type KeyBox, type Op, type OpHandler, type OpOutcome, type PanelWire, type RunContext, type StepRecord,
} from '../apps/bff/src/upstreams/ops';
import { billedTokens, marketplaceNotes, measuredSpend, planProbeRun, readStream, TestRuns, type TestCandidate, type TestKey, type TestRun, type TestRunContext } from '../apps/bff/src/upstreams/probe-live';
import { createKeyBox } from '../apps/bff/src/upstreams/secrets';
import { UpstreamService, notSentText, stopReasonOf, type SpeedTestResult } from '../apps/bff/src/upstreams/service';
import { billedNotes, createChangeService, type ChangeScope } from '../apps/bff/src/upstreams/changes';
import { createExecutor, type RunWires } from '../apps/bff/src/upstreams/executor';
import type { OwnService } from '../apps/bff/src/upstreams/own';
import { MemoryUpstreamStore } from '../apps/bff/src/upstreams/store';
import { runSync, splitTestRows } from '../apps/bff/src/upstreams/sync';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';

/*
 * Price tests and the model speed test as Stage 3 changes (design 5.4), in
 * demo composition: the sample providers, the sample panels of
 * fixtures/fake-panels.ts, the handlers the service hands the executor, and
 * its test hooks. A small loop stands in for the executor (T2): it holds
 * the cap as changes.ts does, sends the ops (check, send, read back an
 * unknown outcome, stop at the first step that is not done, still run the
 * `always` log read and deletes), then finishes and settles to what the
 * panel showed. No network, no real waiting.
 */

const START = Date.UTC(2026, 10, 29, 12);

async function seeded(options: { firstByteMs?: (url: string) => number } = {}) {
  const clock = { now: START };
  const transport = new FixtureTransport(() => 0);
  const panels = new FakePanels({ demo: transport.panels, now: () => clock.now, wait: async ms => { clock.now += ms; }, ...(options.firstByteMs ? { firstByteMs: options.firstByteMs } : {}) });
  const service = new UpstreamService(new MemoryUpstreamStore(), transport, new FixtureIconFetcher(() => 0), new FixtureRouteProber(0), { panels, now: () => clock.now });
  await service.seed(START);
  const keys = createKeyBox({ mode: 'demo' });
  const handlers = service.providerHandlers({ now: () => clock.now, wait: async ms => { clock.now += ms; }, clock: () => clock.now });
  return { clock, panels, service, keys, handlers };
}

type World = Awaited<ReturnType<typeof seeded>>;
type RunOptions = {
  /** Called after each step is recorded. */
  after?: (position: number, steps: StepRecord[]) => void;
  /** Wraps the panel wire each step uses. */
  wire?: (wire: PanelWire) => PanelWire;
};

/** A stand-in for the executor: the run's steps as stored. */
async function execute(w: World, changeId: string, ops: Op[], options: RunOptions = {}): Promise<StepRecord[]> {
  const steps: StepRecord[] = [];
  const sealed = new Map<number, string>();
  let stopped = false;
  for (const [position, op] of ops.entries()) {
    const at = new Date(w.clock.now).toISOString();
    if (stopped && !op.always) { steps.push({ position, op, state: 'planned', updatedAt: at }); continue; }
    const handler = (w.handlers as unknown as HandlerRegistry)[op.kind] as unknown as OpHandler<Op>;
    const ctx: RunContext = {
      changeId, runId: 'run-1', position,
      resolve: id => {
        if (!isRef(id)) return id;
        const step = steps.find(item => item.position === id.step);
        const value = step?.result?.id ?? step?.foundId;
        if (!value) throw new Error('That step made nothing.');
        return value;
      },
      own: { request: async () => { throw new Error('No Sub2API wire here.'); } },
      panel: id => (options.wire ?? (wire => wire))(w.service.panelWire(id)),
      keys: w.keys as KeyBox, sealedKey: async ref => sealed.get(ref.step), allow: new AllowList(),
      draining: () => false, deadline: Number.POSITIVE_INFINITY, now: () => w.clock.now, wait: async ms => { w.clock.now += ms; },
    };
    let outcome: OpOutcome;
    try {
      const check = await handler.check(op, ctx);
      if (Array.isArray(check)) outcome = { state: 'failed', message: 'changed', definite: true, difference: check };
      else if (check === 'already') outcome = { state: 'done', note: 'already' };
      else {
        const sentAt = w.clock.now;
        outcome = await handler.send(op, ctx);
        if (outcome.state === 'unknown') outcome = await handler.readBack(op, ctx, sentAt);
      }
    } catch (error) {
      // As the executor records a step whose handler threw (a key that was never made, for one).
      outcome = { state: 'failed', message: error instanceof Error ? error.message : 'failed', definite: true, notSent: true };
    }
    const sealedKey = (outcome as { sealedKey?: string }).sealedKey;
    if (sealedKey) sealed.set(position, sealedKey);
    steps.push(outcome.state === 'done' ? { position, op, state: 'done', updatedAt: at, ...(outcome.result ? { result: outcome.result } : {}), ...(outcome.note ? { note: outcome.note } : {}), ...(outcome.warning ? { warning: outcome.warning } : {}) }
      : outcome.state === 'failed' ? { position, op, state: 'failed', updatedAt: at, message: outcome.message, definite: outcome.definite, ...(outcome.notSent ? { notSent: true } : {}) }
      : { position, op, state: 'unknown', updatedAt: at, message: outcome.message, ...(outcome.foundId ? { foundId: outcome.foundId } : {}) });
    options.after?.(position, steps);
    if (outcome.state !== 'done') stopped = true;
  }
  return steps;
}

/** A test run as changes.ts runs it: plan, reserve the cap, begin, send, finish, settle. */
async function test(w: World, kind: 'price_test' | 'speed_test', upstreamId: string, input: ProbePlanInput | SpeedTestPlanInput, options: RunOptions = {}) {
  const hooks = w.service.testHooks();
  const built = hooks.plan(kind, await hooks.context(upstreamId, w.clock.now), input);
  expect(built.plan.blocked).toBeNull();
  const changeId = newChangeId();
  const limits = spendLimitsOf(await w.service.store.readSettings());
  const first = built.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : [])[0]!;
  const at = new Date(w.clock.now).toISOString();
  const reservation = await w.service.store.reserveSpend({ changeId, upstreamId, day: at.slice(0, 10), wantUsd: Math.min(input.maxSpendUsd, limits.perTestUsd), minUsd: first.estimateUsd, perProviderDayUsd: limits.perProviderDayUsd, globalDayUsd: limits.globalDayUsd, at });
  if (!reservation.ok) throw new Error('budget');
  await hooks.begin({ kind, upstreamId, changeId, built, capUsd: reservation.capUsd });
  const steps = await execute(w, changeId, built.ops, options);
  const finished = await hooks.finish({ kind, upstreamId, change: { id: changeId, steps }, built, capUsd: reservation.capUsd });
  await w.service.store.settleSpend(changeId, upstreamId, finished.spentUsd, finished.spend.state === 'pending');
  return { built, steps, changeId, capUsd: reservation.capUsd, spentUsd: finished.spentUsd, spend: finished.spend, pending: finished.pending, result: finished.result };
}

/** Today's spend at one provider, as the budget counts it. */
const bookedAt = async (w: World, upstreamId: string) => (await w.service.store.spendToday(new Date(START).toISOString().slice(0, 10))).byProvider[upstreamId] ?? 0;

const sentTo = (w: World, path: string) => w.panels.requests.filter(request => request.path.split('?')[0] === path);

describe('price test limits', () => {
  it('refuses a limit above $5, and a model speed test without its preview’s hash and the click’s token', () => {
    expect(probePlanInputSchema.safeParse({ items: [{ group: 'vip', model: 'x' }], maxSpendUsd: 6 }).success).toBe(false);
    expect(probePlanInputSchema.safeParse({ items: [{ group: 'vip', model: 'x' }], maxSpendUsd: 5 }).success).toBe(true);
    expect(routeTestInputSchema.safeParse({ mode: 'model', group: 'vip', model: 'x', maxSpendUsd: 1 }).success).toBe(false);
    expect(routeTestInputSchema.safeParse({}).success).toBe(true);
  });

  it('offers every missing price, and one listed price per group to check', async () => {
    const { service } = await seeded();
    const orbit = await service.probePlan('orbit-gate');
    expect(orbit.candidates.filter(item => item.reason === 'missing').map(item => item.model).sort()).toEqual(['glm-5.3-flash', 'minimax-m3']);
    expect(orbit.candidates.every(item => item.requests === 4)).toBe(true);
    expect((await service.probePlan('lumen-api')).candidates.filter(item => item.reason === 'spot_check').map(item => item.group).sort()).toEqual(['default', 'svip', 'vip']);
  });

  it('caps a run at the limit cut to today’s budgets, and blocks one the budget cannot start', async () => {
    const w = await seeded();
    const input = { items: [{ group: 'default', model: 'claude-haiku-5' }], maxSpendUsd: 1 };
    const fresh = await w.service.planTests('harbor-relay', 'price_test', input, w.clock.now);
    // Settings allow $0.50 a test.
    expect(fresh.plan.capUsd).toBe(DEFAULT_SPEND_LIMITS.perTestUsd);
    expect(fresh.plan.warnings).toContain('Settings allow at most $0.50 a test, so this one may spend $0.50.');
    const day = new Date(w.clock.now).toISOString();
    await w.service.store.reserveSpend({ changeId: 'earlier0001', upstreamId: 'harbor-relay', day: day.slice(0, 10), wantUsd: 1.9, minUsd: 0, perProviderDayUsd: 2, globalDayUsd: 10, at: day });
    const later = await w.service.planTests('harbor-relay', 'price_test', input, w.clock.now);
    expect(later.plan.capUsd).toBe(0.1);
    expect(later.plan.budget).toMatchObject({ providerLeftUsd: 0.1, globalLeftUsd: 8.1 });
    await w.service.store.settleSpend('earlier0001', 'harbor-relay', 2);
    const spent = await w.service.planTests('harbor-relay', 'price_test', input, w.clock.now);
    expect(spent.plan.blocked).toBe('Today’s test budget for Harbor Relay has $0.00 left, not enough for one request.');
    // Another day has a budget of its own.
    expect((await w.service.planTests('harbor-relay', 'price_test', input, w.clock.now + 86_400_000)).plan.blocked).toBeNull();
  });

  it('the preview hash follows the items and the limit, not the clock', async () => {
    const w = await seeded();
    const input = { items: [{ group: 'vip', model: 'glm-5.3-flash' }], maxSpendUsd: 0.5 };
    const one = await w.service.planTests('orbit-gate', 'price_test', input, w.clock.now);
    const later = await w.service.planTests('orbit-gate', 'price_test', input, w.clock.now + 3_600_000);
    expect(later.plan.hash).toBe(one.plan.hash);
    expect((await w.service.planTests('orbit-gate', 'price_test', { ...input, maxSpendUsd: 0.4 }, w.clock.now)).plan.hash).not.toBe(one.plan.hash);
    expect((await w.service.planTests('orbit-gate', 'price_test', { ...input, items: [...input.items, { group: 'vip', model: 'minimax-m3' }] }, w.clock.now)).plan.hash).not.toBe(one.plan.hash);
    // Symbols stand for what is known only when sent.
    expect(one.plan.steps.map(step => step.call)).toEqual(['POST /api/token/', 'GET /api/token/{the temporary key}', 'POST /v1/chat/completions', 'GET /api/log/self', 'DELETE /api/token/{the temporary key}']);
    expect(one.plan.steps[4]).toMatchObject({ always: true });
    expect(one.plan.aboutSeconds).toBeGreaterThan(0);
  });

  it('a run covers at most 3 provider groups and 12 requests; the rest wait for another run', () => {
    const candidate = (group: string, model: string): TestCandidate => ({ group, model, reason: 'missing', requests: 2, estimateUsd: 0.002, api: 'chat_completions', shapes: [{ inputTokens: 100, outputTokens: 6, estimateUsd: 0.001 }, { inputTokens: 50, outputTokens: 6, estimateUsd: 0.001 }] });
    const context = (candidates: TestCandidate[]): TestRunContext => ({
      upstream: { id: 'p', name: 'P', platform: 'newapi', apiAddresses: ['https://p.example'], marketplace: false }, candidates, models: [],
      budget: { providerLeftUsd: 2, globalLeftUsd: 10, limits: DEFAULT_SPEND_LIMITS }, now: START,
    });
    const groups = ['a', 'b', 'c', 'd', 'e'].map(group => candidate(group, 'm'));
    const byGroup = planProbeRun(context(groups), { items: groups.map(({ group, model }) => ({ group, model })), maxSpendUsd: 0.5 });
    expect(byGroup.plan.items.map(item => item.group)).toEqual(['a', 'b', 'c']);
    expect(byGroup.plan.later.map(item => item.group)).toEqual(['d', 'e']);
    expect(byGroup.plan.warnings).toContain('Testing the first 3 of 5; run again for the rest.');
    expect(byGroup.ops.filter(op => op.kind === 'provider.createKey')).toHaveLength(3);
    const many = Array.from({ length: 8 }, (_, index) => candidate('a', `m${index}`));
    const byRequests = planProbeRun(context(many), { items: many.map(({ group, model }) => ({ group, model })), maxSpendUsd: 0.5 });
    expect(byRequests.plan.items).toHaveLength(6);
    expect(byRequests.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : [])).toHaveLength(12);
    // Every request sets max_tokens.
    expect(byRequests.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []).every(request => request.maxTokens >= 1)).toBe(true);
  });
});

describe('price tests on the sample panels', () => {
  it('finds missing prices from a few real requests, settles to what the logs charged, reads the balance, and deletes its key', async () => {
    const w = await seeded();
    const before = (await w.service.detail('orbit-gate')).upstream.balanceRaw!;
    const { steps, result, spentUsd, capUsd } = await test(w, 'price_test', 'orbit-gate', { items: [{ group: 'vip', model: 'glm-5.3-flash' }, { group: 'vip', model: 'minimax-m3' }], maxSpendUsd: 0.5 });
    expect(steps.map(step => step.state)).toEqual(['done', 'done', 'done', 'done', 'done']);
    const probe = result as unknown as ProbeResult;
    expect(probe.items.every(item => item.ok)).toBe(true);
    expect(probe.requests).toBe(8);
    // glm-5.3-flash really costs ratio 0.075 × $2 × group 0.75 = $0.1125 per 1M input on this panel.
    expect(Math.abs(probe.items.find(item => item.model === 'glm-5.3-flash')!.listed!.input! - 0.1125) / 0.1125).toBeLessThan(0.02);
    expect((await w.service.detail('orbit-gate')).prices.find(item => item.model === 'glm-5.3-flash')).toMatchObject({ source: 'usage_logs', derivation: { fromTest: true } });
    // Spend: the log rows, in real USD, well inside the cap; the balance as the panel now says.
    expect(spentUsd).toBeGreaterThan(0);
    expect(spentUsd).toBeLessThanOrEqual(capUsd);
    expect(probe.spentUsd).toBe(spentUsd);
    expect((await w.service.detail('orbit-gate')).upstream.balanceRaw!).toBeCloseTo(before - w.panels.spentOf('orbit-gate'), 6);
    expect(probe.spentRaw).toBeCloseTo(w.panels.spentOf('orbit-gate'), 6);
    expect(probe.keys).toEqual({ created: [`kr-pt-${(result as { changeId: string }).changeId}-1`], deleted: true });
    expect(w.panels.keysOf('orbit-gate')).toHaveLength(0);
    // Every test request set max_tokens and was streamed, asking for its usage at the end; the key had a finite quota and a two-hour expiry.
    const sent = sentTo(w, '/v1/chat/completions');
    expect(sent).toHaveLength(8);
    expect(sent.every(request => Number.isSafeInteger((request.body as { max_tokens: number }).max_tokens))).toBe(true);
    expect(sent.every(request => (request.body as { stream: boolean; stream_options?: unknown }).stream === true && (request.body as { stream_options?: unknown }).stream_options !== undefined)).toBe(true);
    // Each prompt starts with text of its own, so no provider cache can reuse an earlier test's.
    const prompts = sent.map(request => (request.body as { messages: Array<{ content: string }> }).messages[0]!.content);
    expect(new Set(prompts).size).toBe(8);
    expect(prompts.every(prompt => prompt.startsWith(`Test ${(result as { changeId: string }).changeId}-`))).toBe(true);
    expect(probe.spend).toEqual({ state: 'known', usd: spentUsd, raw: probe.spentRaw, from: ['logs'] });
    const create = sentTo(w, '/api/token/').find(request => request.method === 'POST')!.body as Record<string, number | boolean>;
    expect(create.unlimited_quota).toBe(false);
    // The cap in the panel's raw quota: USD ÷ USD per raw unit × quota_per_unit, rounded up.
    const usdPerRaw = (await w.service.detail('orbit-gate')).upstream.usdPerRawUnit;
    expect(create.remain_quota).toBe(Math.ceil(capUsd / usdPerRaw * 500_000));
    expect(create.expired_time).toBe(Math.floor(START / 1000) + 7_200);
    // Only real rows were kept: the panel's own, as test rows.
    const rows = await w.service.store.readLogs('orbit-gate', 'test');
    expect(rows).toHaveLength(8);
    expect(rows.every(row => row.test && row.key?.name === `kr-pt-${(result as { changeId: string }).changeId}-1`)).toBe(true);
    expect((await w.service.store.spendToday(new Date(START).toISOString().slice(0, 10))).byProvider['orbit-gate']).toBeCloseTo(spentUsd, 8);
  });

  it('confirms a listed price is charged as listed, matching rows by X-Client-Request-ID', async () => {
    const w = await seeded();
    const { result, steps } = await test(w, 'price_test', 'harbor-relay', { items: [{ group: 'default', model: 'claude-haiku-5' }], maxSpendUsd: 0.5 });
    expect((result as unknown as ProbeResult).items[0]).toMatchObject({ ok: true, message: 'Charged as listed' });
    const create = sentTo(w, '/api/v1/keys').find(request => request.method === 'POST')!;
    expect(create.body).toMatchObject({ group_id: 1, expires_in_days: 1 });
    // The cap in the panel's balance unit: USD ÷ USD per balance unit, to 8 decimals (rounded down).
    const usdPerRaw = (await w.service.detail('harbor-relay')).upstream.usdPerRawUnit;
    expect((create.body as { quota: number }).quota).toBe(Math.floor(0.5 / usdPerRaw * 1e8) / 1e8);
    expect(sentTo(w, '/v1/messages')[0]!.headers['anthropic-version']).toBe('2023-06-01');
    expect(sentTo(w, '/v1/messages')[0]!.body).toMatchObject({ stream: true, max_tokens: 60 });
    // Rows were read before the delete (Sub2API's filter refuses a deleted key).
    const order = w.panels.requests.map(request => `${request.method} ${request.path.split('?')[0]}`);
    expect(order.lastIndexOf('GET /api/v1/usage')).toBeLessThan(order.indexOf('DELETE /api/v1/keys/701'));
    const rows = await w.service.store.readLogs('harbor-relay', 'test');
    expect(rows.map(row => row.id)).toEqual([`harbor-relay:${w.panels.logsOf('harbor-relay')[0]!.id}`]);
    expect(steps[3]!.note).toBe('Read back 1 of 1 log row.');
  });

  it('keeps the price list apart from what a test was charged when they differ, and stops offering it as a check', async () => {
    const w = await seeded();
    const kind = w.service.demo!.kindFor('harbor-relay', 'sub2api');
    if (kind.platform !== 'sub2api') throw new Error('Harbor Relay is a Sub2API sample panel');
    // From now on the panel charges its default group at ×1.1, while the price list from the last sync says ×1.
    w.service.demo!.register('harbor-relay', { ...kind, fixture: { ...kind.fixture, groups: kind.fixture.groups.map(group => group.name === 'default' ? { ...group, personal: 1.1 } : group) } });
    const { result } = await test(w, 'price_test', 'harbor-relay', { items: [{ group: 'default', model: 'claude-haiku-5' }], maxSpendUsd: 0.5 });
    expect((result as unknown as ProbeResult).items[0]).toMatchObject({
      ok: true, message: 'Charged +10% against the listed price, so costs now use what it charges',
      listed: { input: 0.8, output: 4 }, charged: { input: 0.88, output: 4.4 },
    });
    expect((await w.service.probePlan('harbor-relay')).candidates.some(item => item.group === 'default' && item.model === 'claude-haiku-5')).toBe(false);
  });

  it('matches rows without X-Client-Request-ID by model, time and tokens', async () => {
    const w = await seeded();
    const stripped = (wire: PanelWire): PanelWire => ({ ...wire, withKey: async input => {
      const reply = await wire.withKey(input);
      const { 'x-client-request-id': _id, ...headers } = reply.headers;
      return { ...reply, headers };
    } });
    const { result, steps } = await test(w, 'price_test', 'harbor-relay', { items: [{ group: 'default', model: 'claude-haiku-5' }], maxSpendUsd: 0.5 }, { wire: stripped });
    expect((result as unknown as ProbeResult).items[0]!.ok).toBe(true);
    expect(steps[3]!.note).toBe('Read back 1 of 1 log row.');
  });

  it('a created Sub2API key the panel shows as uncapped is deleted before any request (C28)', async () => {
    const w = await seeded();
    const { steps, spentUsd, result } = await test(w, 'price_test', 'harbor-relay', { items: [{ group: 'default', model: 'claude-haiku-5' }], maxSpendUsd: 0.5 }, {
      after: (position, done) => { if (position === 0) w.panels.editKey('harbor-relay', Number(done[0]!.result!.id), { quota: 0, unlimited: true }); },
    });
    // The log read runs after the stop too; with no request sent it reads nothing.
    expect(steps.map(step => step.state)).toEqual(['done', 'failed', 'planned', 'done', 'done']);
    expect(steps[3]!.note).toBe('Nothing to read: no test request reached the panel.');
    expect(sentTo(w, '/v1/messages')).toHaveLength(0);
    expect(w.panels.keysOf('harbor-relay')[0]!.deleted).toBe(true);
    expect(spentUsd).toBe(0);
    // Why the run stopped, in the failed step's own words.
    expect((result as unknown as ProbeResult).items[0]).toMatchObject({ ok: false, message: `Not sent: ${steps[1]!.message!.replace(/[.!]*$/, '.')}` });
    expect(steps[1]!.message).toBeTruthy();
  });

  it('with no log rows the key’s own counter counts; with no counter either, the charge is not known yet and nothing is booked for it', async () => {
    const w = await seeded();
    w.panels.consumeLogs('lumen-api', false);
    // A listed price checked with one request (a spot check).
    const check = (await w.service.testContext('lumen-api', w.clock.now)).candidates.find(item => item.reason === 'spot_check' && item.api)!;
    const item = { group: check.group, model: check.model };
    const counted = await test(w, 'price_test', 'lumen-api', { items: [item], maxSpendUsd: 0.5 });
    // One log-read phase: every 3 s for at most 18 s, on the injected clock.
    expect(counted.steps[3]).toMatchObject({ state: 'done', note: 'Read back 0 of 1 log row.', warning: expect.stringContaining('counters') });
    expect(sentTo(w, '/api/log/self')).toHaveLength(7);
    expect(counted.spend).toMatchObject({ state: 'known', from: ['counter'] });
    expect(counted.spentUsd).toBeGreaterThan(0);
    expect(counted.spentUsd).toBeLessThan(counted.capUsd);
    expect(await w.service.store.readLogs('lumen-api', 'test')).toHaveLength(0);
    const before = await bookedAt(w, 'lumen-api');

    const blind = await test(w, 'price_test', 'lumen-api', { items: [item], maxSpendUsd: 0.5 }, {
      after: position => { if (position === 2) w.panels.failNext({ upstreamId: 'lumen-api', method: 'GET', path: /^\/api\/token\/\d+$/, as: '500', applied: false }); },
    });
    // Neither a row nor the counter shows the charge: not known yet, never the key's cap.
    expect(blind.spend).toMatchObject({ state: 'pending', usd: 0, raw: 0, why: 'Its log rows had not arrived; the charge shows once Lumen API’s logs list them.' });
    expect(blind.spentUsd).toBe(0);
    expect((blind.result as unknown as ProbeResult).spend?.capUsd).toBeGreaterThan(0);
    expect(blind.pending).toMatchObject({ knownRaw: 0, keys: [{ name: `kr-pt-${blind.changeId}-1`, billable: 1 }] });
    expect(await bookedAt(w, 'lumen-api')).toBeCloseTo(before, 10);
    expect(await w.service.store.pendingSpend('lumen-api', '2026-01-01')).toEqual([expect.objectContaining({ changeId: blind.changeId, spentUsd: 0, pending: true })]);
  });

  it('scrubs a refused request’s text reply before cutting it, so no part of the key is kept (review)', async () => {
    const w = await seeded();
    const check = (await w.service.testContext('lumen-api', w.clock.now)).candidates.find(item => item.reason === 'spot_check' && item.api)!;
    let bare = '';
    // A gateway in front of the panel refuses the key and echoes it, bare, after a long preface.
    const echo = (wire: PanelWire): PanelWire => ({ ...wire, withKey: async input => {
      bare = input.key.replace(/^sk-/, '');
      // 160 characters, then the key: a cut at 200 before scrubbing would keep 39 of its characters, one short of the 40-character rule.
      return { status: 401, headers: { 'content-type': 'text/plain' }, body: `${'Your request was refused by the gateway. Token received:'.padEnd(160, '.')} ${bare}` };
    } });
    const { steps, result } = await test(w, 'price_test', 'lumen-api', { items: [{ group: check.group, model: check.model }], maxSpendUsd: 0.5 }, { wire: echo });
    expect(bare.length).toBeGreaterThanOrEqual(32);
    const kept = JSON.stringify({ steps, result });
    expect(steps[2]!.warning).toMatch(/^HTTP 401: Your request was refused/);
    for (let at = 0; at + 8 <= bare.length; at++) expect(kept).not.toContain(bare.slice(at, at + 8));
  });

  it('a key whose delete fails is left over, and the result says so', async () => {
    const w = await seeded();
    w.panels.failNext({ upstreamId: 'harbor-relay', method: 'DELETE', path: /^\/api\/v1\/keys\/\d+$/, as: '500', applied: false });
    const { steps, result } = await test(w, 'price_test', 'harbor-relay', { items: [{ group: 'default', model: 'claude-haiku-5' }], maxSpendUsd: 0.5 });
    expect(steps[4]).toMatchObject({ state: 'failed', definite: false });
    const probe = result as unknown as ProbeResult;
    expect(probe.leftover).toEqual([{ name: `kr-pt-${probe.changeId}-1`, keyId: steps[0]!.result!.id }]);
    expect(probe.keys.deleted).toBe(false);
  });

  it('stops 75 s after the first request, so one slow request still leaves time for the next', async () => {
    const w = await seeded();
    // Each reply takes 50 s: the second still starts (50 s after the first), the third would start at 100 s.
    const slow = (wire: PanelWire): PanelWire => ({ ...wire, withKey: async input => { const reply = await wire.withKey(input); w.clock.now += 50_000; return reply; } });
    const { steps } = await test(w, 'price_test', 'orbit-gate', { items: [{ group: 'vip', model: 'glm-5.3-flash' }], maxSpendUsd: 0.5 }, { wire: slow });
    expect(steps[2]!.note).toBe('Sent 2 of 4 requests; 2 answered. Stopped: 75 s passed since the first request.');
    expect(sentTo(w, '/v1/chat/completions')).toHaveLength(2);
  });
});

describe('a New API panel that numbers its log rows by position (a6api, 6 Dec 2026)', () => {
  it('matches each request to its own row once, when the rows arrive in different polls and their ids move on', async () => {
    const w = await seeded();
    w.panels.positionalLogIds('lumen-api', true);
    // A model speed test: one key, alike requests to each of the panel's addresses.
    // The second request is served and charged, but its reply never comes and its row shows 4 s later: after the first poll found the others.
    let sent = 0;
    const late = (wire: PanelWire): PanelWire => ({ ...wire, withKey: async input => {
      if (++sent === 2) w.panels.failNext({ upstreamId: 'lumen-api', method: 'POST', path: /^\/v1\//, as: 'charged_no_reply', applied: true, appearAfterMs: 4_000 });
      return wire.withKey(input);
    } });
    const { steps, spend } = await test(w, 'speed_test', 'lumen-api', { group: 'default', model: 'deepseek-v4-pro', maxSpendUsd: 0.5 }, { wire: late });
    const rows = w.panels.logsOf('lumen-api');
    expect(rows.length).toBeGreaterThan(2);
    expect(rows).toHaveLength(sent);
    // Every row was found once, though the late one took an id an older row had in the first poll.
    expect(steps[3]!.note).toBe(`Read back ${sent} of ${sent} log rows.`);
    const kept = await w.service.store.readLogs('lumen-api', 'test');
    expect(kept.map(log => log.id).sort()).toEqual(rows.map(row => `lumen-api:r:${row.request_id as string}`).sort());
    expect(spend).toMatchObject({ state: 'known', from: ['logs'] });
    expect(spend.raw).toBeCloseTo(w.panels.spentOf('lumen-api'), 8);
  });
});

describe('a reply that never comes (apikl, 5 Dec 2026)', () => {
  const item = { group: 'default', model: 'claude-haiku-5' };

  it('a request with no reply never books the key’s cap: a counter that shows nothing beyond the rows leaves it not known yet, and the log rows are read before the key is deleted', async () => {
    const w = await seeded();
    w.panels.failNext({ upstreamId: 'harbor-relay', method: 'POST', path: '/v1/messages', as: 'no_reply', applied: false });
    const { steps, spend, spentUsd, capUsd, result } = await test(w, 'price_test', 'harbor-relay', { items: [item], maxSpendUsd: 0.5 });
    expect(steps.map(step => step.state)).toEqual(['done', 'done', 'done', 'done', 'done']);
    expect(steps[2]!.note).toBe('Sent 1 of 1 request; 0 answered. Stopped: No reply within 20 s, so this group’s other requests were not sent.');
    // The log read waited for a row that never came, then read the key's counter, before the delete.
    const order = w.panels.requests.map(request => `${request.method} ${request.path.split('?')[0]}`);
    expect(order.filter(entry => entry === 'GET /api/v1/usage')).toHaveLength(7);
    const counter = order.indexOf('GET /api/v1/keys/701', order.lastIndexOf('GET /api/v1/usage'));
    expect(counter).toBeGreaterThan(order.lastIndexOf('GET /api/v1/usage'));
    expect(counter).toBeLessThan(order.indexOf('DELETE /api/v1/keys/701'));
    expect(steps[3]).toMatchObject({ note: 'Read back 0 of 1 log row.', warning: expect.stringContaining('counters') });
    // The panel's counter says $0, but a counter lags as the rows do: not known yet (never $0 as final, never the $0.50 cap).
    expect(spend).toMatchObject({ state: 'pending', usd: 0, raw: 0, from: [], why: 'A reply did not finish; the charge shows once Harbor Relay’s logs list it.' });
    expect(spentUsd).toBe(0);
    expect(capUsd).toBe(0.5);
    expect(await bookedAt(w, 'harbor-relay')).toBe(0);
    expect((result as unknown as ProbeResult).items[0]).toMatchObject({ ok: false, message: 'No reply within 20 s. Its price is not known yet.' });
    expect(w.panels.keysOf('harbor-relay')[0]!.deleted).toBe(true);
  });

  it('when neither a row nor the counter shows it, the charge is not known yet; a later sync that reads the row settles it', async () => {
    const w = await seeded();
    // Served and charged, but the reply never arrives, and its row shows only a minute later; the key's counter cannot be read.
    w.panels.failNext({ upstreamId: 'harbor-relay', method: 'POST', path: '/v1/messages', as: 'charged_no_reply', applied: true, appearAfterMs: 60_000 });
    const { changeId, spend, pending, result } = await test(w, 'price_test', 'harbor-relay', { items: [item], maxSpendUsd: 0.5 }, {
      after: position => { if (position === 2) w.panels.failNext({ upstreamId: 'harbor-relay', method: 'GET', path: /^\/api\/v1\/keys\/\d+$/, as: '500', applied: false }); },
    });
    await settledLater(w, { changeId, spend, pending, result });
  });

  it('a key counter that lags with its row is not taken as the charge: $0 at the end of the run stays not known, and the next sync settles it (review)', async () => {
    const w = await seeded();
    // Served and charged, the reply never arrives, and both its row and the key's counter show it only a minute later.
    w.panels.failNext({ upstreamId: 'harbor-relay', method: 'POST', path: '/v1/messages', as: 'charged_no_reply', applied: true, appearAfterMs: 60_000 });
    const run = await test(w, 'price_test', 'harbor-relay', { items: [item], maxSpendUsd: 0.5 });
    // The counter was read (and read $0) before the key was deleted.
    const order = w.panels.requests.map(request => `${request.method} ${request.path.split('?')[0]}`);
    const counter = order.indexOf('GET /api/v1/keys/701', order.lastIndexOf('GET /api/v1/usage'));
    expect(counter).toBeGreaterThan(order.lastIndexOf('GET /api/v1/usage'));
    expect(counter).toBeLessThan(order.indexOf('DELETE /api/v1/keys/701'));
    expect(run.steps[3]).toMatchObject({ note: 'Read back 0 of 1 log row.', warning: 'Some rows had not arrived in time, and the keys’ counters do not show those charges yet: they show once the panel’s logs list them.' });
    expect(run.pending).toMatchObject({ knownRaw: 0, keys: [{ name: `kr-pt-${run.changeId}-1`, billable: 1, noReply: true }] });
    await settledLater(w, run);
  });

  /** A test whose charge is not known yet, kept as changes.ts keeps it; a minute later the panel lists the row, and the next sync settles it. */
  async function settledLater(w: World, { changeId, spend, pending, result }: Pick<Awaited<ReturnType<typeof test>>, 'changeId' | 'spend' | 'pending' | 'result'>) {
    expect(spend).toMatchObject({ state: 'pending', usd: 0, why: 'A reply did not finish; the charge shows once Harbor Relay’s logs list it.' });
    expect(spend.capUsd).toBeCloseTo(0.5, 4);
    expect(await bookedAt(w, 'harbor-relay')).toBe(0);
    expect(w.panels.keysOf('harbor-relay')[0]!.deleted).toBe(true);
    // As changes.ts keeps it: the change with what to look for, and its line in the change log.
    const at = new Date(w.clock.now).toISOString();
    await w.service.store.createChange({
      id: changeId, runId: 'run-1', clientToken: null, adminId: '1', kind: 'price_test', state: 'final', at, updatedAt: at, title: 'Price test on Harbor Relay',
      detail: '1 model · spend limit $0.50 · charge not known yet.', request: {}, hash: 'h', warnings: [], steps: [], upstreamIds: ['harbor-relay'], groupIds: [], targets: [], undoneAt: null,
      testResult: result, pendingSpend: pending,
    });
    // A minute later the panel lists the row; the next sync reads it (with the panel's other usage) and settles the charge.
    w.clock.now += 61_000;
    const charged = w.panels.spentOf('harbor-relay');
    expect(charged).toBeGreaterThan(0);
    await syncWithPanelRows(w, 'harbor-relay');
    const change = (await w.service.store.getChange(changeId))!;
    const usdPerRaw = (await w.service.detail('harbor-relay')).upstream.usdPerRawUnit;
    expect(change.testResult?.spend).toMatchObject({ state: 'known', from: ['logs'], settledAt: expect.any(String) });
    expect((change.testResult?.spend as { raw: number }).raw).toBeCloseTo(charged, 8);
    expect(change.testResult?.spentUsd).toBeCloseTo(charged * usdPerRaw, 8);
    expect(change.pendingSpend).toBeUndefined();
    expect(change.detail).toMatch(/^1 model · spend limit \$0\.50 · charged \$/);
    expect(await bookedAt(w, 'harbor-relay')).toBeCloseTo(charged * usdPerRaw, 8);
    expect(await w.service.store.pendingSpend('harbor-relay', '2026-01-01')).toEqual([]);
  }

  it('a run that stops early still reads the log rows of every key it sent requests with, before deleting it', async () => {
    const w = await seeded();
    const spots = (await w.service.testContext('harbor-relay', w.clock.now)).candidates.filter(candidate => candidate.reason === 'spot_check' && candidate.api);
    // One listed price in each of two provider groups: two temporary keys.
    const items = [...new Map(spots.map(candidate => [candidate.group, { group: candidate.group, model: candidate.model }])).values()].slice(0, 2);
    expect(items).toHaveLength(2);
    // The second key cannot be made (the panel limits key creates): the run stops there.
    const { steps, spend, result } = await test(w, 'price_test', 'harbor-relay', { items, maxSpendUsd: 0.5 }, {
      after: position => { if (position === 2) w.panels.failNext({ upstreamId: 'harbor-relay', method: 'POST', path: '/api/v1/keys', as: '429', applied: false }); },
    });
    expect(steps.slice(0, 8).map(step => `${step.op.kind} ${step.state}`)).toEqual([
      'provider.createKey done', 'provider.checkKey done', 'provider.sendTests done',
      'provider.createKey failed', 'provider.checkKey planned', 'provider.sendTests planned',
      'provider.readTestLogs done', 'provider.deleteKey done',
    ]);
    // The second key was never made, so no delete went to the panel for it.
    expect(w.panels.requests.filter(request => request.method === 'DELETE')).toHaveLength(1);
    expect(steps[6]!.note).toBe('Read back 1 of 1 log row.');
    expect(spend).toMatchObject({ state: 'known', from: ['logs'] });
    expect(spend.raw).toBeCloseTo(w.panels.spentOf('harbor-relay'), 8);
    expect((result as unknown as ProbeResult).items.map(item => item.ok)).toEqual([true, false]);
    expect(w.panels.keysOf('harbor-relay').every(key => key.deleted)).toBe(true);
  });

  it('a model the group does not serve is refused at once: its other requests are not sent, and it costs nothing', async () => {
    const w = await seeded();
    w.panels.failNext({ upstreamId: 'orbit-gate', method: 'POST', path: '/v1/chat/completions', as: 'model_404', applied: false });
    const { result, spend, steps } = await test(w, 'price_test', 'orbit-gate', { items: [{ group: 'vip', model: 'glm-5.3-flash' }], maxSpendUsd: 0.5 });
    expect((result as unknown as ProbeResult).items[0]).toMatchObject({ ok: false, message: 'Not served in this group: Model "glm-5.3-flash" is not supported by any configured account in this group. Skipped in tests until a sync shows it served, 7 days at most.' });
    expect(steps[2]!.note).toBe('Sent 1 of 4 requests; 0 answered.');
    expect(sentTo(w, '/v1/chat/completions')).toHaveLength(1);
    expect(spend).toMatchObject({ state: 'known', usd: 0 });
    expect(w.panels.keysOf('orbit-gate')).toHaveLength(0);
  });
});

describe('a test trial mode refuses (maticai, 7 Dec 2026)', () => {
  /** The real change service and executor over the sample panels, with UPSTREAMS_WRITE_ALLOW naming other things only. */
  async function trialWorld(options: { writeAllow?: string[]; wire?: (wire: PanelWire, w: World) => PanelWire } = {}) {
    const w = await seeded();
    const store = w.service.store as MemoryUpstreamStore;
    const executor = createExecutor({ store, handlers: w.handlers as unknown as HandlerRegistry, keys: w.keys as KeyBox, now: () => w.clock.now, wait: async ms => { w.clock.now += ms; } });
    const changes = createChangeService({
      store, executor, settings: { mode: 'live', writes: true, writeAllow: options.writeAllow ?? ['group:44', 'account:52', 'provider:apikl-bd8909'] },
      providers: () => store.listProviders(), now: () => w.clock.now, tests: w.service.testHooks(),
    });
    const wrap = options.wire ?? (wire => wire);
    const wires: RunWires = { own: { request: async () => { throw new Error('No Sub2API wire here.'); } }, panel: id => wrap(w.service.panelWire(id), w) };
    const scope: ChangeScope = { adminId: '1', adminName: 'Admin', own: { markStale: () => undefined } as unknown as OwnService, wires: () => wires };
    return { w, changes, scope };
  }
  const NOT_SENT = 'Not sent: Trial mode: Orbit Gate (provider:orbit-gate) isn’t on the trial list (UPSTREAMS_WRITE_ALLOW), so nothing was sent.';

  it('says per model why nothing was sent, naming the provider with its entry for the list', async () => {
    const { w, changes, scope } = await trialWorld();
    const input = { items: [{ group: 'vip', model: 'glm-5.3-flash' }, { group: 'vip', model: 'minimax-m3' }], maxSpendUsd: 0.5 };
    const plan = await changes.testPlan(scope, 'price_test', 'orbit-gate', input);
    const reply = await changes.test(scope, 'price_test', 'orbit-gate', { ...input, planHash: plan.hash!, clientToken: 'probe-click-trial-01' }) as unknown as ProbeResult;
    expect(reply.items.map(item => [item.ok, item.message])).toEqual([[false, NOT_SENT], [false, NOT_SENT]]);
    expect(reply.requests).toBe(0);
    // Nothing reached the panel: no key, no request.
    expect(sentTo(w, '/api/token/').filter(request => request.method === 'POST')).toHaveLength(0);
    expect(sentTo(w, '/v1/chat/completions')).toHaveLength(0);
    const [change] = await w.service.store.listChanges();
    expect(change!.steps.find(step => step.position === 0)).toMatchObject({ state: 'failed', notSent: true, message: 'Trial mode: Orbit Gate (provider:orbit-gate) isn’t on the trial list (UPSTREAMS_WRITE_ALLOW), so nothing was sent.' });
  });

  it('a model speed test says the same for each address', async () => {
    const { changes, scope } = await trialWorld();
    const input = { group: 'default', model: 'claude-sonnet-5-5', maxSpendUsd: 0.5 };
    const plan = await changes.testPlan(scope, 'speed_test', 'harbor-relay', input);
    const reply = await changes.test(scope, 'speed_test', 'harbor-relay', { ...input, planHash: plan.hash!, clientToken: 'speed-click-trial-01' }) as unknown as SpeedTestResult;
    expect(reply.routes.length).toBeGreaterThan(0);
    expect(reply.routes.every(route => route.test?.error === 'Not sent: Trial mode: Harbor Relay (provider:harbor-relay) isn’t on the trial list (UPSTREAMS_WRITE_ALLOW), so nothing was sent.')).toBe(true);
  });

  it('a step’s reason names the provider instead of its bare id, and keeps the id after “provider:”', () => {
    const step = (position: number, message?: string): StepRecord => ({ position, op: {} as Op, state: message ? 'failed' : 'done', updatedAt: '', ...(message ? { message } : {}) });
    expect(stopReasonOf([step(0), step(2, 'Later.'), step(1, 'Panel maticai-6f2b89 refused the key (provider:maticai-6f2b89).')], 'maticai-6f2b89', 'maticai')).toBe('Panel maticai refused the key (provider:maticai-6f2b89).');
    expect(stopReasonOf([step(0)], 'p', 'P')).toBeNull();
    expect(notSentText(null, 'the run stopped before it')).toBe('Not sent: the run stopped before it.');
    expect(notSentText('It refused', 'x')).toBe('Not sent: It refused.');
  });

  it('a run stopped by its time limit gives that reason, never a clean-up step’s failure (review)', () => {
    const timeUp = '75 s passed since the first test request, so the rest was not sent. Run the test again for it.';
    const cleanUpFailure = 'The panel answered: token not found';
    const step = (position: number, state: StepRecord['state'], kind: string, always = false, message?: string): StepRecord =>
      ({ position, op: { kind, ...(always ? { always: true } : {}) } as unknown as Op, state, updatedAt: '', ...(message ? { message } : {}) });
    const steps = [
      step(0, 'done', 'provider.createKey'), step(2, 'done', 'provider.sendTests'), step(3, 'planned', 'provider.createKey'), step(5, 'planned', 'provider.sendTests'),
      step(6, 'done', 'provider.readTestLogs', true), step(7, 'failed', 'provider.deleteKey', true, cleanUpFailure),
    ];
    // The executor keeps the time-up words as the change's message.
    expect(stopReasonOf(steps, 'orbit-gate', 'Orbit Gate', timeUp)).toBe(timeUp);
    // No stop message: the clean-up failure is still not the reason, so the generic text is kept.
    expect(stopReasonOf(steps, 'orbit-gate', 'Orbit Gate', null)).toBeNull();
    // The change's message fell back to that clean-up failure: not used either.
    expect(stopReasonOf(steps, 'orbit-gate', 'Orbit Gate', cleanUpFailure)).toBeNull();
    // A step before the stop that failed still wins over the stop message.
    expect(stopReasonOf([...steps, step(1, 'failed', 'provider.createKey', false, 'Refused by orbit-gate.')], 'orbit-gate', 'Orbit Gate', timeUp)).toBe('Refused by Orbit Gate.');
  });

  it('end to end: a run whose time is up, then a key delete that fails, says the time ran out for each model not sent (review)', async () => {
    // Each reply takes 80 s: the first group's first request uses up the 75 s, so the second group's key is never made.
    const slow = (wire: PanelWire, w: World): PanelWire => ({ ...wire, withKey: async input => { const reply = await wire.withKey(input); w.clock.now += 80_000; return reply; } });
    const { w, changes, scope } = await trialWorld({ writeAllow: [], wire: slow });
    // A sample provider with models to test in two groups: one temporary key each.
    let pick: { id: string; first: TestCandidate; second: TestCandidate } | null = null;
    for (const provider of await w.service.store.listProviders()) {
      const candidates = (await w.service.testContext(provider.id, w.clock.now)).candidates;
      const second = candidates.find(candidate => candidate.group !== candidates[0]!.group);
      if (second) { pick = { id: provider.id, first: candidates[0]!, second }; break; }
    }
    expect(pick).not.toBeNull();
    const { id, first, second } = pick!;
    w.panels.failNext({ upstreamId: id, method: 'DELETE', path: /^\/api\/(token|v1\/keys)\/\d+$/, as: '500', applied: false });
    const input = { items: [{ group: first.group, model: first.model }, { group: second.group, model: second.model }], maxSpendUsd: 0.5 };
    const plan = await changes.testPlan(scope, 'price_test', id, input);
    const reply = await changes.test(scope, 'price_test', id, { ...input, planHash: plan.hash!, clientToken: 'probe-click-timeup-01' }) as unknown as ProbeResult;
    const [change] = await w.service.store.listChanges();
    // The clean-up delete did fail, and its words are not the reason.
    expect(change!.steps.some(step => step.op.kind === 'provider.deleteKey' && step.state === 'failed')).toBe(true);
    const unsent = reply.items.find(item => item.group === second.group && item.model === second.model)!;
    expect(unsent.message).toBe('Not sent: 75 s passed since the first test request, so the rest was not sent. Run the test again for it.');
  });
});

describe('a model a provider group does not serve (apikl, 5 Dec 2026)', () => {
  const refused = 'Model "glm-5.3-flash" is not supported by any configured account in this group';
  const item = { group: 'vip', model: 'glm-5.3-flash' };
  /** A price test of glm-5.3-flash in vip on Orbit Gate that the panel refuses: not served there. */
  async function refusedTest() {
    const w = await seeded();
    w.panels.failNext({ upstreamId: 'orbit-gate', method: 'POST', path: '/v1/chat/completions', as: 'model_404', applied: false });
    const run = await test(w, 'price_test', 'orbit-gate', { items: [item], maxSpendUsd: 0.5 });
    return { w, run };
  }
  const notServedOf = async (w: World) => (await w.service.store.getProvider('orbit-gate'))!.notServed ?? [];
  const candidateOf = async (w: World) => (await w.service.probePlan('orbit-gate')).candidates.find(candidate => candidate.group === item.group && candidate.model === item.model)!;

  it('is remembered with the panel’s words and the date: not offered for tests, not a speed test, not a missing price', async () => {
    const w = await seeded();
    const missing = (await w.service.list()).find(upstream => upstream.id === 'orbit-gate')!.counts.missing;
    w.panels.failNext({ upstreamId: 'orbit-gate', method: 'POST', path: '/v1/chat/completions', as: 'model_404', applied: false });
    await test(w, 'price_test', 'orbit-gate', { items: [item], maxSpendUsd: 0.5 });
    expect(await notServedOf(w)).toEqual([{ ...item, at: expect.stringMatching(/^2026-11-29T/), message: refused, status: 404, listed: expect.any(String) }]);
    // Shown, with why and when, never ticked or counted.
    const candidate = await candidateOf(w);
    expect(candidate).toMatchObject({ reason: 'missing', skip: `Not served there: ${refused}, 29 Nov.`, notServed: { at: expect.stringMatching(/^2026-11-29T/), message: refused } });
    expect((await w.service.probePlan('orbit-gate')).candidates.find(other => other.model === 'minimax-m3')).not.toHaveProperty('skip');
    // Asked for anyway, nothing is sent for it.
    const hooks = w.service.testHooks();
    const context = await hooks.context('orbit-gate', w.clock.now);
    const built = hooks.plan('price_test', context, { items: [item], maxSpendUsd: 0.5 });
    expect(built.ops).toEqual([]);
    expect(built.plan.skipped).toEqual([{ ...item, reason: candidate.skip }]);
    expect(built.plan.blocked).toContain('Not served there');
    expect(hooks.plan('speed_test', context, { ...item, maxSpendUsd: 0.5 }).plan.blocked).toBe(candidate.skip);
    // Not a missing price any more: the price says why instead.
    expect((await w.service.list()).find(upstream => upstream.id === 'orbit-gate')!.counts.missing).toBe(missing - 1);
    expect((await w.service.detail('orbit-gate')).prices.find(price => price.group === item.group && price.model === item.model)).toMatchObject({ source: 'missing', notServed: { message: refused } });
  });

  it('clears when a later sync reads a request served there, not before', async () => {
    const { w } = await refusedTest();
    // A sync that shows nothing new for it keeps it.
    w.clock.now += 60_000;
    await runSync(w.service, new FixtureTransport(() => 0, w.service.demo!), 'orbit-gate', w.clock.now);
    expect(await notServedOf(w)).toHaveLength(1);
    // A request served for it since: offered again.
    w.clock.now += 60_000;
    await syncWithRows(w, 'orbit-gate', 'logs', [{ id: 990001, created_at: Math.floor(w.clock.now / 1000), type: 2, content: '', token_name: 'kineticrouter', model_name: item.model, quota: 50, prompt_tokens: 100, completion_tokens: 10 }]);
    expect(await notServedOf(w)).toEqual([]);
    expect(await candidateOf(w)).not.toHaveProperty('skip');
  });

  it('is offered again after 7 days, and cleared by a later test request that is answered', async () => {
    const { w } = await refusedTest();
    w.clock.now += 7 * 86_400_000;
    expect(await candidateOf(w)).not.toHaveProperty('skip');
    expect((await w.service.detail('orbit-gate')).prices.find(price => price.model === item.model)).not.toHaveProperty('notServed');
    // Tested again and answered this time: the old answer is dropped.
    await test(w, 'price_test', 'orbit-gate', { items: [item], maxSpendUsd: 0.5 });
    expect(await notServedOf(w)).toEqual([]);
  });

  it('a refusal for another reason is not remembered', async () => {
    const w = await seeded();
    w.panels.failNext({ upstreamId: 'orbit-gate', method: 'POST', path: '/v1/chat/completions', as: '500', applied: false });
    await test(w, 'price_test', 'orbit-gate', { items: [item], maxSpendUsd: 0.5 });
    expect(await notServedOf(w)).toEqual([]);
    expect(await candidateOf(w)).not.toHaveProperty('skip');
  });
});

/** A sync whose read also lists `rows`, raw as the panel lists them under `key` (Sub2API `usage`, One API `logs`). */
async function syncWithRows(w: World, upstreamId: string, key: 'usage' | 'logs', rows: unknown[]) {
  const fixtures = new FixtureTransport(() => 0, w.service.demo!);
  const transport = {
    readAll: async (...args: Parameters<FixtureTransport['readAll']>) => {
      const payloads = await fixtures.readAll(...args);
      const read = payloads[key] as { data: unknown[] | { items: unknown[] } };
      const data = Array.isArray(read.data) ? [...rows, ...read.data] : { ...read.data, items: [...rows, ...read.data.items] };
      return { ...payloads, [key]: { ...read, data } };
    },
  };
  await runSync(w.service, transport, upstreamId, w.clock.now);
}

/** A sync whose read also lists the sample panel's own usage rows (the test keys' rows among them), as a live read of the panel would. */
async function syncWithPanelRows(w: World, upstreamId: string) {
  const fixtures = new FixtureTransport(() => 0, w.service.demo!);
  const transport = {
    readAll: async (...args: Parameters<FixtureTransport['readAll']>) => {
      const payloads = await fixtures.readAll(...args);
      const usage = payloads.usage as { data: { items: unknown[] } };
      return { ...payloads, usage: { ...usage, data: { ...usage.data, items: [...w.panels.logsOf(upstreamId), ...usage.data.items] } } };
    },
  };
  await runSync(w.service, transport, upstreamId, w.clock.now);
}

describe('each key’s share of the cap (review)', () => {
  /** A run of two keys, one request of $0.05 each, with a $0.50 cap: as TestRuns.begin takes a built run. */
  function twoKeys() {
    const key = (position: number, group: string): Op[] => [
      { kind: 'provider.createKey', upstreamId: 'p', upstreamName: 'P', platform: 'sub2api', providerGroup: group, name: `kr-pt-{changeId}-${position}`, purpose: 'price_test', quota: 'cap', expiry: 'one_day', idempotencyKey: null },
      { kind: 'provider.sendTests', upstreamId: 'p', upstreamName: 'P', platform: 'sub2api', key: { step: position, field: 'id' }, name: 'n', mode: 'price', requests: [{ group, model: 'm', api: 'messages', maxTokens: 10, stream: false, estimateUsd: 0.05 }], maxMs: 60_000 },
    ];
    const runs = new TestRuns();
    const built = { kind: 'price_test', request: {}, plan: { items: [] }, ops: [...key(0, 'a'), ...key(2, 'b')] } as unknown as Parameters<TestRuns['begin']>[0]['built'];
    runs.begin({ changeId: 'c', kind: 'price_test', upstreamId: 'p', upstreamName: 'P', platform: 'sub2api', capUsd: 0.5, usdPerRaw: 1, marketplace: false, groups: ['a', 'b'], accountGroup: null, built });
    return runs;
  }

  it('never takes the whole cap for the first key, and never counts an earlier key below its quota when its counter lags', async () => {
    const runs = twoKeys();
    const first = (await runs.left('c', 0, async () => 0))!;
    expect(first.leftUsd).toBeCloseTo(0.25, 8);
    runs.quotaSet('c', 0, first.leftUsd);
    runs.keyMade('c', 0, '1', 'kr-pt-c-1');
    // Key 1's request was answered and billed, but its counter still reads 0: what is left is the cap minus its whole quota.
    expect((await runs.left('c', 2, async () => 0))!.leftUsd).toBeCloseTo(0.25, 8);
    // A counter in time that says more than the quota counts as it is.
    expect((await runs.left('c', 2, async () => 0.4))!.leftUsd).toBeCloseTo(0.1, 8);
    expect((await runs.left('c', 2, async () => 0.6))!.leftUsd).toBe(0);
  });
});

describe('a key’s requests stop at its cap', () => {
  it('sends the next request only while what may have been spent plus its estimate stays within the key’s quota', async () => {
    const w = await seeded();
    const context = await w.service.testContext('orbit-gate', w.clock.now);
    const candidate = context.candidates.find(item => item.model === 'glm-5.3-flash')!;
    // A cap that covers the first request's estimate and not the second's on top.
    const shapes = candidate.shapes.map(shape => ({ ...shape, estimateUsd: 0.01 }));
    const built = planProbeRun({ ...context, candidates: [{ ...candidate, shapes }] }, { items: [{ group: 'vip', model: 'glm-5.3-flash' }], maxSpendUsd: 0.5 });
    const changeId = newChangeId();
    await w.service.beginTests({ kind: 'price_test', upstreamId: 'orbit-gate', changeId, built, capUsd: 0.015 });
    const steps = await execute(w, changeId, built.ops);
    expect(steps[2]!.note).toBe('Sent 1 of 4 requests; 1 answered. Stopped: the next request could pass the key’s cap.');
  });
});

describe('the model speed test', () => {
  it('times each listed address to its first byte with one-token streamed requests, through one capped key', async () => {
    const latency: Record<string, number> = { 'api.harbor-relay.example': 420, 'cf.harbor-relay.example': 180, 'hk.harbor-relay.example': 260 };
    const w = await seeded({ firstByteMs: url => latency[new URL(url).hostname] ?? 999 });
    const input = { group: 'default', model: 'claude-sonnet-5-5', maxSpendUsd: 0.5 };
    const plan = await w.service.planTests('harbor-relay', 'speed_test', input, w.clock.now);
    const sends = plan.ops.find(op => op.kind === 'provider.sendTests');
    expect(sends?.kind === 'provider.sendTests' && sends.requests.every(request => request.stream && request.maxTokens === 1)).toBe(true);
    expect(sends?.kind === 'provider.sendTests' && sends.requests.map(request => request.address)).toHaveLength(9);
    const { result, steps } = await test(w, 'speed_test', 'harbor-relay', input);
    expect(steps.map(step => step.state)).toEqual(['done', 'done', 'done', 'done', 'done']);
    const upstream = result as unknown as SpeedTestResult;
    expect(upstream.route).toMatchObject({ mode: 'model', fastest: 'https://cf.harbor-relay.example' });
    expect(Object.fromEntries(upstream.routes.map(route => [new URL(route.url).hostname, route.test?.medianMs]))).toEqual(latency);
    expect(upstream.routes.every(route => route.test?.mode === 'model' && route.test.samples === 3)).toBe(true);
    expect(w.panels.keysOf('harbor-relay')[0]!.deleted).toBe(true);
    expect(sentTo(w, '/v1/messages').every(request => (request.body as { stream: boolean; max_tokens: number }).stream && (request.body as { max_tokens: number }).max_tokens === 1)).toBe(true);
  });

  it('an address that answers with an HTTP error is skipped, and the other addresses are still timed (review)', async () => {
    const latency: Record<string, number> = { 'api.harbor-relay.example': 420, 'cf.harbor-relay.example': 180, 'hk.harbor-relay.example': 260 };
    const w = await seeded({ firstByteMs: url => latency[new URL(url).hostname] ?? 999 });
    const input = { group: 'default', model: 'claude-sonnet-5-5', maxSpendUsd: 0.5 };
    const plan = await w.service.planTests('harbor-relay', 'speed_test', input, w.clock.now);
    const first = plan.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : [])[0]!.address!;
    // The first address's CDN answers 502 with a web page: that is the address's problem, not the model's.
    const gateway = (wire: PanelWire): PanelWire => ({ ...wire, withKey: async request => new URL(request.url).origin === new URL(first).origin
      ? { status: 502, headers: { 'content-type': 'text/html' }, body: '<html>502 Bad Gateway</html>' } : wire.withKey(request) });
    const { result, steps } = await test(w, 'speed_test', 'harbor-relay', input, { wire: gateway });
    expect(steps[2]!.note).toBe('Sent 7 of 9 requests; 6 answered.');
    const routes = (result as unknown as SpeedTestResult).routes;
    const host = (url: string) => new URL(url).hostname;
    expect(routes.find(route => host(route.url) === host(first))?.test).toMatchObject({ ok: 0, status: 'down' });
    const others = routes.filter(route => host(route.url) !== host(first));
    expect(others).toHaveLength(2);
    expect(others.every(route => route.test?.ok === 3 && route.test.medianMs === latency[host(route.url)])).toBe(true);
    expect((await w.service.store.getProvider('harbor-relay'))!.notServed ?? []).toEqual([]);
  });
});

describe('the model speed test in demo mode', () => {
  it('times the sample addresses as their profiles say, without waiting for real', async () => {
    const transport = new FixtureTransport(() => 0);
    const service = new UpstreamService(new MemoryUpstreamStore(), transport, new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
    await service.seed(START);
    const w = { clock: { now: Date.now() }, service, keys: createKeyBox({ mode: 'demo' }), handlers: service.providerHandlers(), panels: undefined as unknown as FakePanels };
    const started = performance.now();
    const { result } = await test(w, 'speed_test', 'harbor-relay', { group: 'default', model: 'claude-sonnet-5-5', maxSpendUsd: 0.5 });
    expect(performance.now() - started).toBeLessThan(2_000);
    const upstream = result as unknown as SpeedTestResult;
    expect(upstream.route).toMatchObject({ mode: 'model', fastest: 'https://cf.harbor-relay.example' });
    expect(upstream.routes.every(route => (route.test?.medianMs ?? 0) > 400)).toBe(true);
  });
});

describe('what a test shows on a marketplace, and which rows count as tests', () => {
  it('says the price is that one seller channel’s, not the provider’s', () => {
    const run = { upstreamName: 'a6api', marketplace: true, items: [{ group: 'default', model: 'claude-sonnet-5-5' }], rows: [{ group: 'default', model: 'claude-sonnet-5-5', marketplace: { multiplier: 1.3 } }] } as unknown as TestRun;
    expect(marketplaceNotes(run)).toEqual(['a6api is a marketplace: claude-sonnet-5-5 in default was served by one seller’s channel (×1.3). Other channels can charge differently, so this is that channel’s price, not the provider’s.']);
    expect(marketplaceNotes({ ...run, marketplace: false, rows: [] } as TestRun)).toEqual([]);
  });

  it('counts only what the panel shows: the rows when every request has one, else the key’s counter, else not known yet (never the cap)', () => {
    type Sent = { billed: 'yes' | 'no' | 'maybe'; status: number | null; rowId?: string; reached?: boolean };
    const key = (sent: Sent[], counterRaw: number | null, rows: Array<{ id: string; raw: number }> = []): TestKey => ({
      position: 0, group: 'g', name: 'kr-pt-abcde12345-1', keyId: '1', quotaUsd: 0.4, firstEstimateUsd: 0, plannedUsd: 0.02, counterRaw, rows,
      sent: sent.map(item => ({ reached: true, ...item, ok: item.billed === 'yes', group: 'g', model: 'm', address: null, at: 0, requestId: null, inputTokens: null, outputTokens: null, estimateUsd: 0.01, firstByteMs: null })),
    });
    const run = (...keys: TestKey[]) => ({ usdPerRaw: 0.5, keys: new Map(keys.map((item, index) => [index, item])) });
    const spent = (...keys: TestKey[]) => { const { keys: _keys, ...rest } = measuredSpend(run(...keys)); return rest; };
    // Every request has its row: the rows, whatever the counter says.
    expect(spent(key([{ billed: 'yes', status: 200, rowId: 'r1' }], 0.9, [{ id: 'r1', raw: 0.1 }]))).toEqual({ state: 'known', usd: 0.05, raw: 0.1, from: ['logs'] });
    // A row missing: the key's own counter.
    expect(spent(key([{ billed: 'yes', status: 200 }], 0.06))).toEqual({ state: 'known', usd: 0.03, raw: 0.06, from: ['counter'] });
    // No reply, and the counter shows nothing beyond the rows: a counter lags as the rows do, so not known yet (never $0 as final, never the $0.40 cap).
    expect(spent(key([{ billed: 'maybe', status: null }], 0))).toEqual({ state: 'pending', usd: 0, raw: 0, from: [] });
    // Answered, its row late and the counter not moved yet: not known yet either.
    expect(spent(key([{ billed: 'yes', status: 200 }], 0))).toEqual({ state: 'pending', usd: 0, raw: 0, from: [] });
    // A counter that says more than the rows, with one request waiting for its row, counts as it is (a soft cap passed).
    expect(spent(key([{ billed: 'maybe', status: null }], 0.9))).toEqual({ state: 'known', usd: 0.45, raw: 0.9, from: ['counter'] });
    // Two requests waiting: the counter may show only one of them, so it is what is known so far.
    expect(spent(key([{ billed: 'yes', status: 200 }, { billed: 'maybe', status: null }], 0.06))).toEqual({ state: 'pending', usd: 0.03, raw: 0.06, from: ['counter'] });
    // No reply, no row and no counter: not known yet, with nothing booked for it.
    const pending = measuredSpend(run(key([{ billed: 'maybe', status: null }], null)));
    expect(pending).toMatchObject({ state: 'pending', usd: 0, raw: 0, from: [] });
    expect(pending.keys[0]).toMatchObject({ state: 'pending', billable: 1, noReply: true, capUsd: 0.4 });
    // What is known still counts next to what is not: one key settled by its rows, one not known.
    const two = measuredSpend(run(key([{ billed: 'yes', status: 200, rowId: 'r1' }], null, [{ id: 'r1', raw: 0.2 }]), { ...key([{ billed: 'maybe', status: null }], null), position: 5, name: 'kr-pt-abcde12345-2', keyId: '2' }));
    expect(two).toMatchObject({ state: 'pending', usd: 0.1, raw: 0.2, from: ['logs'] });
    // Refused by the panel, or never sent: not charged.
    expect(spent(key([{ billed: 'no', status: 404 }, { billed: 'no', status: null, reached: false }], null))).toEqual({ state: 'known', usd: 0, raw: 0, from: [] });
    expect(new TestRuns().get('x')).toBeUndefined();
  });

  it('reads a streamed reply to its end: its tokens, whether it finished, and an error event', () => {
    const anthropic = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1200,"output_tokens":1}}}\n\n'
      + 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n'
      + 'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":60}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
    expect(readStream(anthropic)).toEqual({ input: 1200, output: 60, complete: true, error: null, events: 4 });
    const chat = 'data: {"choices":[{"delta":{"content":"ok"}}]}\r\n\r\ndata: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":600}}\r\n\r\ndata: [DONE]\r\n\r\n';
    expect(readStream(chat)).toEqual({ input: 80, output: 600, complete: true, error: null, events: 3 });
    const responses = 'event: response.created\ndata: {"type":"response.created","response":{}}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":20,"output_tokens":1}}}\n\n';
    expect(readStream(responses)).toMatchObject({ input: 20, output: 1, complete: true });
    // Cut off before its end, or ended by an error event: not finished.
    expect(readStream(anthropic.split('event: message_delta')[0]!)).toMatchObject({ input: 1200, output: 1, complete: false });
    expect(readStream('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n')).toMatchObject({ complete: false, error: 'Overloaded' });
    expect(readStream('<html>busy</html>')).toMatchObject({ complete: false, events: 0 });
    // A relay that leaves out the closing event, after the reply said it stopped: finished (review).
    expect(readStream(anthropic.split('event: message_stop')[0]!.replace('"usage":{"output_tokens":60}', '"delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":60}'))).toMatchObject({ output: 60, complete: true });
    expect(readStream(chat.split('data: [DONE]')[0]!)).toMatchObject({ output: 600, complete: true });
    expect(readStream('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"length"}]}\n\n')).toMatchObject({ complete: true });
    // Neither a stop reason nor the closing usage chunk, or an error event: not finished.
    expect(readStream('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}],"usage":null}\n\n')).toMatchObject({ complete: false });
    expect(readStream(`${anthropic.split('event: message_stop')[0]!.replace('"usage":{"output_tokens":60}', '"delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":60}')}event: error\ndata: {"type":"error","error":{"message":"Overloaded"}}\n\n`)).toMatchObject({ complete: false, error: 'Overloaded' });
  });

  it('makes no new key once the run’s first request is 75 s old (review)', () => {
    const runs = new TestRuns();
    const built = { kind: 'price_test', request: {}, plan: { items: [] }, ops: [] } as unknown as Parameters<TestRuns['begin']>[0]['built'];
    const run = runs.begin({ changeId: 'c', kind: 'price_test', upstreamId: 'p', upstreamName: 'P', platform: 'sub2api', capUsd: 0.5, usdPerRaw: 1, marketplace: false, groups: [], accountGroup: null, built });
    expect(runs.timeUp('c', START)).toBeNull();
    run.firstSentAt = START;
    expect(runs.timeUp('c', START + 74_999)).toBeNull();
    expect(runs.timeUp('c', START + 75_000)).toBe('75 s passed since the first test request, so the rest was not sent. Run the test again for it.');
    expect(runs.timeUp('other', START + 75_000)).toBeNull();
  });

  it('a sync keeps a test key’s rows as test rows, never as usage (so they are never offered as an account’s key)', async () => {
    const store = new MemoryUpstreamStore();
    const row = (id: string, name: string): UsageLog => ({ id, upstreamId: 'p', at: '2026-12-01T00:00:00.000Z', group: 'g', model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0.01, key: { name } });
    const { usage, tests } = await splitTestRows({ store }, 'p', [row('p:1', 'kr-pool-1'), row('p:2', 'kr-pt-abcde12345-1'), row('p:3', 'kr-pt-x-1')]);
    expect(usage.map(log => log.id)).toEqual(['p:1', 'p:3']);
    expect(tests).toEqual([{ ...row('p:2', 'kr-pt-abcde12345-1'), test: true }]);
  });
});

describe('a provider price change resets “confirmed” (asked for on 5 Dec 2026)', () => {
  const HOUR = 3_600_000, DAY = 86_400_000;
  const haikuOf = async (w: World) => (await w.service.detail('harbor-relay')).prices.find(price => price.group === 'default' && price.model === 'claude-haiku-5')!;
  const spotCheck = async (w: World) => (await w.service.probePlan('harbor-relay')).candidates.some(item => item.group === 'default' && item.model === 'claude-haiku-5' && item.reason === 'spot_check');
  /** Harbor Relay's sample panel, as a Sub2API one. */
  const harbor = (w: World) => {
    const kind = w.service.demo!.kindFor('harbor-relay', 'sub2api');
    if (kind.platform !== 'sub2api') throw new Error('Harbor Relay is a Sub2API sample panel');
    return kind;
  };
  /** A sync of the sample panels at `now`, as the provider's Sync button runs it. */
  const syncAt = (w: World, now: number) => runSync(w.service, new FixtureTransport(() => 0, w.service.demo!), 'harbor-relay', now);
  /** A price test of claude-haiku-5 in the default group: one request, and it is confirmed by it. */
  async function confirmed(w: World) {
    expect(await haikuOf(w)).toMatchObject({ source: 'pricing_api', listedOnly: true });
    expect(await spotCheck(w)).toBe(true);
    await test(w, 'price_test', 'harbor-relay', { items: [{ group: 'default', model: 'claude-haiku-5' }], maxSpendUsd: 0.5 });
    const price = await haikuOf(w);
    expect(price).toMatchObject({ logCheck: { samples: 1, diffPct: 0, tests: 1 } });
    expect(price.listedOnly).toBeUndefined();
    expect(await spotCheck(w)).toBe(false);
  }

  it('the model’s listed price changes after a test confirmed it: listed only again, costed at the new list, and offered for a test again', async () => {
    const w = await seeded();
    await confirmed(w);
    // The provider raises claude-haiku-5 in its default group by 25%. Nothing is requested before the next sync.
    const kind = harbor(w);
    w.service.demo!.register('harbor-relay', { ...kind, fixture: { ...kind.fixture, plaza: kind.fixture.plaza!.map(entry => entry.groupId !== 1 ? entry : {
      ...entry, models: entry.models.map(model => model.name === 'claude-haiku-5' ? { ...model, base: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } } : model),
    }) } });
    w.clock.now += HOUR;
    const syncedAt = w.clock.now;
    await syncAt(w, syncedAt);
    const detail = await w.service.detail('harbor-relay');
    const price = detail.prices.find(item => item.group === 'default' && item.model === 'claude-haiku-5')!;
    // The test paid the old list: it neither confirms the new one nor makes it "Charged −20% vs list".
    expect(price).toMatchObject({ listed: { input: 1, output: 5 }, listedOnly: true, listedChangedAt: new Date(syncedAt).toISOString() });
    expect(price.logCheck).toBeUndefined();
    expect(price.charged).toBeUndefined();
    expect(price.real!.input).toBeCloseTo(1 * detail.upstream.usdPerRawUnit, 5);
    // Only that model changed: claude-sonnet-5-5 beside it keeps its own state.
    expect(detail.prices.find(item => item.group === 'default' && item.model === 'claude-sonnet-5-5')!.listedChangedAt).toBeUndefined();
    // The test's request is still in the provider's logs and its price changes.
    expect((await w.service.store.readLogs('harbor-relay', 'test')).length).toBe(1);
    expect((await w.service.changes('harbor-relay')).some(change => change.group === 'default' && change.model === 'claude-haiku-5' && change.change.kind === 'price')).toBe(true);
    // It is a test candidate again, and a test at the new price confirms it again.
    expect(await spotCheck(w)).toBe(true);
    await test(w, 'price_test', 'harbor-relay', { items: [{ group: 'default', model: 'claude-haiku-5' }], maxSpendUsd: 0.5 });
    expect(await haikuOf(w)).toMatchObject({ logCheck: { samples: 1, diffPct: 0, tests: 1 }, listedChangedAt: new Date(syncedAt).toISOString() });
  });

  it('the group’s multiplier changes: every model of the group starts again, and requests already charged at the new multiplier still count', async () => {
    const w = await seeded();
    await confirmed(w);
    // An hour from now the provider raises its default group from ×1 to ×1.25; the requests before then were charged ×1.
    // No sync notices it for two days, while requests go on at the new multiplier.
    const kind = harbor(w);
    const changedAt = w.clock.now + HOUR;
    w.service.demo!.register('harbor-relay', {
      ...kind,
      fixture: { ...kind.fixture, groups: kind.fixture.groups.map(group => group.id === 1 ? { ...group, rate: 1.25 } : group) },
      changes: [...kind.changes ?? [], { daysAgo: (kind.origin! - changedAt) / DAY, label: 'default ×1 → ×1.25', revert: fixture => { fixture.groups.find(group => group.id === 1)!.rate = 1; } }],
    });
    w.clock.now = changedAt + 2 * DAY;
    await syncAt(w, w.clock.now);
    const detail = await w.service.detail('harbor-relay');
    const group = detail.prices.filter(item => item.group === 'default' && item.source === 'pricing_api');
    expect(group.map(item => item.model).sort()).toEqual(['claude-haiku-5', 'claude-opus-5-5', 'claude-sonnet-5-5']);
    // No listed price of the group is called wrong by requests charged at the old multiplier.
    for (const item of group) expect(item.charged).toBeUndefined();
    expect(group.find(item => item.model === 'claude-haiku-5')).toMatchObject({ listed: { input: 1, output: 5 }, listedOnly: true, listedChangedAt: new Date(w.clock.now).toISOString() });
    // Haiku's only request, the price test, was made between the sync that last saw ×1 and the one that first saw ×1.25,
    // and charged ×1: inside the gap at the old price, so it is left out (above) rather than counted against the new list.
    const points = (await w.service.store.listSyncPoints('harbor-relay')).sort((left, right) => left.at.localeCompare(right.at));
    const [tested] = await w.service.store.readLogs('harbor-relay', 'test');
    expect(tested!.at >= points.at(-2)!.lastSeenAt && tested!.at < points.at(-1)!.at).toBe(true);
    expect(tested!.at < new Date(changedAt).toISOString()).toBe(true);
    // Requests charged ×1.25 between the two syncs confirm the new list; those charged ×1 are left out.
    const sonnet = group.find(item => item.model === 'claude-sonnet-5-5')!;
    const logs = (await w.service.logs('harbor-relay', { group: 'default', model: 'claude-sonnet-5-5' })).items;
    const sinceChange = logs.filter(log => Date.parse(log.at) >= changedAt);
    expect(logs.length).toBeGreaterThan(sinceChange.length);
    expect(sinceChange.length).toBeGreaterThanOrEqual(3);
    expect(sonnet).toMatchObject({ logCheck: { samples: sinceChange.length, diffPct: 0, newestAt: sinceChange[0]!.at }, listedChangedAt: new Date(w.clock.now).toISOString() });
    expect(sonnet.listedOnly).toBeUndefined();
    expect(sonnet.real!.input).toBeCloseTo(2.5 * detail.upstream.usdPerRawUnit, 5);
    // The test candidate of the group is offered again.
    expect(await spotCheck(w)).toBe(true);
  });
});

describe('a test whose panel billed far more tokens than the request had (a6api, 6 Dec 2026)', () => {
  type Sent = TestKey['sent'][number];
  const sentOne = (rowId: string, sizedInputTokens: number, maxTokens: number, model = 'claude-fable-5', extra: Partial<Sent> = {}): Sent => ({
    group: 'default', model, address: null, at: 0, reached: true, status: 200, ok: true, billed: 'yes', requestId: null,
    inputTokens: null, outputTokens: null, estimateUsd: 0.01, firstByteMs: null, rowId, sizedInputTokens, maxTokens, ...extra,
  });
  /** Paired on its own reported output tokens (match: `rowBy: 'tokens'`), so which row is its own is certain. */
  const byTokens = (outputTokens: number): Partial<Sent> => ({ outputTokens, rowBy: 'tokens' });
  const runOf = (sent: Sent[], rows: UsageLog[], marketplace: boolean) => ({
    marketplace, rows,
    keys: new Map([[0, { position: 0, group: 'default', name: 'kr-pt-abcde12345-1', keyId: '1', quotaUsd: 0.4, firstEstimateUsd: 0, plannedUsd: 0.02, counterRaw: null, rows: [], sent } satisfies TestKey]]),
  });
  const row = (id: string, tokens: { input: number; cacheRead?: number; cacheWrite?: number; output: number }, extra: Partial<UsageLog> = {}): UsageLog => ({
    id, upstreamId: 'a6api', at: '2026-12-06T10:00:00.000Z', group: 'default', model: 'claude-fable-5',
    inputTokens: tokens.input, outputTokens: tokens.output, cacheReadTokens: tokens.cacheRead ?? 0, cacheWriteTokens: tokens.cacheWrite ?? 0, chargedQuotaUsd: 0.1, ...extra,
  });
  const item = { group: 'default', model: 'claude-fable-5' };
  /** The a6api row as its panel writes it: a Claude-format request, so prompt_tokens leaves the cache out. */
  const a6apiRow = (other: Record<string, unknown>, prompt: number, completion: number) => newApiLogs({ success: true, data: { items: [{
    id: 1, created_at: 1_796_000_000, type: 2, model_name: 'claude-fable-5', quota: 50_000, prompt_tokens: prompt, completion_tokens: completion, group: 'default', channel_ratio_usd: 1.1, other: JSON.stringify(other),
  }] } }, 'a6api')[0]!;

  it('names the seller and channel, with the panel’s own numbers, input in all (cache included)', () => {
    // 7,426 plain + 1,716 cache read + 6,902 cache write = 16,044 input tokens, and 6,916 output, for a request of about 1,200 with max_tokens 60.
    const claude = a6apiRow({ claude: true, cache_tokens: 1716, cache_creation_tokens: 6902, billed_channel_id: 7367, marketplace_supplier_id: '2110' }, 7426, 6916);
    expect(claude).toMatchObject({ inputTokens: 7426, cacheReadTokens: 1716, cacheWriteTokens: 6902, channel: { id: '7367' }, marketplace: { supplierId: '2110' } });
    const billed = billedTokens(runOf([sentOne(claude.id, 1200, 60)], [claude], true), item);
    expect(billed).toEqual({
      ...item,
      note: 'Seller 2110 (Channel ID 7367) billed 16,044 input tokens for a request of about 1,200, and 6,916 output tokens where the request allowed 60. It did not stop at the length limit.',
      requests: [{ input: { billed: 16_044, sized: 1200 }, output: { billed: 6916, maxTokens: 60 }, seller: '2110', channel: 'Channel ID 7367' }],
    });
    // The same request in the OpenAI format, whose prompt_tokens counts the cache in: the same total.
    const openai = a6apiRow({ cache_tokens: 1716, cache_creation_tokens: 6902, billed_channel_id: 7367, marketplace_supplier_id: '2110' }, 16_044, 6916);
    expect(openai.inputTokens).toBe(7426);
    expect(billedTokens(runOf([sentOne(openai.id, 1200, 60)], [openai], true), item)?.note).toBe(billed!.note);
    // claude-fable-5-1 (seller 995): 4,231 input tokens in all, 1,408 of them cache read, and its 60 output tokens as allowed.
    const other = row('a6api:2', { input: 2823, cacheRead: 1408, output: 60 }, { model: 'claude-fable-5-1', channel: { name: 'Channel ID 4665' }, marketplace: { multiplier: 1.2, supplierId: '995' } });
    expect(billedTokens(runOf([sentOne('a6api:2', 1200, 60, 'claude-fable-5-1')], [other], true), { group: 'default', model: 'claude-fable-5-1' })?.note)
      .toBe('Seller 995 (Channel ID 4665) billed 4,231 input tokens for a request of about 1,200.');
  });

  it('says “the panel” on a panel that is not a marketplace, and one line for a model’s two requests', () => {
    const rows = [row('p:1', { input: 5200, output: 60 }), row('p:2', { input: 3100, output: 600 })];
    const sent = () => [sentOne('p:1', 1200, 60, undefined, byTokens(60)), sentOne('p:2', 80, 600, undefined, byTokens(600))];
    expect(billedTokens(runOf(sent(), rows, false), item)?.note)
      .toBe('The panel billed 5,200 input tokens for a request of about 1,200 and 3,100 input tokens for a request of about 80.');
    // Only the request that went over.
    expect(billedTokens(runOf(sent(), [rows[0]!, row('p:2', { input: 85, output: 600 })], false), item)?.requests).toEqual([{ input: { billed: 5200, sized: 1200 } }]);
  });

  it('holds a row to the largest of its model’s requests when which request it belongs to is a guess', () => {
    // An honest panel whose replies gave no usage: rows come newest first, so the 1,200 / 60 request was paired with the 80 / 600 row and the other way round.
    const swapped = [row('p:1', { input: 82, output: 600 }), row('p:2', { input: 1204, output: 60 })];
    const guessed = [sentOne('p:1', 1200, 60, undefined, { rowBy: 'guess' }), sentOne('p:2', 80, 600, undefined, { rowBy: 'guess' })];
    expect(billedTokens(runOf(guessed, swapped, false), item)).toBeUndefined();
    // Paired on output tokens that another request could share (one reply gave none): still a guess.
    expect(billedTokens(runOf([sentOne('p:1', 1200, 60, undefined, byTokens(600)), sentOne('p:2', 80, 600, undefined, { rowBy: 'guess' })], swapped, false), item)).toBeUndefined();
    // A row past what any of them had is still said, against the largest, whichever request it was.
    const padded = billedTokens(runOf(guessed, [row('p:1', { input: 9000, output: 600 }), row('p:2', { input: 1204, output: 2000 })], false), item);
    expect(padded?.note).toBe('The panel billed 9,000 input tokens where no request had more than about 1,200, and 2,000 output tokens where no request allowed more than 600. It did not stop at the length limit.');
    expect(padded?.requests).toEqual([{ input: { billed: 9000, sized: 1200 }, largest: true }, { output: { billed: 2000, maxTokens: 600 }, largest: true }]);
    // Requests built alike (a speed test's): any pairing compares the same sizes, so it is said per request.
    expect(billedTokens(runOf([sentOne('p:1', 20, 1, undefined, { rowBy: 'guess' }), sentOne('p:2', 20, 1, undefined, { rowBy: 'guess' })], [row('p:1', { input: 3020, output: 1 }), row('p:2', { input: 20, output: 1 })], false), item)?.note)
      .toBe('The panel billed 3,020 input tokens for a request of about 20.');
  });

  it('does not take a thinking model’s thinking for a reply that ignored its limit', () => {
    // The reply said 900 of its 960 output tokens were thinking: the 60 left are within max_tokens.
    expect(billedTokens(runOf([sentOne('p:1', 1200, 60, undefined, { thinkingTokens: 900 })], [row('p:1', { input: 1210, output: 960 })], false), item)).toBeUndefined();
    // Past the limit even without the thinking: said as usual.
    expect(billedTokens(runOf([sentOne('p:1', 1200, 60, undefined, { thinkingTokens: 100 })], [row('p:1', { input: 1210, output: 960 })], false), item)?.note)
      .toBe('The panel billed 960 output tokens where the request allowed 60. It did not stop at the length limit.');
    // It showed thinking but not how much: the tokens are said, without saying it ignored the limit.
    const unsaid = billedTokens(runOf([sentOne('p:1', 1200, 60, undefined, { thinkingTokens: null })], [row('p:1', { input: 1210, output: 960 })], false), item);
    expect(unsaid?.note).toBe('The panel billed 960 output tokens where the request allowed 60. This model thinks before it answers, and the length limit may not cover its thinking.');
    expect(unsaid?.requests).toEqual([{ output: { billed: 960, maxTokens: 60, thinking: true } }]);
  });

  it('reads thinking from a streamed reply', () => {
    const anthropic = ['event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1200,"output_tokens":1}}}',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":960}}',
      'event: message_stop\ndata: {"type":"message_stop"}'].join('\n\n');
    expect(readStream(anthropic)).toMatchObject({ output: 960, complete: true, thinking: null });
    const chat = ['data: {"choices":[{"delta":{"reasoning_content":"Let me see"}}]}', 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"length"}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":960,"completion_tokens_details":{"reasoning_tokens":900}}}', 'data: [DONE]'].join('\n\n');
    expect(readStream(chat)).toMatchObject({ output: 960, thinking: 900 });
    expect(readStream('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')).not.toHaveProperty('thinking');
  });

  it('flags nothing within what tokenizers differ by, or a token or two past max_tokens', () => {
    // Under twice the size; twice the size but under 1,000 more; 3 output tokens past the limit.
    const rows = [row('p:1', { input: 1500, cacheRead: 800, output: 63 }), row('p:2', { input: 900, output: 1 })];
    expect(billedTokens(runOf([sentOne('p:1', 1200, 60), sentOne('p:2', 20, 1)], rows, false), item)).toBeUndefined();
    // A request with no row, or recorded before its size was kept, says nothing.
    const { sizedInputTokens: _size, maxTokens: _max, ...old } = sentOne('p:3', 1200, 60);
    expect(billedTokens(runOf([{ ...sentOne('p:1', 1200, 60), rowId: undefined }, old], [row('p:3', { input: 50_000, output: 5000 })], false), item)).toBeUndefined();
  });

  it('says when only the output went past max_tokens', () => {
    const billed = billedTokens(runOf([sentOne('p:1', 80, 600)], [row('p:1', { input: 95, output: 2400 })], false), item);
    expect(billed?.note).toBe('The panel billed 2,400 output tokens where the request allowed 600. It did not stop at the length limit.');
    expect(billed?.requests).toEqual([{ output: { billed: 2400, maxTokens: 600 } }]);
  });

  it('a price test’s result and its change-log entry carry the line (a panel that pads every request)', async () => {
    const w = await seeded();
    // A New API panel: a listed price checked with one request of about 1,200 tokens (a spot check).
    const check = (await w.service.testContext('lumen-api', w.clock.now)).candidates.find(item => item.reason === 'spot_check' && item.api)!;
    const item = { group: check.group, model: check.model };
    const pad = (wire: PanelWire): PanelWire => ({ ...wire, request: async (method, path, body, headers) => {
      const reply = await wire.request(method, path, body, headers);
      if (!path.startsWith('/api/log/self')) return reply;
      const data = (reply as { data: { items: Array<Record<string, number>> } }).data;
      return { ...(reply as object), data: { ...data, items: data.items.map(row => ({ ...row, prompt_tokens: row.prompt_tokens! + 20_000 })) } };
    } });
    const { result } = await test(w, 'price_test', 'lumen-api', { items: [item], maxSpendUsd: 0.5 }, { wire: pad });
    const billed = (result as unknown as ProbeResult).items[0]!.billed!;
    expect(billed).toMatchObject(item);
    expect(billed.note).toMatch(/^The panel billed 2\d,\d{3} input tokens for a request of about 1,200\.$/);
    expect(billedNotes(result)).toEqual([{ ...item, note: billed.note }]);
    // Without the padding: nothing to say.
    const plain = await test(await seeded(), 'price_test', 'lumen-api', { items: [item], maxSpendUsd: 0.5 });
    expect((plain.result as unknown as ProbeResult).items[0]!.billed).toBeUndefined();
    expect(billedNotes(plain.result)).toEqual([]);
  });

  it('says nothing on an honest panel whose replies gave no usage (rows paired by guess)', async () => {
    const w = await seeded();
    // One API: four requests of different sizes for one model, and replies with no usage, so each row is paired by model and time only.
    const candidate = (await w.service.testContext('orbit-gate', w.clock.now)).candidates.find(option => option.api && option.shapes.length > 2)!;
    const strip = (wire: PanelWire): PanelWire => ({ ...wire, withKey: async input => {
      const reply = await wire.withKey(input);
      return typeof reply.body === 'string' ? { ...reply, body: reply.body.replace(/"usage":\{[^{}]*(\{[^{}]*\}[^{}]*)*\}/g, '"usage":null') } : reply;
    } });
    const { result } = await test(w, 'price_test', 'orbit-gate', { items: [{ group: candidate.group, model: candidate.model }], maxSpendUsd: 0.5 }, { wire: strip });
    const tested = (result as unknown as ProbeResult).items.find(entry => entry.model === candidate.model)!;
    expect(tested.requests).toBeGreaterThan(2);
    expect(tested.billed).toBeUndefined();
  });

  it('a speed test says so too, sized at its 20-token prompt and max_tokens 1', async () => {
    const w = await seeded();
    const pad = (wire: PanelWire): PanelWire => ({ ...wire, request: async (method, path, body, headers) => {
      const reply = await wire.request(method, path, body, headers);
      if (!path.startsWith('/api/v1/usage?')) return reply;
      // Sub2API's wire hands back the reply's data: { items, … }.
      const data = reply as { items: Array<Record<string, number>> };
      return { ...data, items: data.items.map(item => ({ ...item, cache_creation_tokens: 3000, output_tokens: 40 })) };
    } });
    const { result } = await test(w, 'speed_test', 'harbor-relay', { group: 'default', model: 'claude-sonnet-5-5', maxSpendUsd: 0.5 }, { wire: pad });
    const billed = (result as unknown as SpeedTestResult).billed!;
    expect(billed).toMatchObject({ group: 'default', model: 'claude-sonnet-5-5' });
    expect(billed.note).toMatch(/^The panel billed [\d,]+(?: to [\d,]+)? input tokens for 9 requests of about 20, and 40 output tokens where 9 requests allowed 1\. The replies did not stop at the length limit\.$/);
    expect(billedNotes(result)).toEqual([{ group: 'default', model: 'claude-sonnet-5-5', note: billed.note }]);
  });
});
