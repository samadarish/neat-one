import { describe, expect, it } from 'vitest';
import {
  CACHE_PROMPT_TOKENS, DEFAULT_QUICK_TEST_REQUESTS, DEFAULT_SPEND_LIMITS, MAX_PARALLEL_TEST_REQUESTS, MAX_REQUESTS_PER_MODEL, PARALLEL_TEST_REQUESTS, PROBE_RUN_LIMITS, modelTestApplyInputSchema, probePlanInputSchema, settingsInputSchema, type ChangeStep, type ModelTestResult, routeTestInputSchema, spendLimitsOf, testFormatInputSchema, type GroupModelPrice, type ProbePlanInput, type ProbeResult, type SpeedTestPlanInput, type UsageLog,
} from '@kineticrouter/portal-contract/upstreams';
import { newApiLogs, sub2apiUsage } from '@kineticrouter/upstream-client';
import type { Sub2ApiFixture } from '../apps/bff/src/upstreams/fixtures/builders';
import { FakePanels } from '../apps/bff/src/upstreams/fixtures/fake-panels';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import {
  AllowList, isRef, newChangeId, type HandlerRegistry, type KeyBox, type Op, type OpHandler, type OpOutcome, type PanelWire, type RunContext, type StepRecord,
} from '../apps/bff/src/upstreams/ops';
import {
  billedTokens, cacheTokensOf, hasFirstToken, marketplaceNotes, maxMsFor, measuredSpend, modelTestOf, planModelTest, planProbeRun, QUICK_MAX_TOKENS, QUICK_OUTPUT_TOKENS, readStream, showsParts, testBody, testWindowOf, TestRuns, tooManyAtOnce,
  type ModelTestRunInput, type SentTest, type TestCandidate, type TestKey, type TestRun, type TestRunContext,
} from '../apps/bff/src/upstreams/probe-live';
import { isNotServedReply } from '../apps/bff/src/upstreams/not-served';
import { createKeyBox } from '../apps/bff/src/upstreams/secrets';
import { TEST_SHAPES, UpstreamService, autoTestRequests, balanceNote, logsShowFactors, notSentText, stopReasonOf, type SpeedTestResult } from '../apps/bff/src/upstreams/service';
import { apiOfEndpoint, formatHintsOf, looksLikeMediaModel, testApiOf, testFactsOf } from '../apps/bff/src/upstreams/test-api';
import { billedNotes, createChangeService, type ChangeScope } from '../apps/bff/src/upstreams/changes';
import { createExecutor, type RunWires } from '../apps/bff/src/upstreams/executor';
import { DAILY_FIND_ADMIN, dailyFindScope, findModelsDaily } from '../apps/bff/src/upstreams/daily-find';
import { UpstreamsError } from '../apps/bff/src/upstreams/errors';
import { FIND_MODELS_EVERY_MS, SYNC_EVERY_MS, TEST_ROWS_FIRST_LOOK_MS, TEST_ROWS_LOOKS, TEST_ROWS_LOOKS_EVERY_MS, jitter, nextSyncDue, nextTestRowsLook } from '../apps/bff/src/upstreams/schedule';
import type { OwnService } from '../apps/bff/src/upstreams/own';
import { MemoryUpstreamStore, type TestFormatChoice } from '../apps/bff/src/upstreams/store';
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

/**
 * A panel's pauses on a clock: requests in flight together pause together,
 * as they would on a real one (13 Dec 2026: test requests go side by side).
 * Every pause asked for before the next turn of the event loop starts from
 * the time it was asked; they end in order of when they are due.
 */
function pausesOn(clock: { now: number }): (ms: number) => Promise<void> {
  const due: Array<{ at: number; order: number; go(): void }> = [];
  let order = 0, queued = false;
  const next = () => {
    queued = false;
    due.sort((left, right) => left.at - right.at || left.order - right.order);
    const first = due.shift();
    if (!first) return;
    clock.now = Math.max(clock.now, first.at);
    first.go();
    if (due.length) { queued = true; setImmediate(next); }
  };
  return ms => new Promise<void>(go => {
    due.push({ at: clock.now + ms, order: order++, go });
    if (!queued) { queued = true; setImmediate(next); }
  });
}

async function seeded(options: { firstByteMs?: (url: string) => number; tokensPerSec?: number; background?: boolean } = {}) {
  const clock = { now: START };
  const transport = new FixtureTransport(() => 0);
  const panels = new FakePanels({ demo: transport.panels, now: () => clock.now, wait: pausesOn(clock), ...(options.firstByteMs ? { firstByteMs: options.firstByteMs } : {}), ...(options.tokensPerSec ? { tokensPerSec: options.tokensPerSec } : {}) });
  const service = new UpstreamService(new MemoryUpstreamStore(), transport, new FixtureIconFetcher(() => 0), new FixtureRouteProber(0), { panels, now: () => clock.now, ...(options.background ? { background: true } : {}) });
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
  /** Steps marked `together` still running: the run goes on past them, and waits for them before an `always` step and at its end (executor.ts). */
  const running: Array<Promise<void>> = [];
  const settle = async () => { while (running.length) await Promise.all(running.splice(0)); };
  for (const [position, op] of ops.entries()) {
    if (op.always) await settle();
    const at = new Date(w.clock.now).toISOString();
    if (stopped && !op.always) { steps.push({ position, op, state: 'planned', updatedAt: at }); continue; }
    const step = runStep(position, op, at);
    if (op.together) running.push(step); else await step;
  }
  await settle();
  return steps.sort((left, right) => left.position - right.position);

  async function runStep(position: number, op: Op, at: string): Promise<void> {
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
}

/** A test run as changes.ts runs it: plan, reserve the cap, begin, send, finish, settle. */
async function test(w: World, kind: 'price_test' | 'speed_test', upstreamId: string, input: ProbePlanInput | SpeedTestPlanInput | ModelTestRunInput, options: RunOptions = {}) {
  const hooks = w.service.testHooks();
  const built = hooks.plan(kind, await hooks.context(upstreamId, w.clock.now), input);
  expect(built.plan.blocked).toBeNull();
  const changeId = newChangeId();
  const limits = spendLimitsOf(await w.service.store.readSettings());
  const first = built.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : [])[0];
  const at = new Date(w.clock.now).toISOString();
  const reservation = await w.service.store.reserveSpend({ changeId, upstreamId, day: at.slice(0, 10), wantUsd: Math.min(input.maxSpendUsd, limits.perTestUsd), minUsd: first?.estimateUsd ?? 0.001, perProviderDayUsd: limits.perProviderDayUsd, globalDayUsd: limits.globalDayUsd, at });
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

  it('offers every model: each missing price, one listed price per group to check, and every other one to test again (9 Dec 2026)', async () => {
    const { service } = await seeded();
    const orbit = await service.probePlan('orbit-gate');
    const missing = orbit.candidates.filter(item => item.reason === 'missing');
    expect(missing.map(item => item.model).sort()).toEqual(['glm-5.3-flash', 'minimax-m3']);
    expect(missing.every(item => item.requests === 4)).toBe(true);
    const lumen = await service.probePlan('lumen-api');
    expect(lumen.candidates.filter(item => item.reason === 'spot_check').map(item => item.group).sort()).toEqual(['default', 'svip', 'vip']);
    // Every price of every group is offered once; the ones known already take one request each.
    for (const id of ['orbit-gate', 'lumen-api', 'harbor-relay']) {
      const { prices } = await service.detail(id);
      const { candidates } = await service.probePlan(id);
      expect(candidates.map(item => `${item.group}/${item.model}`).sort()).toEqual(prices.map(price => `${price.group}/${price.model}`).sort());
      expect(candidates.filter(item => item.reason === 'known').every(item => item.requests === 1)).toBe(true);
    }
    expect(lumen.candidates.some(item => item.reason === 'known')).toBe(true);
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

  it('a run covers at most PROBE_RUN_LIMITS (6 provider groups, 160 requests since 13 Dec 2026) and its cap; the rest wait for another run', () => {
    const candidate = (group: string, model: string): TestCandidate => ({ group, model, reason: 'missing', requests: 2, estimateUsd: 0.002, api: 'chat_completions', shapes: [{ inputTokens: 100, outputTokens: 6, estimateUsd: 0.001 }, { inputTokens: 50, outputTokens: 6, estimateUsd: 0.001 }] });
    const context = (candidates: TestCandidate[]): TestRunContext => ({
      upstream: { id: 'p', name: 'P', platform: 'newapi', apiAddresses: ['https://p.example'], marketplace: false }, candidates, models: [],
      budget: { providerLeftUsd: 2, globalLeftUsd: 10, limits: DEFAULT_SPEND_LIMITS }, now: START,
    });
    expect(PROBE_RUN_LIMITS).toEqual({ groups: 6, requests: 160, seconds: 150 });
    const groups = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(group => candidate(group, 'm'));
    const byGroup = planProbeRun(context(groups), { items: groups.map(({ group, model }) => ({ group, model })), maxSpendUsd: 0.5 });
    expect(byGroup.plan.items.map(item => item.group)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(byGroup.plan.later.map(item => item.group)).toEqual(['g', 'h']);
    expect(byGroup.plan.warnings).toContain('Testing the first 6 of 8; run again for the rest.');
    expect(byGroup.ops.filter(op => op.kind === 'provider.createKey')).toHaveLength(6);
    const many = Array.from({ length: 100 }, (_, index) => candidate('a', `m${index}`));
    const byRequests = planProbeRun(context(many), { items: many.map(({ group, model }) => ({ group, model })), maxSpendUsd: 0.5 });
    expect(byRequests.plan.items).toHaveLength(80);
    expect(byRequests.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : [])).toHaveLength(160);
    // Sent PARALLEL_TEST_REQUESTS at a time, 160 requests of about 2 s take well under a minute, not five.
    expect(byRequests.plan.atOnce).toBe(PARALLEL_TEST_REQUESTS);
    expect(byRequests.plan.aboutSeconds).toBeLessThan(60);
    // Within the cap: $0.01 affords 5 models of about $0.002; the rest wait for the next run, which gets what is left of the limit.
    const cheap = planProbeRun(context(many), { items: many.map(({ group, model }) => ({ group, model })), maxSpendUsd: 0.01 });
    expect(cheap.plan.items).toHaveLength(5);
    expect(cheap.plan.later).toHaveLength(95);
    expect(cheap.plan.estimateUsd).toBeLessThanOrEqual(0.01);
    // One model always goes in an empty run, even above the cap (its requests stop at the key's cap).
    expect(planProbeRun(context(many), { items: [{ group: 'a', model: 'm0' }], maxSpendUsd: 0.001 }).plan.items).toHaveLength(1);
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
    // No longer a missing price or a check: offered only to test again.
    expect((await w.service.probePlan('harbor-relay')).candidates.filter(item => item.group === 'default' && item.model === 'claude-haiku-5').map(item => item.reason)).toEqual(['known']);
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
    // Each reply takes 50 s. The first goes alone; at 50 s the six that are ready start together (the first model's other five, the second model's first); the rest would start after 75 s.
    const slow = (wire: PanelWire): PanelWire => ({ ...wire, withKey: async input => { const reply = await wire.withKey(input); w.clock.now += 50_000; return reply; } });
    const items = [{ group: 'vip', model: 'glm-5.3-flash' }, { group: 'vip', model: 'minimax-m3' }];
    const { steps } = await test(w, 'price_test', 'orbit-gate', { items, maxSpendUsd: 0.5, requestsPerModel: 6 }, { wire: slow });
    expect(PARALLEL_TEST_REQUESTS).toBeGreaterThanOrEqual(6);
    expect(steps[2]!.note).toBe('Sent 7 of 12 requests; 7 answered. Stopped: 75 s passed since the first request.');
    expect(sentTo(w, '/v1/chat/completions')).toHaveLength(7);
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
    // One request with no reply stops nothing (13 Dec 2026): only its model's other requests would be skipped.
    expect(steps[2]!.note).toBe('Sent 1 of 1 request; 0 answered.');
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

  it('shows a running test’s steps as they go, and how many requests its sending step has started (the dialog’s progress bar)', async () => {
    // Each keyed request first looks at the change as the dialog would (by its click token), then goes on.
    const seen: Array<{ states: Array<string | undefined>; progress: ChangeStep['progress'] }> = [];
    let look: (() => Promise<void>) | undefined;
    const { w, changes, scope } = await trialWorld({
      writeAllow: [],
      wire: wire => ({ upstreamId: wire.upstreamId, platform: wire.platform, request: (...args) => wire.request(...args), withKey: async input => { await look?.(); return wire.withKey(input); } }),
    });
    const input = { items: [{ group: 'vip', model: 'minimax-m3' }], maxSpendUsd: 0.5, requestsPerModel: 3 };
    const plan = await changes.testPlan(scope, 'price_test', 'orbit-gate', input);
    look = async () => {
      const [view] = await changes.log({ client: 'probe-click-progress-01', adminId: '1' });
      const sending = view?.steps.find(step => step.state === 'sent');
      seen.push({ states: view?.steps.map(step => step.state) ?? [], progress: sending?.progress });
    };
    await changes.test(scope, 'price_test', 'orbit-gate', { ...input, planHash: plan.hash!, clientToken: 'probe-click-progress-01' });
    const sends = seen.filter(item => item.progress);
    // The first goes alone, then the other two together.
    expect(sends.map(item => item.progress)).toEqual([{ sent: 1, total: 3 }, { sent: 3, total: 3 }, { sent: 3, total: 3 }]);
    // The key was made and checked before the requests; the log read and the delete come after.
    expect(sends[0]!.states.slice(0, 3)).toEqual(['done', 'done', 'sent']);
    expect(sends[0]!.states.slice(3).every(state => state === 'planned')).toBe(true);
    // Finished: no live figure is kept.
    const [after] = await changes.log({ client: 'probe-click-progress-01', adminId: '1' });
    expect(after!.steps.every(step => step.progress === undefined)).toBe(true);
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

describe('which API a Sub2API test request uses: the provider group’s own type (9 Dec 2026)', () => {
  const TYPESAFE = 'TypeSafe / Jev groups answer only their own format, so they can’t be tested this way.';
  const CLAUDE_CODE = 'This group takes only Claude Code, so a test request would be refused, or charged in another group at its price.';
  const UNKNOWN = 'The panel hasn’t said what type this group is, so only Claude and OpenAI models are tested in it. A sync reads the type when the panel gives it.';
  // The service asks for a format where nothing picks one (TestFormat, 10 Dec 2026).
  const UNKNOWN_ASK = 'The panel hasn’t said what type this group is (a sync reads it when the panel gives it). Choose its format in Test prices to test it.';
  const QWEN_ASK = 'The panel says this group’s type is “qwen”, which the dashboard doesn’t know. Choose its format in Test prices to test it.';

  /** Harbor Relay as a newer Sub2API panel lists it (like apikl): a group of each kind, read by a sync. */
  async function typed(options: { firstByteMs?: (url: string) => number } = {}) {
    const w = await seeded(options);
    const kind = w.service.demo!.kindFor('harbor-relay', 'sub2api');
    if (kind.platform !== 'sub2api') throw new Error('Harbor Relay is a Sub2API sample panel');
    const groups: Sub2ApiFixture['groups'] = [
      { id: 11, name: 'Grok-Heavy', description: 'Grok models in an OpenAI group.', platform: 'openai', rate: 1 },
      { id: 12, name: 'Gemini【官方直连】', description: 'Gemini.', platform: 'gemini', rate: 0.8 },
      { id: 13, name: 'Gemini【反重力】', description: 'Antigravity.', platform: 'antigravity', rate: 0.5 },
      { id: 14, name: 'Deepseek【优质】', description: 'DeepSeek.', platform: 'deepseek', rate: 1 },
      { id: 15, name: 'jev', description: 'TypeSafe.', platform: 'typesafe', rate: 1 },
      { id: 16, name: 'claude-code', description: 'Claude Code only.', platform: 'anthropic', rate: 0.5, claudeCodeOnly: true },
      { id: 17, name: '视频【多模型】', description: 'Video.', platform: 'grok', rate: 1 },
      { id: 18, name: 'mixed', description: 'A mixed group.', platform: 'composite', rate: 1 },
      { id: 19, name: 'future', description: 'A type this dashboard does not know yet.', platform: 'qwen', rate: 1 },
    ];
    const plaza: NonNullable<Sub2ApiFixture['plaza']> = [
      // claude-haiku-5 has context tiers here, so its price is missing: a model whose name says Claude, in an OpenAI group.
      { groupId: 11, models: [{ name: 'grok-4.5', base: { input: 3, output: 15 } }, { name: 'claude-haiku-5', base: { input: 0.8, output: 4 }, tiered: true }] },
      { groupId: 12, models: [{ name: 'gemini-3.1-pro-high', base: { input: 2, output: 12 } }] },
      { groupId: 13, models: [{ name: 'gemini-3.8-flash', base: { input: 0.5, output: 3 } }] },
      { groupId: 14, models: [{ name: 'deepseek-v4', base: { input: 0.3, output: 1.2 } }] },
      { groupId: 15, models: [{ name: 'systemone-1', base: { input: 1, output: 1 } }] },
      { groupId: 16, models: [{ name: 'claude-sonnet-5-5', base: { input: 3, output: 15 } }] },
      { groupId: 17, models: [{ name: 'grok-imagine-video', base: { input: 1, output: 1 }, billing: 'video' }, { name: 'grok-4.5', base: { input: 3, output: 15 } }] },
      { groupId: 18, models: [{ name: 'kimi-k3', base: { input: 0.6, output: 2.5 }, platform: 'kimi' }, { name: 'mystery-1', base: { input: 1, output: 1 } }, { name: 'raccoon-1', base: { input: 1, output: 1 }, platform: 'raccoon' }] },
      { groupId: 19, models: [{ name: 'qwen-4', base: { input: 0.4, output: 1.6 } }, { name: 'gpt-6-astra', base: { input: 1.25, output: 10 } }] },
    ];
    w.service.demo!.register('harbor-relay', { ...kind, fixture: { ...kind.fixture, groups: [...kind.fixture.groups, ...groups], plaza: [...kind.fixture.plaza ?? [], ...plaza] } });
    await runSync(w.service, new FixtureTransport(() => 0, w.service.demo!), 'harbor-relay', w.clock.now);
    return w;
  }

  /** How each listed model would be tested, as `group / model`: its API, or why not. */
  async function apis(w: World): Promise<Record<string, string>> {
    const context = await w.service.testContext('harbor-relay', w.clock.now);
    return Object.fromEntries(context.models.map(model => [`${model.group} / ${model.model}`, model.api ?? model.why ?? '']));
  }

  it('maps every Sub2API group type; New API and One API stay on chat completions', () => {
    const of = (apiType: string | undefined, model = 'some-model') => testApiOf({ platform: 'sub2api', model, billing: 'token', group: apiType ? { apiType } : {} });
    for (const type of ['anthropic', 'gemini', 'antigravity']) expect(of(type)).toEqual({ api: 'messages' });
    for (const type of ['openai', 'grok', 'kimi', 'zhipu', 'deepseek', 'minimax', 'opencode_go', 'command_code', 'cline', 'ollama_cloud']) expect(of(type)).toEqual({ api: 'chat_completions' });
    // The type decides, whatever the model's name says.
    expect(of('anthropic', 'gpt-6-astra')).toEqual({ api: 'messages' });
    expect(of('openai', 'claude-haiku-5')).toEqual({ api: 'chat_completions' });
    expect(of('typesafe', 'claude-haiku-5')).toEqual({ api: null, why: TYPESAFE });
    // A type this list does not know: the model's name, else the type named.
    expect(of('qwen', 'claude-haiku-5')).toEqual({ api: 'messages' });
    expect(of('qwen', 'qwen-4')).toEqual({ api: null, why: 'The panel says this group’s type is “qwen”, which the dashboard can’t test yet.' });
    expect(of('constructor', 'qwen-4')).toEqual({ api: null, why: 'The panel says this group’s type is “constructor”, which the dashboard can’t test yet.' });
    // No type (an older panel, or a snapshot from before): the model's name, as before.
    expect(of(undefined, 'claude-haiku-5')).toEqual({ api: 'messages' });
    expect(of(undefined, 'gpt-6-astra')).toEqual({ api: 'chat_completions' });
    expect(of(undefined, 'gemini-3.1-pro-high')).toEqual({ api: null, why: UNKNOWN });
    expect(testApiOf({ platform: 'sub2api', model: 'claude-haiku-5', billing: 'token' })).toEqual({ api: 'messages' });
    // A mixed group: the model's own type from the price list.
    const mixed = { apiType: 'composite' };
    expect(testApiOf({ platform: 'sub2api', model: 'kimi-k3', billing: 'token', group: mixed, facts: { apiTypes: ['kimi'] } })).toEqual({ api: 'chat_completions' });
    expect(testApiOf({ platform: 'sub2api', model: 'gemini-3.8-flash', billing: 'token', group: mixed, facts: { apiTypes: ['antigravity'] } })).toEqual({ api: 'messages' });
    expect(testApiOf({ platform: 'sub2api', model: 'mystery-1', billing: 'token', group: mixed }).why).toBe('This is a mixed group, and the panel’s price list doesn’t say which type mystery-1 is, so it can’t be tested yet.');
    expect(testApiOf({ platform: 'sub2api', model: 'mystery-1', billing: 'token', group: mixed, facts: { apiTypes: ['qwen'] } }).why).toBe('The panel says mystery-1 is a “qwen” model, a type the dashboard can’t test yet.');
    // Refused whatever the type: Claude Code only groups, and models billed per image, video or call.
    expect(testApiOf({ platform: 'sub2api', model: 'claude-sonnet-5-5', billing: 'token', group: { apiType: 'anthropic', claudeCodeOnly: true } })).toEqual({ api: null, why: CLAUDE_CODE });
    expect(testApiOf({ platform: 'sub2api', model: 'grok-imagine-video', billing: 'token', group: { apiType: 'grok' }, facts: { billingMode: 'video' } }).why).toBe('The panel bills this model per video, not per token, so it is not tested this way.');
    expect(testApiOf({ platform: 'sub2api', model: 'seedream-5', billing: 'token', group: { apiType: 'openai' }, facts: { billingMode: 'image' } }).why).toBe('The panel bills this model per image, not per token, so it is not tested this way.');
    expect(testApiOf({ platform: 'sub2api', model: 'x', billing: 'per_request', group: { apiType: 'openai' } }).api).toBeNull();
    // Other panels: chat completions, whatever the model; per-call models are refused as before.
    expect(testApiOf({ platform: 'newapi', model: 'gemini-3.1-pro-high', billing: 'token' })).toEqual({ api: 'chat_completions' });
    expect(testApiOf({ platform: 'oneapi', model: 'claude-haiku-5', billing: 'token', group: { apiType: 'anthropic' } })).toEqual({ api: 'chat_completions' });
    expect(testApiOf({ platform: 'newapi', model: 'x', billing: 'per_request' })).toEqual({ api: null, why: 'Per-call models (images and the like) are not tested this way yet.' });
    // A refusal for the wrong format is not "not served there" (that would hide the model for 7 days).
    expect(isNotServedReply(403, 'HTTP 403: This group does not allow /v1/messages dispatch')).toBe(false);
    expect(isNotServedReply(404, 'HTTP 404: TypeSafe models are only available through POST /v1/systemone')).toBe(false);
  });

  it('keeps each group’s type from the sync, and picks each model’s API by it', async () => {
    const w = await typed();
    const groups = (await w.service.detail('harbor-relay')).groups;
    expect(Object.fromEntries(groups.map(group => [group.name, group.apiType]))).toEqual({
      default: 'anthropic', 'claude-pro': 'anthropic', codex: 'openai', 'Grok-Heavy': 'openai', 'Gemini【官方直连】': 'gemini', 'Gemini【反重力】': 'antigravity',
      'Deepseek【优质】': 'deepseek', jev: 'typesafe', 'claude-code': 'anthropic', '视频【多模型】': 'grok', mixed: 'composite', future: 'qwen',
    });
    expect(groups.filter(group => group.claudeCodeOnly).map(group => group.name)).toEqual(['claude-code']);
    expect(await apis(w)).toMatchObject({
      'default / claude-haiku-5': 'messages',
      'codex / gpt-6-astra': 'chat_completions',
      'Grok-Heavy / grok-4.5': 'chat_completions',
      'Grok-Heavy / claude-haiku-5': 'chat_completions',
      'Gemini【官方直连】 / gemini-3.1-pro-high': 'messages',
      'Gemini【反重力】 / gemini-3.8-flash': 'messages',
      'Deepseek【优质】 / deepseek-v4': 'chat_completions',
      'jev / systemone-1': TYPESAFE,
      'claude-code / claude-sonnet-5-5': CLAUDE_CODE,
      '视频【多模型】 / grok-imagine-video': 'The panel bills this model per video, not per token, so it is not tested this way.',
      '视频【多模型】 / grok-4.5': 'chat_completions',
      'mixed / kimi-k3': 'chat_completions',
      'mixed / mystery-1': 'This is a mixed group, and the panel’s price list doesn’t say which type mystery-1 is, so it can’t be tested yet.',
      'future / qwen-4': QWEN_ASK,
      'future / gpt-6-astra': 'chat_completions',
    });
  });

  it('greys out what cannot be tested when Test prices opens, and checks a group with a model it can test', async () => {
    const w = await typed();
    const candidates = (await w.service.probePlan('harbor-relay')).candidates;
    // Missing prices and checks; every other model is offered to test again (`known`), each with the same reason when it cannot be.
    const of = (group: string) => candidates.filter(candidate => candidate.group === group && candidate.reason !== 'known').map(candidate => [candidate.model, candidate.reason, candidate.skip]);
    const again = (group: string) => candidates.filter(candidate => candidate.group === group && candidate.reason === 'known').map(candidate => [candidate.model, candidate.skip]);
    expect(again('future')).toEqual([['qwen-4', QWEN_ASK]]);
    expect(of('jev')).toEqual([['systemone-1', 'spot_check', TYPESAFE]]);
    expect(of('claude-code')).toEqual([['claude-sonnet-5-5', 'spot_check', CLAUDE_CODE]]);
    expect(of('视频【多模型】')).toEqual([['grok-imagine-video', 'missing', 'The panel bills this model per video, not per token, so it is not tested this way.'], ['grok-4.5', 'spot_check', undefined]]);
    // The cheapest model it can test, not the cheapest one.
    expect(of('future')).toEqual([['gpt-6-astra', 'spot_check', undefined]]);
    expect(of('Grok-Heavy')).toEqual([['claude-haiku-5', 'missing', undefined], ['grok-4.5', 'spot_check', undefined]]);
  });

  it('sends a Grok model in an OpenAI group to chat completions and a Gemini group’s model to /v1/messages, and finds every row', async () => {
    const w = await typed();
    const items = [{ group: 'Grok-Heavy', model: 'grok-4.5' }, { group: 'Grok-Heavy', model: 'claude-haiku-5' }, { group: 'Gemini【官方直连】', model: 'gemini-3.1-pro-high' }];
    const { built, result, steps } = await test(w, 'price_test', 'harbor-relay', { items, maxSpendUsd: 0.5 });
    expect(built.plan.steps.map(step => step.call).filter(call => call.startsWith('POST /v1/'))).toEqual(['POST /v1/chat/completions', 'POST /v1/messages']);
    const chat = sentTo(w, '/v1/chat/completions');
    expect(chat.map(request => (request.body as { model: string }).model)).toEqual(['grok-4.5', 'claude-haiku-5', 'claude-haiku-5']);
    expect(chat[0]!.body).toMatchObject({ max_tokens: 60, stream: true, stream_options: { include_usage: true } });
    expect(chat[0]!.headers).not.toHaveProperty('anthropic-version');
    const messages = sentTo(w, '/v1/messages');
    expect(messages.map(request => (request.body as { model: string }).model)).toEqual(['gemini-3.1-pro-high']);
    expect(messages[0]!.headers['anthropic-version']).toBe('2023-06-01');
    expect(messages[0]!.body).toMatchObject({ max_tokens: 60, stream: true });
    // Every request kept its test tag, and every row was found by its request id.
    expect([...chat, ...messages].every(request => /^Test /.test((request.body as { messages: Array<{ content: string }> }).messages[0]!.content))).toBe(true);
    expect(steps.find(step => step.op.kind === 'provider.readTestLogs')!.note).toBe('Read back 4 of 4 log rows.');
    const reply = (result as unknown as ProbeResult).items;
    expect(reply.map(item => [item.group, item.model, item.ok])).toEqual(items.map(item => [item.group, item.model, true]));
    expect(reply.find(item => item.model === 'gemini-3.1-pro-high')).toMatchObject({ message: 'Charged as listed' });
    expect((await w.service.store.readLogs('harbor-relay', 'test')).map(row => `${row.group} / ${row.model}`).sort()).toEqual(['Gemini【官方直连】 / gemini-3.1-pro-high', 'Grok-Heavy / claude-haiku-5', 'Grok-Heavy / claude-haiku-5', 'Grok-Heavy / grok-4.5']);
  });

  it('times a model speed test in a DeepSeek group through chat completions', async () => {
    const latency: Record<string, number> = { 'api.harbor-relay.example': 420, 'cf.harbor-relay.example': 180, 'hk.harbor-relay.example': 260 };
    const w = await typed({ firstByteMs: url => latency[new URL(url).hostname] ?? 999 });
    const { result } = await test(w, 'speed_test', 'harbor-relay', { group: 'Deepseek【优质】', model: 'deepseek-v4', maxSpendUsd: 0.5 });
    expect(sentTo(w, '/v1/messages')).toEqual([]);
    const chat = sentTo(w, '/v1/chat/completions');
    expect(chat).toHaveLength(9);
    expect(chat.every(request => (request.body as { max_tokens: number; stream: boolean }).max_tokens === 1 && (request.body as { stream: boolean }).stream)).toBe(true);
    const upstream = result as unknown as SpeedTestResult;
    expect(upstream.route).toMatchObject({ mode: 'model', fastest: 'https://cf.harbor-relay.example' });
    expect(upstream.routes.every(route => route.test?.ok === 3)).toBe(true);
  });

  it('names the type when it cannot be tested, in a price test’s skipped list and a speed test’s plan, and sends nothing', async () => {
    const w = await typed();
    const hooks = w.service.testHooks();
    const context = await hooks.context('harbor-relay', w.clock.now);
    const item = { group: 'jev', model: 'systemone-1' };
    const built = hooks.plan('price_test', context, { items: [item], maxSpendUsd: 0.5 });
    expect(built.ops).toEqual([]);
    expect(built.plan.skipped).toEqual([{ ...item, reason: TYPESAFE }]);
    expect(built.plan.blocked).toBe(`Nothing chosen can be tested this way: systemone-1 in jev (${TYPESAFE.replace(/\.$/, '')}).`);
    expect(hooks.plan('speed_test', context, { ...item, maxSpendUsd: 0.5 }).plan.blocked).toBe(TYPESAFE);
    expect(hooks.plan('speed_test', context, { group: 'claude-code', model: 'claude-sonnet-5-5', maxSpendUsd: 0.5 }).plan.blocked).toBe(CLAUDE_CODE);
    expect(hooks.plan('speed_test', context, { group: 'future', model: 'qwen-4', maxSpendUsd: 0.5 }).plan.blocked).toBe(QWEN_ASK);
  });

  it('picks the format of a group type it does not know: your choice, else the panel’s logs, else the model’s name, else asks (10 Dec 2026)', () => {
    expect(apiOfEndpoint('/v1/messages')).toBe('messages');
    expect(apiOfEndpoint('/v1/chat/completions/')).toBe('chat_completions');
    expect(apiOfEndpoint('/v1/messages?beta=true')).toBe('messages');
    expect(apiOfEndpoint('/v1/responses')).toBeUndefined();
    expect(apiOfEndpoint(undefined)).toBeUndefined();
    // Sub2API usage rows keep the path each request came in through (inbound_endpoint), as a plain path.
    const rows = sub2apiUsage({ data: { items: [
      { id: 1, created_at: '2026-12-10T01:00:00Z', group: { name: 'g' }, model: 'm', actual_cost: 0.01, inbound_endpoint: '/v1/messages?beta=true' },
      { id: 2, created_at: '2026-12-10T01:00:00Z', group: { name: 'g' }, model: 'm', actual_cost: 0.01, inbound_endpoint: 'not a path <b>' },
      { id: 3, created_at: '2026-12-10T01:00:00Z', group: { name: 'g' }, model: 'm', actual_cost: 0.01 },
    ] } }, 'p');
    expect(rows.map(row => row.endpoint)).toEqual(['/v1/messages', undefined, undefined]);
    expect(rows.every((row, index) => index === 0 || !('endpoint' in row))).toBe(true);

    const groups = [{ name: 'Domestic', apiType: 'raccoon' }, { name: 'Claude-Regular', apiType: 'raccoon' }, { name: 'Official', apiType: 'cn_pool' }, { name: 'old' }];
    const log = (group: string, endpoint: string | undefined, at: string, charged = 0.01): UsageLog => ({
      id: `${group}:${at}`, upstreamId: 'p', at, group, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: charged, ...(endpoint ? { endpoint } : {}),
    });
    const logs = [
      log('Claude-Regular', '/v1/messages', '2026-12-10T01:00:00Z'), log('Claude-Regular', '/v1/chat/completions', '2026-12-10T00:00:00Z'),
      // Not billed (it failed), and the Responses API: neither says which of the two formats the group takes.
      log('Official', '/v1/chat/completions', '2026-12-10T02:00:00Z', 0), log('Official', '/v1/responses', '2026-12-10T03:00:00Z'),
    ];
    const hints = formatHintsOf({ groups, logs, choices: [] });
    // The newest billed request of another group of the same type.
    expect(hints('Domestic')).toEqual({ scope: { type: 'raccoon' }, seen: { api: 'messages', group: 'Claude-Regular', at: '2026-12-10T01:00:00Z' } });
    expect(hints('Official')).toEqual({ scope: { type: 'cn_pool' } });
    expect(hints('old')).toEqual({ scope: { group: 'old' } });
    const of = (group: string, model: string, choices: TestFormatChoice[] = []) =>
      testApiOf({ platform: 'sub2api', model, billing: 'token', group: groups.find(item => item.name === group), format: formatHintsOf({ groups, logs, choices })(group) });
    expect(of('Domestic', 'deepseek-flash')).toEqual({ api: 'messages', format: { type: 'raccoon', api: 'messages', picked: 'logs', seenIn: 'Claude-Regular' } });
    expect(of('Official', 'glm-5.3')).toEqual({ api: null, why: 'The panel says this group’s type is “cn_pool”, which the dashboard doesn’t know. Choose its format in Test prices to test it.', format: { type: 'cn_pool', api: null, picked: null } });
    expect(of('Official', 'gpt-6-astra')).toEqual({ api: 'chat_completions', format: { type: 'cn_pool', api: 'chat_completions', picked: 'name' } });
    expect(of('old', 'glm-5.3')).toEqual({ api: null, why: UNKNOWN_ASK, format: { group: 'old', api: null, picked: null } });
    // Your choice wins over the logs and the name, for every group of its type (or its one group), and nothing else.
    const yours: TestFormatChoice[] = [{ type: 'raccoon', api: 'chat_completions', at: '2026-12-10T04:00:00Z' }, { group: 'old', api: 'messages', at: '2026-12-10T04:00:00Z' }];
    expect(of('Domestic', 'claude-opus-5-5', yours)).toEqual({ api: 'chat_completions', format: { type: 'raccoon', api: 'chat_completions', picked: 'yours' } });
    expect(of('Claude-Regular', 'claude-opus-5-5', yours).api).toBe('chat_completions');
    expect(of('Official', 'glm-5.3', yours).api).toBeNull();
    expect(of('old', 'glm-5.3', yours)).toEqual({ api: 'messages', format: { group: 'old', api: 'messages', picked: 'yours' } });
    // A mixed group: a model listed under a type the dashboard does not know goes by that type's format (aicoder's "Premium domestic model", whose models are "cn_pool").
    const withMixed = [...groups, { name: 'Premium', apiType: 'composite' }];
    const mixedLogs = [...logs, log('Official', '/v1/messages', '2026-12-10T05:00:00Z')];
    const mixed = (model: string, types: string[], choices: TestFormatChoice[] = [], rows = logs) => testApiOf({
      platform: 'sub2api', model, billing: 'token', group: { apiType: 'composite' }, facts: { apiTypes: types }, format: formatHintsOf({ groups: withMixed, logs: rows, choices })('Premium', { name: model, types }),
    });
    expect(mixed('deepseek-flash', ['cn_pool'])).toEqual({ api: null, why: 'The panel says deepseek-flash is a “cn_pool” model, a type the dashboard doesn’t know. Choose its format in Test prices to test it.', format: { type: 'cn_pool', api: null, picked: null } });
    expect(mixed('deepseek-flash', ['cn_pool'], [{ type: 'cn_pool', api: 'messages', at: '2026-12-10T04:00:00Z' }])).toEqual({ api: 'messages', format: { type: 'cn_pool', api: 'messages', picked: 'yours' } });
    expect(mixed('deepseek-flash', ['cn_pool'], [], mixedLogs)).toEqual({ api: 'messages', format: { type: 'cn_pool', api: 'messages', picked: 'logs', seenIn: 'Official' } });
    // Its own requests in the mixed group count; another model's there do not (the group mixes types).
    const premiumRow = { ...log('Premium', '/v1/chat/completions', '2026-12-10T06:00:00Z'), model: 'deepseek-flash' };
    expect(mixed('deepseek-flash', ['cn_pool'], [], [...mixedLogs, premiumRow]).format).toEqual({ type: 'cn_pool', api: 'chat_completions', picked: 'logs', seenIn: 'Premium' });
    expect(mixed('glm-5.3', ['cn_pool'], [], [{ ...premiumRow, model: 'other' }]).api).toBeNull();
    // A known type, or no type, in a mixed group: as before.
    expect(mixed('kimi-k3', ['kimi'], [{ type: 'kimi', api: 'messages', at: '2026-12-10T04:00:00Z' }])).toEqual({ api: 'chat_completions' });
    expect(mixed('mystery-1', []).why).toBe('This is a mixed group, and the panel’s price list doesn’t say which type mystery-1 is, so it can’t be tested yet.');
    // A type the dashboard knows, a mixed group and the refusals stay as they are, whatever was chosen.
    const chosen = { scope: { type: 'x' }, chosen: 'messages' as const };
    expect(testApiOf({ platform: 'sub2api', model: 'claude-haiku-5', billing: 'token', group: { apiType: 'openai' }, format: chosen })).toEqual({ api: 'chat_completions' });
    expect(testApiOf({ platform: 'sub2api', model: 'systemone-1', billing: 'token', group: { apiType: 'typesafe' }, format: chosen })).toEqual({ api: null, why: TYPESAFE });
    expect(testApiOf({ platform: 'sub2api', model: 'kimi-k3', billing: 'token', group: { apiType: 'composite' }, facts: { apiTypes: ['kimi'] }, format: chosen })).toEqual({ api: 'chat_completions' });
    expect(testApiOf({ platform: 'sub2api', model: 'seedream-5', billing: 'token', group: { apiType: 'raccoon' }, facts: { billingMode: 'image' }, format: chosen }).api).toBeNull();
    expect(testApiOf({ platform: 'newapi', model: 'glm-5.3', billing: 'token', format: chosen })).toEqual({ api: 'chat_completions' });
    // The body of PUT …/test-format: a type or a group, never both or neither.
    expect(testFormatInputSchema.safeParse({ type: 'raccoon', api: 'messages' }).success).toBe(true);
    expect(testFormatInputSchema.safeParse({ group: 'old', api: null }).success).toBe(true);
    expect(testFormatInputSchema.safeParse({ type: 'raccoon', group: 'old', api: 'messages' }).success).toBe(false);
    expect(testFormatInputSchema.safeParse({ api: 'messages' }).success).toBe(false);
    expect(testFormatInputSchema.safeParse({ type: 'raccoon', api: 'responses' }).success).toBe(false);
  });

  it('learns a group type’s format from a test’s own log rows, and keeps your choice for every group of that type (10 Dec 2026)', async () => {
    const w = await typed();
    const formats = async () => Object.fromEntries((await w.service.probePlan('harbor-relay')).candidates.filter(candidate => candidate.group === 'future').map(candidate => [candidate.model, [candidate.format, candidate.skip ?? null]]));
    // gpt-6-astra goes by its name; qwen-4 waits for a choice.
    expect(await formats()).toEqual({
      'gpt-6-astra': [{ type: 'qwen', api: 'chat_completions', picked: 'name' }, null],
      'qwen-4': [{ type: 'qwen', api: null, picked: null }, QWEN_ASK],
    });
    // A test of gpt-6-astra comes back in the panel's logs through /v1/chat/completions: the group's type takes that format, so qwen-4 can be tested too.
    await test(w, 'price_test', 'harbor-relay', { items: [{ group: 'future', model: 'gpt-6-astra' }], maxSpendUsd: 0.5 });
    expect(await formats()).toEqual({
      'gpt-6-astra': [{ type: 'qwen', api: 'chat_completions', picked: 'logs', seenIn: 'future' }, null],
      'qwen-4': [{ type: 'qwen', api: 'chat_completions', picked: 'logs', seenIn: 'future' }, null],
    });
    // Your choice wins, is kept with the provider, and the next test goes that way.
    const plan = await w.service.setTestFormat('harbor-relay', { type: 'qwen', api: 'messages' });
    expect(plan.candidates.find(candidate => candidate.model === 'qwen-4' && candidate.group === 'future')?.format).toEqual({ type: 'qwen', api: 'messages', picked: 'yours' });
    expect((await w.service.store.getProvider('harbor-relay'))!.testFormats).toEqual([{ type: 'qwen', api: 'messages', at: new Date(w.clock.now).toISOString() }]);
    w.clock.now += 60_000;
    await test(w, 'price_test', 'harbor-relay', { items: [{ group: 'future', model: 'qwen-4' }], maxSpendUsd: 0.5 });
    expect(sentTo(w, '/v1/messages').map(request => (request.body as { model: string }).model)).toEqual(['qwen-4']);
    // Automatic forgets it: the logs pick again (the newest request in the group now came in through /v1/messages).
    await w.service.setTestFormat('harbor-relay', { type: 'qwen', api: null });
    expect((await w.service.store.getProvider('harbor-relay'))!.testFormats).toBeUndefined();
    expect((await formats())['qwen-4']![0]).toEqual({ type: 'qwen', api: 'messages', picked: 'logs', seenIn: 'future' });
    // A type or a group the provider does not list is refused, and so is a panel that is not Sub2API.
    await expect(w.service.setTestFormat('harbor-relay', { type: 'nowhere', api: 'messages' })).rejects.toMatchObject({ status: 400, code: 'TEST_FORMAT_UNKNOWN' });
    // A type only a mixed group's price list gives a model is a type too: choosing it lets that model be tested.
    const mixedFormat = async () => (await w.service.probePlan('harbor-relay')).candidates.find(candidate => candidate.group === 'mixed' && candidate.model === 'raccoon-1')!;
    expect(await mixedFormat()).toMatchObject({ skip: 'The panel says raccoon-1 is a “raccoon” model, a type the dashboard doesn’t know. Choose its format in Test prices to test it.', format: { type: 'raccoon', api: null, picked: null } });
    await w.service.setTestFormat('harbor-relay', { type: 'raccoon', api: 'chat_completions' });
    const after = await mixedFormat();
    expect([after.skip, after.format]).toEqual([undefined, { type: 'raccoon', api: 'chat_completions', picked: 'yours' }]);
    await expect(w.service.setTestFormat('harbor-relay', { group: 'nowhere', api: 'messages' })).rejects.toMatchObject({ status: 400, code: 'TEST_FORMAT_UNKNOWN' });
    const newApi = (await w.service.list()).find(item => item.platform === 'newapi')!;
    await expect(w.service.setTestFormat(newApi.id, { type: 'qwen', api: 'messages' })).rejects.toMatchObject({ status: 400, code: 'TEST_FORMAT_NOT_SUB2API' });
  });

  it('goes by the model’s name for a snapshot synced before group types were read, until the next sync reads them', async () => {
    const w = await typed();
    const snapshot = (await w.service.store.readSnapshot('harbor-relay'))!;
    await w.service.store.saveSnapshot('harbor-relay', { ...snapshot, sync: { ...snapshot.sync, groups: snapshot.sync.groups.map(({ apiType: _type, claudeCodeOnly: _only, ...group }) => group) } });
    expect(await apis(w)).toMatchObject({
      'default / claude-haiku-5': 'messages', 'codex / gpt-6-astra': 'chat_completions',
      'Grok-Heavy / claude-haiku-5': 'messages', 'Grok-Heavy / grok-4.5': UNKNOWN_ASK, 'Gemini【官方直连】 / gemini-3.1-pro-high': UNKNOWN_ASK,
    });
    // Sent by its name to /v1/messages, the OpenAI group refuses it: a wrong format fails loudly, and is not taken for "not served".
    const { result } = await test(w, 'price_test', 'harbor-relay', { items: [{ group: 'Grok-Heavy', model: 'claude-haiku-5' }], maxSpendUsd: 0.5 });
    expect((result as unknown as ProbeResult).items[0]).toMatchObject({ ok: false, message: 'The panel answered: HTTP 403: This group does not allow /v1/messages dispatch' });
    expect((await w.service.store.getProvider('harbor-relay'))!.notServed ?? []).toEqual([]);
    // The next sync reads the types again.
    await runSync(w.service, new FixtureTransport(() => 0, w.service.demo!), 'harbor-relay', w.clock.now);
    expect(await apis(w)).toMatchObject({ 'Grok-Heavy / claude-haiku-5': 'chat_completions', 'Gemini【官方直连】 / gemini-3.1-pro-high': 'messages' });
  });
});

describe('image and video models, and a model a mixed group lists more than once (review, 9 Dec 2026)', () => {
  const VIDEO = 'The panel bills this model per video, not per token, so it is not tested this way.';
  const IMAGE = 'The panel bills this model per image, not per token, so it is not tested this way.';
  const TOKENLESS = 'The panel’s logs bill this model without counting any tokens (per image, video or call), so it is not tested this way.';
  const MEDIA = 'Its name says it is an image or video model, which panels bill per image or video, not per token, so it is not tested this way.';
  const MIXED_TYPESAFE = (model: string) => `In this mixed group the panel lists ${model} only as a TypeSafe / Jev model, which answers only its own format, so it can’t be tested this way.`;

  /** Harbor Relay with extra groups, logs and price list entries, read by a sync. */
  async function harbor(extra: Pick<Sub2ApiFixture, 'groups' | 'logs'> & { plaza: Sub2ApiFixture['plaza'] }) {
    const w = await seeded();
    const kind = w.service.demo!.kindFor('harbor-relay', 'sub2api');
    if (kind.platform !== 'sub2api') throw new Error('Harbor Relay is a Sub2API sample panel');
    const plaza = extra.plaza === null ? null : [...kind.fixture.plaza ?? [], ...extra.plaza];
    w.service.demo!.register('harbor-relay', { ...kind, fixture: { ...kind.fixture, groups: [...kind.fixture.groups, ...extra.groups], logs: [...kind.fixture.logs, ...extra.logs], plaza } });
    await runSync(w.service, new FixtureTransport(() => 0, w.service.demo!), 'harbor-relay', w.clock.now);
    return w;
  }

  /** How each model would be tested, as `group / model`: its API, or why not. */
  async function apis(w: World): Promise<Record<string, string>> {
    const context = await w.service.testContext('harbor-relay', w.clock.now);
    return Object.fromEntries(context.models.map(model => [`${model.group} / ${model.model}`, model.api ?? model.why ?? '']));
  }

  const perCall = (groupId: number, model: string, usd: number, mode?: 'image' | 'video'): Sub2ApiFixture['logs'][number] =>
    ({ groupId, model, count: 3, shape: 'image', base: { input: 0, output: 0 }, perCall: { usd, ...(mode ? { mode } : {}) } });

  it('refuses a model the logs bill per image, video or without tokens when the price list is off, in the speed test and Test prices, and sends nothing', async () => {
    const w = await harbor({
      groups: [
        { id: 21, name: 'Grok-Video', description: 'Grok, video included.', platform: 'grok', rate: 1 },
        { id: 22, name: 'Images', description: 'Image models in an OpenAI group.', platform: 'openai', rate: 1 },
      ],
      logs: [
        perCall(21, 'grok-imagine-video', 0.5, 'video'),
        { groupId: 21, model: 'grok-4.5', count: 3, shape: 'chat', base: { input: 3, output: 15 } },
        // Names that say nothing: only the logs tell, by their billing mode, or (an older panel) by billing no tokens.
        perCall(22, 'aurora-2', 0.04, 'image'),
        perCall(22, 'canvas-x', 0.04),
      ],
      plaza: null,
    });
    expect(await apis(w)).toMatchObject({
      'Grok-Video / grok-imagine-video': VIDEO, 'Grok-Video / grok-4.5': 'chat_completions', 'Images / aurora-2': IMAGE, 'Images / canvas-x': TOKENLESS,
    });
    // Its price comes from the logs, so the speed test's list offers it (SpeedTestModal lists every price that is not missing).
    expect((await w.service.detail('harbor-relay')).prices.find(price => price.group === 'Grok-Video' && price.model === 'grok-imagine-video')?.source).toBe('usage_logs');
    const hooks = w.service.testHooks();
    const context = await hooks.context('harbor-relay', w.clock.now);
    for (const [group, model, why] of [['Grok-Video', 'grok-imagine-video', VIDEO], ['Images', 'aurora-2', IMAGE], ['Images', 'canvas-x', TOKENLESS]] as const) {
      const speed = hooks.plan('speed_test', context, { group, model, maxSpendUsd: 0.5 });
      expect(speed.plan.blocked).toBe(why);
      expect(speed.ops).toEqual([]);
      const price = hooks.plan('price_test', context, { items: [{ group, model }], maxSpendUsd: 0.5 });
      expect(price.ops).toEqual([]);
      expect(price.plan.blocked).toMatch(/^Nothing chosen can be tested this way: /);
    }
    // Test prices greys out any of them it lists.
    const listed = (await w.service.probePlan('harbor-relay')).candidates.filter(candidate => ['Grok-Video', 'Images'].includes(candidate.group) && candidate.model !== 'grok-4.5');
    expect(listed.every(candidate => candidate.skip)).toBe(true);
    // A chat model in the same group is still tested, through chat completions.
    const grok = hooks.plan('speed_test', context, { group: 'Grok-Video', model: 'grok-4.5', maxSpendUsd: 0.5 });
    expect(grok.plan.blocked).toBeNull();
    const requests = grok.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every(request => request.api === 'chat_completions')).toBe(true);
    expect(w.panels.requests.filter(request => request.path.startsWith('/v1/'))).toEqual([]);
  });

  it('refuses a model whose name marks it as an image or video model when nothing else says how it is billed', async () => {
    const w = await harbor({
      groups: [{ id: 23, name: 'Media', description: 'Grok, with models the price list gives no price for.', platform: 'grok', rate: 1 }],
      logs: [],
      // Listed with no billing mode (a channel's model mapping with no price): `pricing: null` reads as a model with no price.
      plaza: [{ groupId: 23, models: [{ name: 'grok-imagine-video', base: { input: 1, output: 1 }, tiered: true }, { name: 'gemini-3-pro-image', base: { input: 1, output: 1 }, tiered: true }, { name: 'grok-4.5', base: { input: 3, output: 15 } }] }],
    });
    expect(await apis(w)).toMatchObject({ 'Media / grok-imagine-video': MEDIA, 'Media / gemini-3-pro-image': MEDIA, 'Media / grok-4.5': 'chat_completions' });
    const candidates = (await w.service.probePlan('harbor-relay')).candidates.filter(candidate => candidate.group === 'Media');
    expect(candidates.filter(candidate => candidate.reason === 'missing').map(candidate => [candidate.model, candidate.skip]).sort()).toEqual([['gemini-3-pro-image', MEDIA], ['grok-imagine-video', MEDIA]]);
    const hooks = w.service.testHooks();
    expect(hooks.plan('speed_test', await hooks.context('harbor-relay', w.clock.now), { group: 'Media', model: 'grok-imagine-video', maxSpendUsd: 0.5 }).plan.blocked).toBe(MEDIA);

    for (const model of ['grok-imagine-video', 'doubao-seedance-1-0-pro', 'seedream-4-0', 'kling-v2-1', 'veo3', 'veo-3.0-generate-preview', 'sora-2', 'imagen-4.0-generate-001', 'gpt-image-1', 'gemini-2.5-flash-image-preview', 'dall-e-3', 'black-forest-labs/flux-kontext-pro', 'MiniMax-Hailuo-02', 'wan2.2-t2v-plus', 'nano-banana', 'qwen-image']) {
      expect([model, looksLikeMediaModel(model)]).toEqual([model, true]);
    }
    for (const model of ['grok-4.5', 'gpt-4o', 'gpt-6-astra', 'gemini-3.1-pro-high', 'llama-3.2-90b-vision', 'qwen-vl-max', 'claude-sonnet-5-5', 'deepseek-v4', 'kimi-k3', 'glm-4.6', 'MiniMax-M2']) {
      expect([model, looksLikeMediaModel(model)]).toEqual([model, false]);
    }
    // Only Sub2API panels are checked by name; other panels are as before.
    expect(testApiOf({ platform: 'newapi', model: 'gpt-image-1', billing: 'token' })).toEqual({ api: 'chat_completions' });
  });

  it('collects every type a mixed group lists a model under, and picks the API they share or chat completions', async () => {
    const mixed = { apiType: 'composite' };
    const of = (model: string, apiTypes: string[]) => testApiOf({ platform: 'sub2api', model, billing: 'token', group: mixed, facts: { apiTypes } });
    expect(of('claude-sonnet-5-5', ['anthropic', 'typesafe'])).toEqual({ api: 'chat_completions' });
    expect(of('gemini-3.8-flash', ['gemini', 'antigravity'])).toEqual({ api: 'messages' });
    expect(of('gemini-3.8-flash', ['gemini', 'openai'])).toEqual({ api: 'chat_completions' });
    expect(of('kimi-k3', ['kimi', 'deepseek'])).toEqual({ api: 'chat_completions' });
    expect(of('mystery-1', ['anthropic', 'qwen'])).toEqual({ api: 'chat_completions' });
    expect(of('systemone-1', ['typesafe'])).toEqual({ api: null, why: MIXED_TYPESAFE('systemone-1') });
    expect(of('claude-haiku-5', ['typesafe', 'qwen'])).toEqual({ api: 'messages' });
    expect(of('mystery-1', ['typesafe', 'qwen']).why).toBe('The panel says mystery-1 is a “TypeSafe / Jev” and “qwen” model, a type the dashboard can’t test yet.');

    // The facts as the sync gives them: every listing kept, the billing mode from the list or the logs, and billed rows with no tokens.
    const row = (group: string, model: string, tokens: number, usd: number, billingMode?: string): UsageLog => ({
      id: `${group}:${model}:${tokens}:${usd}`, upstreamId: 'p', at: '2026-12-09T10:00:00Z', group, model, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: usd, ...(billingMode ? { billingMode } : {}),
    });
    const facts = testFactsOf({
      listed: [
        { group: 'mixed', model: 'claude-sonnet-5-5', billing: 'token', listed: { input: 3, output: 15 }, apiType: 'anthropic' },
        { group: 'mixed', model: 'claude-sonnet-5-5', billing: 'token', listed: { input: 3, output: 15 }, apiType: 'typesafe' },
        { group: 'mixed', model: 'claude-sonnet-5-5', billing: 'token', listed: { input: 3, output: 15 }, apiType: 'anthropic' },
        { group: 'pro', model: 'gpt-6-astra', billing: 'token', listed: { input: 1, output: 4 } },
      ],
      unpricedModels: [{ group: 'video', model: 'grok-imagine-video', billingMode: 'video' }],
      logs: [
        row('images', 'aurora-2', 0, 0.04, 'image'), row('images', 'canvas-x', 0, 0.04), row('images', 'canvas-x', 0, 0.04),
        row('pro', 'gpt-6-astra', 1200, 0.01), row('pro', 'gpt-6-astra', 0, 0), row('pro', 'half', 0, 0.04), row('pro', 'half', 300, 0.01),
      ],
    });
    expect(facts('mixed', 'claude-sonnet-5-5')).toEqual({ apiTypes: ['anthropic', 'typesafe'] });
    expect(facts('video', 'grok-imagine-video')).toEqual({ billingMode: 'video' });
    expect(facts('images', 'aurora-2')).toEqual({ billingMode: 'image', tokenless: true });
    expect(facts('images', 'canvas-x')).toEqual({ tokenless: true });
    // Billed rows with tokens, a failed row billed nothing, or a model not seen: nothing to say.
    expect(facts('pro', 'gpt-6-astra')).toBeUndefined();
    expect(facts('pro', 'half')).toBeUndefined();
    expect(facts('pro', 'unseen')).toBeUndefined();
    expect(testFactsOf(undefined)('pro', 'gpt-6-astra')).toBeUndefined();
  });

  it('sends a mixed group’s model listed under Anthropic and TypeSafe to chat completions, and refuses one listed only as TypeSafe', async () => {
    const same = { input: 3, output: 15 };
    const w = await harbor({
      groups: [{ id: 24, name: 'mixed-2', description: 'A mixed group.', platform: 'composite', rate: 1 }],
      logs: [],
      plaza: [{ groupId: 24, models: [
        // Context tiers leave its price missing, so Test prices offers it.
        { name: 'claude-sonnet-5-5', base: same, platform: 'anthropic', tiered: true }, { name: 'claude-sonnet-5-5', base: same, platform: 'typesafe', tiered: true },
        { name: 'gemini-3.8-flash', base: { input: 0.5, output: 3 }, platform: 'gemini' }, { name: 'gemini-3.8-flash', base: { input: 0.5, output: 3 }, platform: 'antigravity' },
        { name: 'systemone-1', base: { input: 1, output: 1 }, platform: 'typesafe' },
      ] }],
    });
    expect(await apis(w)).toMatchObject({
      'mixed-2 / claude-sonnet-5-5': 'chat_completions', 'mixed-2 / gemini-3.8-flash': 'messages', 'mixed-2 / systemone-1': MIXED_TYPESAFE('systemone-1'),
    });
    const { built } = await test(w, 'price_test', 'harbor-relay', { items: [{ group: 'mixed-2', model: 'claude-sonnet-5-5' }], maxSpendUsd: 0.5 });
    expect(built.plan.steps.map(step => step.call).filter(call => call.startsWith('POST /v1/'))).toEqual(['POST /v1/chat/completions']);
    expect(sentTo(w, '/v1/messages')).toEqual([]);
    expect(sentTo(w, '/v1/chat/completions').map(request => (request.body as { model: string }).model)).toEqual(['claude-sonnet-5-5', 'claude-sonnet-5-5']);
  });
});

describe('finding the models of a Sub2API group the panel lists none in (9 Dec 2026)', () => {
  /** Harbor Relay as a Sub2API panel with two groups its model plaza leaves out: one whose accounts name two models, one whose name none. */
  async function unlisted() {
    const w = await seeded();
    const kind = w.service.demo!.kindFor('harbor-relay', 'sub2api');
    if (kind.platform !== 'sub2api') throw new Error('Harbor Relay is a Sub2API sample panel');
    const groups: Sub2ApiFixture['groups'] = [
      { id: 21, name: 'grok heavy', description: 'Not in the model plaza.', platform: 'grok', rate: 1, models: ['grok-4.7', 'grok-4.7-build-fast'] },
      { id: 22, name: 'Gemini Ultra', description: 'Not in it either.', platform: 'gemini', rate: 1, models: [] },
    ];
    w.service.demo!.register('harbor-relay', { ...kind, fixture: { ...kind.fixture, groups: [...kind.fixture.groups, ...groups] } });
    await runSync(w.service, new FixtureTransport(() => 0, w.service.demo!), 'harbor-relay', w.clock.now);
    return { w, kind, groups };
  }

  it('offers them, and finds their models with a key that sends no request and costs nothing', async () => {
    const { w } = await unlisted();
    const before = await w.service.probePlan('harbor-relay');
    expect(before.findable?.filter(group => ['grok heavy', 'Gemini Ultra'].includes(group.group))).toEqual([{ group: 'grok heavy', empty: true }, { group: 'Gemini Ultra', empty: true }]);
    // Groups the model plaza lists are not offered.
    const listed = new Set((await w.service.detail('harbor-relay')).prices.filter(price => price.source === 'pricing_api').map(price => price.group));
    expect(before.findable?.some(group => listed.has(group.group))).toBe(false);
    expect((await w.service.detail('harbor-relay')).prices.some(price => price.group === 'grok heavy')).toBe(false);
    const { built, result, steps, spentUsd } = await test(w, 'price_test', 'harbor-relay', { items: [], find: ['grok heavy', 'Gemini Ultra'], maxSpendUsd: 0.5 });
    expect(built.plan.find).toEqual(['grok heavy', 'Gemini Ultra']);
    expect(built.plan.steps.filter(step => step.text === 'Ask the panel which models this group serves').map(step => step.call)).toEqual(['GET /v1/models', 'GET /v1/models']);
    // Nothing to read in the logs: no request was sent.
    expect(built.ops.some(op => op.kind === 'provider.readTestLogs')).toBe(false);
    expect(steps.every(step => step.state === 'done')).toBe(true);
    expect(sentTo(w, '/v1/models')).toHaveLength(2);
    expect(sentTo(w, '/v1/messages')).toHaveLength(0);
    expect(sentTo(w, '/v1/chat/completions')).toHaveLength(0);
    expect(spentUsd).toBe(0);
    // Each key had a spending cap above 0 (0 would be unlimited), and was deleted again.
    const creates = sentTo(w, '/api/v1/keys').filter(request => request.method === 'POST');
    expect(creates).toHaveLength(2);
    expect(creates.every(request => Number((request.body as { quota?: number }).quota) > 0)).toBe(true);
    const probe = result as unknown as ProbeResult;
    expect(probe.leftover).toEqual([]);
    expect(probe.found).toEqual([
      { group: 'grok heavy', ok: true, models: ['grok-4.7', 'grok-4.7-build-fast'], message: 'Found 2 models' },
      { group: 'Gemini Ultra', ok: false, models: [], message: 'The panel named no model for this group.' },
    ]);
    // They are the group's models now: missing prices everywhere, offered for a test.
    const prices = (await w.service.detail('harbor-relay')).prices.filter(price => price.group === 'grok heavy');
    expect(prices.map(price => [price.model, price.source])).toEqual([['grok-4.7', 'missing'], ['grok-4.7-build-fast', 'missing']]);
    const after = await w.service.probePlan('harbor-relay');
    expect(after.candidates.filter(item => item.group === 'grok heavy').map(item => [item.model, item.reason])).toEqual([['grok-4.7', 'missing'], ['grok-4.7-build-fast', 'missing']]);
    expect(after.findable?.find(group => group.group === 'grok heavy')).toMatchObject({ empty: false, found: { count: 2 } });
    expect(after.findable?.find(group => group.group === 'Gemini Ultra')).toEqual({ group: 'Gemini Ultra', empty: true });
  });

  it('finds first, then tests within the same run limits; the models of a group it finds wait for the next run', async () => {
    const { w } = await unlisted();
    const context = await w.service.testContext('harbor-relay', w.clock.now);
    const testable = context.candidates.filter(item => item.api).slice(0, 4);
    const built = planProbeRun(context, { items: [{ group: 'grok heavy', model: 'grok-4.7' }, ...testable.map(({ group, model }) => ({ group, model }))], find: ['grok heavy', 'Gemini Ultra', 'nope'], maxSpendUsd: 0.5 });
    expect(built.plan.find).toEqual(['grok heavy', 'Gemini Ultra']);
    expect(built.plan.warnings).toContain('nope is not a group whose models can be found on Harbor Relay.');
    // Two groups to find leave the rest of the run's groups for tests.
    expect(new Set(built.plan.items.map(item => item.group)).size).toBeLessThanOrEqual(PROBE_RUN_LIMITS.groups - 2);
    expect(built.plan.items.some(item => item.group === 'grok heavy')).toBe(false);
    expect(built.ops[0]).toMatchObject({ kind: 'provider.createKey', providerGroup: 'grok heavy' });
    // An ask is a GET, hashed as one.
    const ask = built.ops.find(op => op.kind === 'provider.sendTests' && op.mode === 'models');
    expect(ask).toMatchObject({ requests: [] });
    expect(probePlanInputSchema.safeParse({ items: [], find: ['grok heavy'], maxSpendUsd: 0.5 }).success).toBe(true);
    // Nothing chosen at all is blocked, with words.
    expect(planProbeRun(context, { items: [], maxSpendUsd: 0.5 }).plan.blocked).toBe('Choose at least one model to test.');
  });

  it('keeps a group name that ends with a space as the panel gives it, so that group is asked and tested like any other (panshiapi, 9 Dec 2026)', async () => {
    const w = await seeded();
    const kind = w.service.demo!.kindFor('harbor-relay', 'sub2api');
    if (kind.platform !== 'sub2api') throw new Error('Harbor Relay is a Sub2API sample panel');
    const spaced = '官逆 0注入 现签 可蒸馏 ';
    w.service.demo!.register('harbor-relay', { ...kind, fixture: { ...kind.fixture, groups: [...kind.fixture.groups, { id: 23, name: spaced, description: 'Ends with a space.', platform: 'anthropic', rate: 0.8, models: ['claude-sonnet-5-5'] }] } });
    await runSync(w.service, new FixtureTransport(() => 0, w.service.demo!), 'harbor-relay', w.clock.now);
    // The request rules keep the space; a blank name is still refused.
    const input = probePlanInputSchema.parse({ items: [{ group: spaced, model: 'claude-sonnet-5-5' }], find: [spaced], maxSpendUsd: 0.5 });
    expect([input.items[0]!.group, input.find![0]]).toEqual([spaced, spaced]);
    expect(probePlanInputSchema.safeParse({ items: [], find: ['  '], maxSpendUsd: 0.5 }).success).toBe(false);
    const { built, result } = await test(w, 'price_test', 'harbor-relay', probePlanInputSchema.parse({ items: [], find: [spaced], maxSpendUsd: 0.5 }));
    expect(built.plan.warnings.filter(warning => warning.includes('not a group'))).toEqual([]);
    expect(built.plan.find).toEqual([spaced]);
    expect((result as unknown as ProbeResult).found).toEqual([{ group: spaced, ok: true, models: ['claude-sonnet-5-5'], message: 'Found 1 model' }]);
    // Its model is then offered and planned in that group, not skipped.
    const context = await w.service.testContext('harbor-relay', w.clock.now);
    const plan = planProbeRun(context, probePlanInputSchema.parse({ items: [{ group: spaced, model: 'claude-sonnet-5-5' }], maxSpendUsd: 0.5 })).plan;
    expect([plan.items.map(item => item.group), plan.skipped]).toEqual([[spaced], []]);
  });

  it('uses the panel’s own list once a sync reads one for the group, and keeps what was found while asks fail', async () => {
    const { w, kind, groups } = await unlisted();
    await test(w, 'price_test', 'harbor-relay', { items: [], find: ['grok heavy'], maxSpendUsd: 0.5 });
    expect((await w.service.detail('harbor-relay')).prices.filter(price => price.group === 'grok heavy').map(price => price.model)).toEqual(['grok-4.7', 'grok-4.7-build-fast']);
    // The provider adds the group to its model plaza with one model: that list counts, the found ones no longer.
    const fixture = kind.fixture;
    w.service.demo!.register('harbor-relay', { ...kind, fixture: { ...fixture, groups: [...fixture.groups, ...groups], plaza: [...fixture.plaza ?? [], { groupId: 21, models: [{ name: 'grok-4.7', base: { input: 3, output: 15 } }] }] } });
    await runSync(w.service, new FixtureTransport(() => 0, w.service.demo!), 'harbor-relay', w.clock.now);
    expect((await w.service.detail('harbor-relay')).prices.filter(price => price.group === 'grok heavy').map(price => [price.model, price.source])).toEqual([['grok-4.7', 'pricing_api']]);
    expect((await w.service.probePlan('harbor-relay')).findable?.some(group => group.group === 'grok heavy')).toBe(false);
  });
});

describe('the daily model discovery (9 Dec 2026)', () => {
  /** Harbor Relay as a Sub2API panel with ten groups its model plaza leaves out, and the real change service and executor over it. */
  async function daily() {
    const w = await seeded();
    const kind = w.service.demo!.kindFor('harbor-relay', 'sub2api');
    if (kind.platform !== 'sub2api') throw new Error('Harbor Relay is a Sub2API sample panel');
    const groups: Sub2ApiFixture['groups'] = Array.from({ length: 10 }, (_, index) => ({ id: 40 + index, name: `hidden-${index}`, description: 'Not in the model plaza.', platform: 'anthropic', rate: 1, models: [`claude-hidden-${index}`] }));
    w.service.demo!.register('harbor-relay', { ...kind, fixture: { ...kind.fixture, groups: [...kind.fixture.groups, ...groups] } });
    await runSync(w.service, new FixtureTransport(() => 0, w.service.demo!), 'harbor-relay', w.clock.now);
    const store = w.service.store as MemoryUpstreamStore;
    const executor = createExecutor({ store, handlers: w.handlers as unknown as HandlerRegistry, keys: w.keys as KeyBox, now: () => w.clock.now, wait: async ms => { w.clock.now += ms; } });
    const changes = createChangeService({ store, executor, settings: { mode: 'live', writes: true, writeAllow: [] }, providers: () => store.listProviders(), now: () => w.clock.now, tests: w.service.testHooks() });
    const scope = dailyFindScope({ markStale: () => undefined } as unknown as OwnService, id => w.service.panelWire(id));
    return { w, store, changes, scope };
  }

  it('asks every group it can, 8 a run, each run a logged change by "Daily model discovery" that pays nothing and deletes its keys', async () => {
    const { w, store, changes, scope } = await daily();
    const askable = ((await w.service.probePlan('harbor-relay')).findable ?? []).filter(group => !group.skip).map(group => group.group);
    expect(askable.length).toBeGreaterThanOrEqual(10);
    const started = w.clock.now;
    expect(await findModelsDaily({ service: w.service, changes, scope, now: () => w.clock.now }, 'harbor-relay')).toBe('ok');
    const runs = (await store.listChanges()).filter(change => change.title === 'Model discovery on Harbor Relay');
    expect(runs).toHaveLength(Math.ceil(askable.length / 8));
    for (const run of runs) {
      expect(run).toMatchObject({ adminId: DAILY_FIND_ADMIN.adminId, adminName: 'Daily model discovery', final: 'Nothing to undo: it only asked the panel which models its groups serve.' });
      expect(run.detail).toMatch(/^Asked \d+ groups? which models (it serves|they serve) · no paid request\.$/);
    }
    // No paid request, every key deleted, nothing booked against today's budget.
    expect(sentTo(w, '/v1/messages')).toHaveLength(0);
    expect(sentTo(w, '/v1/chat/completions')).toHaveLength(0);
    expect(sentTo(w, '/v1/models').length).toBe(askable.length);
    // One temporary key a group, every one deleted (a Sub2API panel keeps a deleted key, marked so).
    const made = w.panels.keysOf('harbor-relay').filter(key => key.name.startsWith('kr-pt-'));
    expect(made).toHaveLength(askable.length);
    expect(made.every(key => key.deleted)).toBe(true);
    expect(runs.every(run => run.steps.every(step => step.state === 'done'))).toBe(true);
    expect(await bookedAt(w, 'harbor-relay')).toBe(0);
    // Kept on the provider; the found models are its missing prices; the next search is due a day later.
    const record = await store.getProvider('harbor-relay');
    expect(record!.dailyFind).toMatchObject({ at: new Date(started).toISOString(), ok: true, groups: askable.length });
    expect(record!.dailyFind!.found).toBeGreaterThanOrEqual(10);
    const prices = (await w.service.detail('harbor-relay')).prices.filter(price => price.group.startsWith('hidden-'));
    expect(prices.map(price => [price.model, price.source])).toEqual(Array.from({ length: 10 }, (_, index) => [`claude-hidden-${index}`, 'missing']));
    expect((await w.service.probePlan('harbor-relay')).daily).toEqual({ last: record!.dailyFind, nextAt: new Date(started + FIND_MODELS_EVERY_MS + jitter('harbor-relay')).toISOString() });
  });

  it('keeps why it stopped, in the dashboard’s own words, so it is tried again later', async () => {
    const { w, store, changes, scope } = await daily();
    const busy = { testPlan: changes.testPlan, test: async () => { throw new UpstreamsError(409, 'CHANGE_RUNNING', 'Admin is applying a change. Try again when it finishes.'); } };
    expect(await findModelsDaily({ service: w.service, changes: busy, scope, now: () => w.clock.now }, 'harbor-relay')).toBe('failed');
    expect((await store.getProvider('harbor-relay'))!.dailyFind).toMatchObject({ ok: false, groups: 0, found: 0, message: 'Admin is applying a change. Try again when it finishes.' });
    const odd = { testPlan: changes.testPlan, test: async () => { throw new Error('socket hang up at 10.0.0.7'); } };
    expect(await findModelsDaily({ service: w.service, changes: odd, scope, now: () => w.clock.now }, 'harbor-relay')).toBe('failed');
    expect((await store.getProvider('harbor-relay'))!.dailyFind!.message).toBe('It stopped on an unexpected error.');
    // A provider with nothing to ask: kept as done, with nothing asked.
    expect(await findModelsDaily({ service: w.service, changes, scope, now: () => w.clock.now }, 'orbit-gate')).toBe('nothing');
    expect((await store.getProvider('orbit-gate'))!.dailyFind).toMatchObject({ ok: true, groups: 0, found: 0 });
  });

  it('never writes to your Sub2API', async () => {
    const { scope } = await daily();
    await expect(scope.wires().own.request('PUT', '/api/v1/admin/accounts/1', {})).rejects.toMatchObject({ code: 'UPSTREAM_WRITES_OFF' });
  });
});

describe('how many requests a test sends each model, and why one was not sent (strova, 9 Dec 2026)', () => {
  const short = (samples: number, needed: number): Pick<GroupModelPrice, 'billing' | 'derivation'> =>
    ({ billing: 'token', derivation: { method: 'insufficient', samples, needed, logIds: [], note: '' } });

  it('Automatic sends what the price still needs: more where it is worked out from what each request cost', () => {
    expect(autoTestRequests({ billing: 'per_request' }, 'newapi', false)).toBe(1);
    expect(autoTestRequests({ billing: 'token' }, 'oneapi', false)).toBe(4);
    expect(autoTestRequests({ billing: 'token' }, 'sub2api', false)).toBe(2);
    // A New API panel whose logs show its pricing factors: an input-heavy and an output-heavy request give both prices.
    expect(autoTestRequests({ billing: 'token' }, 'newapi', true)).toBe(2);
    // strova: its logs show no factors, so the price is fitted, which needs two requests more than it has prices.
    expect(autoTestRequests({ billing: 'token' }, 'newapi', false)).toBe(4);
    expect(autoTestRequests(short(0, 1), 'newapi', false)).toBe(4);
    // After strova's first test: "Needs 2 more billed requests" (2 of 4), and kimi-k3's "Needs 3 more" (2 of 5).
    expect(autoTestRequests(short(2, 4), 'newapi', false)).toBe(2);
    expect(autoTestRequests(short(2, 5), 'newapi', false)).toBe(3);
    // Never past MAX_REQUESTS_PER_MODEL, never fewer than two.
    expect(autoTestRequests(short(1, 12), 'newapi', false)).toBe(MAX_REQUESTS_PER_MODEL);
    expect(autoTestRequests(short(5, 6), 'newapi', false)).toBe(2);
    expect(TEST_SHAPES).toHaveLength(MAX_REQUESTS_PER_MODEL);
  });

  it('a provider’s logs show how each request was priced when they carry exact factors or each part’s cost', () => {
    const log = (extra: Partial<UsageLog>) => ({ id: 'l', at: '', group: 'g', model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 1, ...extra }) as UsageLog;
    expect(logsShowFactors([])).toBe(false);
    expect(logsShowFactors([log({})])).toBe(false);
    expect(logsShowFactors([log({}), log({ ratios: { model: 1, group: 1, completion: 4 } })])).toBe(true);
    // One API's are rounded: not exact.
    expect(logsShowFactors([log({ ratios: { model: 1, group: 1, completion: 4 }, ratiosRounded: true })])).toBe(false);
    expect(logsShowFactors([log({ componentCosts: { input: 0.1, output: 0.2 }, multiplier: 1 })])).toBe(true);
  });

  it('the owner’s own count sends that many requests of each model, in the same sizes, and is part of the preview’s hash', async () => {
    const w = await seeded();
    const context = await w.service.testContext('orbit-gate', w.clock.now);
    const candidate = context.candidates.find(option => option.api && option.reason === 'known')!;
    expect(candidate.requests).toBe(1);
    expect(candidate.allShapes).toHaveLength(MAX_REQUESTS_PER_MODEL);
    const item = { group: candidate.group, model: candidate.model };
    const sends = (built: ReturnType<typeof planProbeRun>) => built.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []);
    const automatic = planProbeRun(context, { items: [item], maxSpendUsd: 0.5 });
    const three = planProbeRun(context, probePlanInputSchema.parse({ items: [item], maxSpendUsd: 0.5, requestsPerModel: 3 }));
    expect(sends(automatic)).toHaveLength(1);
    expect(sends(three).map(request => [request.inputTokens, request.maxTokens])).toEqual(TEST_SHAPES.slice(0, 3).map(([input, output]) => [input, output]));
    expect(three.request).toMatchObject({ requestsPerModel: 3 });
    expect(three.plan.hash).not.toBe(automatic.plan.hash);
    expect(three.plan.estimateUsd).toBeGreaterThan(automatic.plan.estimateUsd);
    expect(() => probePlanInputSchema.parse({ items: [item], maxSpendUsd: 0.5, requestsPerModel: MAX_REQUESTS_PER_MODEL + 1 })).toThrow();
    expect(() => probePlanInputSchema.parse({ items: [item], maxSpendUsd: 0.5, requestsPerModel: 0 })).toThrow();
  });

  /** A sample provider with two models to test in one provider group (one temporary key). */
  async function twoInOneGroup(w: World) {
    for (const provider of await w.service.store.listProviders()) {
      const candidates = (await w.service.testContext(provider.id, w.clock.now)).candidates.filter(candidate => candidate.api && candidate.reason === 'known');
      for (const first of candidates) {
        const second = candidates.find(candidate => candidate !== first && candidate.group === first.group);
        if (second) return { id: provider.id, name: provider.name, first, second };
      }
    }
    throw new Error('No sample provider with two models in one group.');
  }

  it('a model left unsent because the run’s time ran out says so, not “the run stopped before it”', async () => {
    const w = await seeded();
    const { id, first, second } = await twoInOneGroup(w);
    // Each reply takes 80 s: the first model's request uses up the 75 s.
    const slow = (wire: PanelWire): PanelWire => ({ ...wire, withKey: async input => { const reply = await wire.withKey(input); w.clock.now += 80_000; return reply; } });
    const { result } = await test(w, 'price_test', id, { items: [first, second].map(({ group, model }) => ({ group, model })), maxSpendUsd: 0.5 }, { wire: slow });
    const items = (result as unknown as ProbeResult).items;
    expect(items[0]!.requests).toBe(1);
    expect(items[1]).toMatchObject({ ok: false, requests: 0, message: 'Not sent: this run’s 75 s ran out before it (the models before it answered slowly).' });
  });

  it('“insufficient balance” from a panel whose balance is not empty says it is the panel’s own refusal; the model after it says why it was not sent', async () => {
    const w = await seeded();
    const { id, name, first, second } = await twoInOneGroup(w);
    w.panels.failNext({ upstreamId: id, method: 'POST', path: /^\/v1\/(chat\/completions|messages)$/, as: 'balance_403', applied: false });
    const { result } = await test(w, 'price_test', id, { items: [first, second].map(({ group, model }) => ({ group, model })), maxSpendUsd: 0.5 });
    const items = (result as unknown as ProbeResult).items;
    const balanceUsd = (await w.service.testContext(id, w.clock.now)).balanceUsd!;
    expect(balanceUsd).toBeGreaterThan(1);
    expect(items[0]!.message).toBe(`The panel answered: HTTP 403: Insufficient user balance. Please top up your user balance. Your balance on ${name} still showed about $${balanceUsd.toFixed(2)} after this test, so this is ${name}’s own refusal for this model, not your balance running out.`);
    expect(items[1]).toMatchObject({ ok: false, requests: 0, message: `Not sent: the panel refused ${first.model} before it in this group (HTTP 403: Insufficient user balance. Please top up your user balance).` });
  });

  it('the balance note is said only for a balance refusal, with at least $1 left', () => {
    expect(balanceNote('Insufficient user balance.', 13.2, 'strova')).toBe(' Your balance on strova still showed about $13.20 after this test, so this is strova’s own refusal for this model, not your balance running out.');
    expect(balanceNote('用户额度不足', 5, 'p')).not.toBe('');
    expect(balanceNote('Insufficient user balance.', 0.4, 'strova')).toBe('');
    expect(balanceNote('Insufficient user balance.', null, 'strova')).toBe('');
    expect(balanceNote('model not found', 13.2, 'strova')).toBe('');
  });
});

describe('quick tests of one model', () => {
  /** Settings with this many requests per quick test. */
  const quickRequests = async (w: World, count: number) => {
    const { revision, ...values } = await w.service.store.readSettings();
    await w.service.store.saveSettings({ ...values, quickTestRequests: count }, revision);
  };
  const quick = (group: string, model: string): ModelTestRunInput => ({ group, model, maxSpendUsd: 0.5, test: 'model' });

  it('is Test prices for its one model (14 Dec 2026): its price requests, then the number of speed-and-cache requests Settings gives, timed to the first token and the end', async () => {
    const w = await seeded({ firstByteMs: () => 300, tokensPerSec: 60 });
    await quickRequests(w, 4);
    const built = await w.service.planTests('harbor-relay', 'speed_test', quick('default', 'claude-sonnet-5-5'), w.clock.now);
    expect(built.title).toBe('Quick test of claude-sonnet-5-5 on Harbor Relay');
    expect(built.plan.blocked).toBeNull();
    // The same requests a price test of this model with cache and speed sends, in the same order.
    const context = await w.service.testHooks().context('harbor-relay', w.clock.now);
    const same = planProbeRun(context, { items: [{ group: 'default', model: 'claude-sonnet-5-5' }], maxSpendUsd: 0.5, cache: true, measure: true });
    const requestsOf = (ops: Op[]) => ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []);
    expect(requestsOf(built.ops)).toEqual(requestsOf(same.ops));
    const sends = built.ops.find(op => op.kind === 'provider.sendTests');
    expect(sends?.kind === 'provider.sendTests' && sends.mode).toBe('price');
    const requests = requestsOf(built.ops);
    const speed = requests.filter(request => request.quick);
    expect(requests.filter(request => !request.cached).length).toBeGreaterThan(0);
    expect(built.plan.requests).toBe(requests.length);
    expect(speed).toHaveLength(4);
    // Each asks for a short answer, with room for a thinking model to think first.
    expect(speed.every(request => request.cached && request.stream && request.inputTokens === CACHE_PROMPT_TOKENS && request.maxTokens === QUICK_MAX_TOKENS && request.askTokens === QUICK_OUTPUT_TOKENS)).toBe(true);
    // The first writes the cache, so it is estimated above the others.
    expect(speed[0]!.estimateUsd).toBeGreaterThan(speed[1]!.estimateUsd);

    const { result, steps } = await test(w, 'speed_test', 'harbor-relay', quick('default', 'claude-sonnet-5-5'));
    expect(steps.every(step => step.state === 'done')).toBe(true);
    const reply = result as unknown as ModelTestResult;
    // What the price test found, as Test prices shows it.
    expect(reply.price?.items).toEqual([expect.objectContaining({ group: 'default', model: 'claude-sonnet-5-5', ok: true })]);
    expect(reply.price?.requests).toBe(requests.length);
    expect(reply.test).toMatchObject({ group: 'default', model: 'claude-sonnet-5-5', api: 'messages', requests: 4, answered: 4, ttftMs: 300, latencyMs: 2_300, tokensPerSec: 60, outputTokens: QUICK_OUTPUT_TOKENS });
    expect(reply.test.cache.state).toBe('hit');
    expect(reply.test.cache.hitPct).toBeGreaterThan(99);
    expect(reply.test.cache.writeTokens).toBeGreaterThan(4_000);
    // One prompt for the four speed-and-cache requests, marked for the cache; the price requests each their own.
    const bodies = sentTo(w, '/v1/messages').map(request => request.body as { max_tokens: number; messages: Array<{ content: string | Array<{ text: string; cache_control?: unknown }> }> });
    const marked = bodies.filter(body => body.max_tokens === QUICK_MAX_TOKENS);
    expect(marked).toHaveLength(4);
    expect(new Set(marked.map(body => (body.messages[0]!.content as Array<{ text: string }>)[0]!.text)).size).toBe(1);
    expect(marked.every(body => (body.messages[0]!.content as Array<{ cache_control?: unknown }>)[0]!.cache_control)).toBe(true);
    expect((marked[0]!.messages[0]!.content as Array<{ text: string }>)[0]!.text).toContain(`Write exactly ${QUICK_OUTPUT_TOKENS / 8} numbered lines`);
    // Kept as the model's newest quick test, which the provider page shows.
    expect((await w.service.detail('harbor-relay')).modelTests).toEqual([reply.test]);
    expect(w.panels.keysOf('harbor-relay')[0]!.deleted).toBe(true);
  });

  it('a newer quick test of the same model replaces the older one; other models keep theirs', async () => {
    const w = await seeded();
    await test(w, 'speed_test', 'harbor-relay', quick('default', 'claude-sonnet-5-5'));
    await test(w, 'speed_test', 'harbor-relay', quick('default', 'claude-opus-5-5'));
    w.clock.now += 60_000;
    const { changeId } = await test(w, 'speed_test', 'harbor-relay', quick('default', 'claude-sonnet-5-5'));
    const kept = (await w.service.detail('harbor-relay')).modelTests ?? [];
    expect(kept.map(entry => entry.model)).toEqual(['claude-sonnet-5-5', 'claude-opus-5-5']);
    expect(kept[0]!.changeId).toBe(changeId);
  });

  it('says the cache missed when the provider serves nothing from it', async () => {
    const w = await seeded();
    w.panels.promptCaching('harbor-relay', false);
    const reply = (await test(w, 'speed_test', 'harbor-relay', quick('default', 'claude-sonnet-5-5'))).result as unknown as ModelTestResult;
    expect(reply.test.answered).toBe(DEFAULT_QUICK_TEST_REQUESTS);
    expect(reply.test.cache).toMatchObject({ state: 'miss', hitPct: 0, readTokens: 0 });
  });

  it('reads an OpenAI-style cache from the reply’s cached tokens (New API)', async () => {
    const w = await seeded();
    const reply = (await test(w, 'speed_test', 'lumen-api', quick('default', 'deepseek-v4-pro'))).result as unknown as ModelTestResult;
    expect(reply.test).toMatchObject({ api: 'chat_completions', answered: 3 });
    expect(reply.test.cache.state).toBe('hit');
    expect(reply.test.cache.hitPct).toBeGreaterThan(99);
    // OpenAI-style caching needs no mark: the body is a plain prompt.
    const bodies = sentTo(w, '/v1/chat/completions').map(request => request.body as { messages: Array<{ content: unknown }> });
    expect(bodies.every(body => typeof body.messages[0]!.content === 'string')).toBe(true);
  });

  it('cannot tell the cache on a panel that shows no cache figures, and keeps only its price rows among the prices', async () => {
    const w = await seeded();
    const before = (await w.service.store.readLogs('orbit-gate', 'test')).length;
    const { result, built } = await test(w, 'speed_test', 'orbit-gate', quick('vip', 'deepseek-v4-pro'));
    const reply = result as unknown as ModelTestResult;
    expect(reply.test.cache.state).toBe('unknown');
    expect(reply.test.cache.hitPct).toBeNull();
    const priceRequests = built.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []).filter(request => !request.quick).length;
    expect(priceRequests).toBeGreaterThan(0);
    expect((await w.service.store.readLogs('orbit-gate', 'test')).length).toBe(before + priceRequests);
  });

  it('is blocked for a model the group does not offer, and warns that one request cannot test the cache', async () => {
    const w = await seeded();
    const context = await w.service.testHooks().context('harbor-relay', w.clock.now);
    expect(planModelTest(context, quick('default', 'no-such-model')).plan.blocked).toBe('no-such-model is not offered in default on Harbor Relay.');
    const one = planModelTest({ ...context, quickRequests: 1 }, quick('default', 'claude-sonnet-5-5'));
    expect(one.plan.blocked).toBeNull();
    expect(one.plan.warnings.some(warning => warning.startsWith('One request cannot test the cache'))).toBe(true);
    // At most 10, whatever is stored.
    expect(planModelTest({ ...context, quickRequests: 40 }, quick('default', 'claude-sonnet-5-5')).ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []).filter(request => request.quick)).toHaveLength(10);
  });

  it('finds the rows of a relay whose replies leave out what its rows bill, learns the price and says why there was no speed (zzshu, 14 Dec 2026)', async () => {
    const w = await seeded({ firstByteMs: () => 300, tokensPerSec: 60 });
    // Every request: the text at the very end, the reply's usage 0 output tokens, the row billing them all.
    for (let index = 0; index < 20; index += 1) w.panels.failNext({ upstreamId: 'lumen-api', method: 'POST', path: '/v1/chat/completions', as: 'hidden_thinking', applied: false });
    const { result, steps } = await test(w, 'speed_test', 'lumen-api', quick('default', 'deepseek-v4-pro'));
    const reply = result as unknown as ModelTestResult;
    const read = steps.find(step => / log rows?/.test(step.note ?? ''))!;
    // Every row found, though no reply's output tokens matched its row.
    expect(read.note).toMatch(/^Read back (\d+) of \1 log rows\.$/);
    expect(read.warning).toBeUndefined();
    expect(reply.spend.state).toBe('known');
    expect(reply.price?.items[0]).toMatchObject({ ok: true });
    expect(reply.test.answered).toBe(DEFAULT_QUICK_TEST_REQUESTS);
    expect(reply.test.tokensPerSec).toBeNull();
    expect(reply.test.note).toBe(`Its replies had no text to time, so its speed is not known: the panel billed about ${QUICK_OUTPUT_TOKENS} output tokens a reply, most likely spent thinking.`);
  });

  it('works the cache share out from the rows when the replies count less of the prompt, and says when a reply had no text (zzshu’s figures)', () => {
    const item = { group: 'Gemini-Ultra', model: 'gemini-3.8-flash' };
    const sent = (index: number, read: number): SentTest => ({
      ...item, address: null, at: index * 1_000, reached: true, status: 200, ok: true, billed: 'yes', requestId: null, estimateUsd: 0.001, firstByteMs: 3_900,
      inputTokens: index ? 2_567 : 4_608, outputTokens: 0, firstTokenMs: 3_912, totalMs: 3_913, cacheReadTokens: read, cacheWriteTokens: 0, cached: true, quick: true, api: 'chat_completions', rowId: `r${index}`,
    });
    const row = (index: number, input: number, read: number): UsageLog => ({ id: `r${index}`, at: new Date(index * 1_000).toISOString(), upstreamId: 'zzshu', ...item, inputTokens: input, outputTokens: 116, cacheReadTokens: read, cacheWriteTokens: 0, chargedQuotaUsd: 0.001, test: true } as UsageLog);
    const key = { position: 0, group: item.group, name: 'kr-pt-x-1', keyId: '1', quotaUsd: null, firstEstimateUsd: 0, plannedUsd: 0, sent: [sent(0, 0), sent(1, 2_567), sent(2, 2_567)], counterRaw: null, rows: [] } as unknown as TestKey;
    const test = modelTestOf({ keys: new Map([[0, key]]), rows: [row(0, 4_608, 0), row(1, 2_041, 2_566), row(2, 2_041, 2_566)], items: [item] }, 'c1', '2026-12-14T00:00:00.000Z')!;
    // 2,567 of 4,607 prompt tokens from the cache, not all of them as the replies said.
    expect(test.cache.state).toBe('hit');
    expect(test.cache.hitPct).toBeCloseTo(55.7, 1);
    expect(test.note).toBe('Its replies had no text to time, so its speed is not known: the panel billed about 116 output tokens a reply, most likely spent thinking.');
  });

  it('looks for rows a test did not find again soon: a sync 2 minutes after, then every 5, 3 looks in all (14 Dec 2026)', async () => {
    const last = Date.parse('2026-12-14T02:23:00.000Z');
    const record = { id: 'zzshu', credentialsRejected: false, auth: { method: 'access_token' }, lastSync: { status: 'ok', at: new Date(last).toISOString() } } as Parameters<typeof nextSyncDue>[0];
    const regular = nextSyncDue(record, last)!;
    expect(regular).toBe(last + SYNC_EVERY_MS + jitter('zzshu'));
    const testedAt = last + 15 * 60_000;
    const due = { at: new Date(testedAt + TEST_ROWS_FIRST_LOOK_MS).toISOString(), left: TEST_ROWS_LOOKS };
    expect(nextSyncDue({ ...record, testRowsDue: due }, testedAt)).toBe(testedAt + TEST_ROWS_FIRST_LOOK_MS);
    // After a look: the next, while rows are still waiting; none once they are found or the looks run out.
    const looked = testedAt + TEST_ROWS_FIRST_LOOK_MS;
    expect(nextTestRowsLook(due, true, looked)).toEqual({ at: new Date(looked + TEST_ROWS_LOOKS_EVERY_MS).toISOString(), left: TEST_ROWS_LOOKS - 1 });
    expect(nextTestRowsLook(due, false, looked)).toBeUndefined();
    expect(nextTestRowsLook({ ...due, left: 1 }, true, looked)).toBeUndefined();

    // A test whose rows were late, with background work on: the provider is due again soon; a sync that finds them stops looking.
    const w = await seeded({ background: true });
    w.panels.failNext({ upstreamId: 'lumen-api', method: 'POST', path: /^\/v1\//, as: 'charged_no_reply', applied: true, appearAfterMs: 60_000 });
    await test(w, 'speed_test', 'lumen-api', quick('default', 'deepseek-v4-pro'));
    const after = (await w.service.store.getProvider('lumen-api'))!;
    expect(after.testRowsDue).toEqual({ at: new Date(w.clock.now + TEST_ROWS_FIRST_LOOK_MS).toISOString(), left: TEST_ROWS_LOOKS });
    w.clock.now += TEST_ROWS_FIRST_LOOK_MS;
    await w.service.sync('lumen-api', w.clock.now);
    expect((await w.service.store.getProvider('lumen-api'))!.testRowsDue).toBeUndefined();
  });

  it('takes its request count from Settings: 1 to 10, kept when an older page saves without it', () => {
    expect(settingsInputSchema.shape.quickTestRequests.safeParse(0).success).toBe(false);
    expect(settingsInputSchema.shape.quickTestRequests.safeParse(11).success).toBe(false);
    expect(settingsInputSchema.shape.quickTestRequests.safeParse(5).success).toBe(true);
    expect(modelTestApplyInputSchema.safeParse({ group: 'default', model: 'x', maxSpendUsd: 0.5 }).success).toBe(false);
  });
});

describe('cache prices in a price test', () => {
  it('adds a pair sharing one long prompt to a model whose cache price is not known, and finds it from the rows (Sub2API)', async () => {
    const w = await seeded();
    const plan = await w.service.probePlan('harbor-relay');
    expect(plan.candidates.find(candidate => candidate.group === 'codex' && candidate.model === 'gpt-6-luna')?.cacheable).toBe(true);
    // A model whose cache price is listed already is not offered one.
    expect(plan.candidates.find(candidate => candidate.group === 'default' && candidate.model === 'claude-sonnet-5-5')?.cacheable).toBeUndefined();
    const input = { items: [{ group: 'codex', model: 'gpt-6-luna' }], maxSpendUsd: 0.5, requestsPerModel: 2, cache: true };
    const built = await w.service.planTests('harbor-relay', 'price_test', input, w.clock.now);
    const sent = built.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []);
    expect(sent.map(request => Boolean(request.cached))).toEqual([false, false, true, true]);
    const pairCost = sent.filter(request => request.cached).reduce((sum, request) => sum + request.estimateUsd, 0);
    expect(plan.candidates.find(candidate => candidate.group === 'codex' && candidate.model === 'gpt-6-luna')?.cacheEstimateUsd).toBeCloseTo(pairCost, 8);
    const { result } = await test(w, 'price_test', 'harbor-relay', input);
    const item = (result as unknown as ProbeResult).items[0]!;
    // luna's base cache read is $0.01 per 1M, in a ×0.25 group: what the pair's rows show, in USD.
    expect(item.cache).toMatch(/^Cache read \$0\.000\d+ per 1M tokens$/);
    // Without the tick, no pair.
    const plain = await w.service.planTests('harbor-relay', 'price_test', { ...input, cache: false }, w.clock.now);
    expect(plain.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []).some(request => request.cached)).toBe(false);
  });

  it('offers no pair where the panel’s rows show only a total (One API), and says so', async () => {
    const w = await seeded();
    const plan = await w.service.probePlan('orbit-gate');
    expect(plan.candidates.some(candidate => candidate.cacheable)).toBe(false);
    const first = plan.candidates.find(candidate => !candidate.skip)!;
    const built = await w.service.planTests('orbit-gate', 'price_test', { items: [{ group: first.group, model: first.model }], maxSpendUsd: 0.5, cache: true }, w.clock.now);
    expect(built.plan.warnings.some(warning => warning.startsWith('None of these models has a cache price a test can find'))).toBe(true);
  });
});

describe('cache figures and first tokens in replies', () => {
  it('reads cached tokens from Claude, OpenAI and DeepSeek usage', () => {
    expect(cacheTokensOf({ input_tokens: 8, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 0 })).toEqual({ read: 4_000, write: 0 });
    expect(cacheTokensOf({ prompt_tokens: 4_100, prompt_tokens_details: { cached_tokens: 3_968 } })).toEqual({ read: 3_968 });
    expect(cacheTokensOf({ input_tokens: 4_100, input_tokens_details: { cached_tokens: 1_024 } })).toEqual({ read: 1_024 });
    expect(cacheTokensOf({ prompt_tokens: 4_100, prompt_cache_hit_tokens: 4_032 })).toEqual({ read: 4_032 });
    expect(cacheTokensOf({ prompt_tokens: 10 })).toEqual({});
  });

  it('a stream’s cache figures are read with its tokens', () => {
    const claude = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":8,"cache_read_input_tokens":4500,"cache_creation_input_tokens":0,"output_tokens":1}}}\n\n'
      + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n'
      + 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":120}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
    expect(readStream(claude)).toMatchObject({ input: 8, output: 120, cacheRead: 4_500, cacheWrite: 0, complete: true });
    const chat = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":4508,"completion_tokens":120,"prompt_tokens_details":{"cached_tokens":4480}}}\n\ndata: [DONE]\n\n';
    expect(readStream(chat)).toMatchObject({ input: 4_508, output: 120, cacheRead: 4_480 });
  });

  it('finds the first token, not the role chunk or an empty delta', () => {
    expect(hasFirstToken('data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n')).toBe(false);
    expect(hasFirstToken('data: {"choices":[{"delta":{"content":"Hi"}}]}')).toBe(true);
    expect(hasFirstToken('data: {"choices":[{"delta":{"reasoning_content":"Let"}}]}')).toBe(true);
    expect(hasFirstToken('event: message_start\ndata: {"type":"message_start"}\n\n')).toBe(false);
    expect(hasFirstToken('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Hm"}}')).toBe(true);
  });

  it('marks a cached Claude-format prompt for the cache, and leaves an OpenAI-style one plain', () => {
    const request = { group: 'default', model: 'm', maxTokens: 120, stream: true, estimateUsd: 0.01, inputTokens: CACHE_PROMPT_TOKENS, cached: true as const };
    const claude = testBody({ ...request, api: 'messages' }, 'tag') as { messages: Array<{ content: Array<{ type: string; cache_control: unknown }> }> };
    expect(claude.messages[0]!.content[0]).toMatchObject({ type: 'text', cache_control: { type: 'ephemeral' } });
    const chat = testBody({ ...request, api: 'chat_completions' }, 'tag') as { messages: Array<{ content: unknown }> };
    expect(typeof chat.messages[0]!.content).toBe('string');
  });

  it('keeps a test row among the prices only where it shows each part’s cost', () => {
    const row = { id: 'r', upstreamId: 'u', at: '', group: 'g', model: 'm', inputTokens: 8, outputTokens: 120, cacheReadTokens: 4_500, cacheWriteTokens: 0, chargedQuotaUsd: 0.01 } as UsageLog;
    expect(showsParts(row)).toBe(false);
    expect(showsParts({ ...row, ratios: { group: 1, model: 2 } })).toBe(true);
    expect(showsParts({ ...row, ratios: { group: 1, model: 2 }, ratiosRounded: true })).toBe(false);
  });
});

describe('price tests send their requests side by side (13 Dec 2026)', () => {
  /** A wire that counts the keyed requests in flight: the most at once, and each request's start and end in order. */
  const counting = () => {
    const track = { now: 0, most: 0, events: [] as string[] };
    const wire = (inner: PanelWire): PanelWire => ({
      ...inner,
      withKey: async input => {
        track.now += 1; track.most = Math.max(track.most, track.now);
        const body = input.body as { messages?: Array<{ content: unknown }> } | undefined;
        const first = JSON.stringify(body?.messages?.[0]?.content ?? '').slice(0, 60);
        track.events.push(`start ${first}`);
        try { return await inner.withKey(input); } finally { track.now -= 1; track.events.push(`end ${first}`); }
      },
    });
    return { track, wire };
  };

  /** Each event's key step and request position, from the prompt's tag ("Test <change>-<step>-<position + 1>."). */
  const tagged = (events: string[]) => events.map(event => {
    const [, kind, step, index] = /^(start|end) "Test [^-]+-(\d+)-(\d+)\./.exec(event) ?? [];
    return { kind, step: Number(step), index: Number(index) - 1 };
  });
  const sameModel = [{ group: 'vip', model: 'glm-5.3-flash' }, { group: 'vip', model: 'minimax-m3' }];

  /** Four token-priced models of orbit-gate's vip group. */
  const fourModels = async (w: World) => (await w.service.testContext('orbit-gate', w.clock.now)).candidates.filter(item => item.group === 'vip' && item.api).slice(0, 4).map(({ group, model }) => ({ group, model }));

  it('sends the key’s first request alone, then each model’s first, then the rest, up to PARALLEL_TEST_REQUESTS at a time, and plans the time that takes', async () => {
    const w = await seeded();
    const { track, wire } = counting();
    const items = await fourModels(w);
    expect(items).toHaveLength(4);
    const { steps, built } = await test(w, 'price_test', 'orbit-gate', { items, maxSpendUsd: 0.5, requestsPerModel: 6 }, { wire });
    expect(steps[2]!.note).toBe('Sent 24 of 24 requests; 24 answered.');
    // After the first: the first model's other five and the other three models' firsts, eight at once.
    expect(track.most).toBe(PARALLEL_TEST_REQUESTS);
    // The first ends before any other starts.
    expect(track.events[1]).toMatch(/^end /);
    // The other models' firsts (positions 6, 12 and 18) start before the first model's other requests.
    const starts = tagged(track.events).filter(event => event.kind === 'start').map(event => event.index);
    expect(starts.slice(0, 5)).toEqual([0, 6, 12, 18, 1]);
    expect(built.plan.steps.find(step => step.text.startsWith('Send '))?.text).toContain(`up to ${PARALLEL_TEST_REQUESTS} at a time`);
  });

  it('sends a provider group’s requests while the next group’s key is made and its requests sent, and still makes the keys one by one', async () => {
    const w = await seeded({ firstByteMs: () => 300, tokensPerSec: 60 });
    const { track, wire } = counting();
    const items = [{ group: 'default', model: 'claude-sonnet-5-5' }, { group: 'codex', model: 'gpt-6-luna' }];
    const { steps, built } = await test(w, 'price_test', 'harbor-relay', { items, maxSpendUsd: 0.5, requestsPerModel: 3 }, { wire });
    expect(steps.map(step => `${step.op.kind} ${step.state}`)).toEqual([
      'provider.createKey done', 'provider.checkKey done', 'provider.sendTests done',
      'provider.createKey done', 'provider.checkKey done', 'provider.sendTests done',
      'provider.readTestLogs done', 'provider.deleteKey done', 'provider.deleteKey done',
    ]);
    expect(built.ops.filter(op => op.kind === 'provider.sendTests').every(op => op.together)).toBe(true);
    // The second group's first request starts before the first group's first ends.
    const events = tagged(track.events);
    const at = (kind: string, step: number, index: number) => events.findIndex(event => event.kind === kind && event.step === step && event.index === index);
    expect(at('start', 3, 0)).toBeGreaterThan(-1);
    expect(at('start', 3, 0)).toBeLessThan(at('end', 0, 0));
    // Each key's cap is its share of the run's limit (in the panel's balance unit): together they stay within it.
    const usdPerRaw = (await w.service.detail('harbor-relay')).upstream.usdPerRawUnit;
    const caps = sentTo(w, '/api/v1/keys').filter(request => request.method === 'POST').map(request => (request.body as { quota: number }).quota * usdPerRaw);
    expect(caps).toHaveLength(2);
    expect(caps.every(cap => cap > 0)).toBe(true);
    expect(caps.reduce((sum, cap) => sum + cap, 0)).toBeLessThanOrEqual(0.5 + 1e-9);
    // Within the run's time: both groups took about as long as one.
    expect(steps[5]!.note).toBe('Sent 3 of 3 requests; 3 answered.');
  });

  it('a 429 while several are in flight sends that request again, with fewer at once from then on', async () => {
    const w = await seeded();
    const { track, wire: count } = counting();
    let refused = 0, mostAfter = 0;
    const limited = (inner: PanelWire): PanelWire => {
      const counted = count(inner);
      return {
        ...counted,
        withKey: async input => {
          if (refused) mostAfter = Math.max(mostAfter, track.now + 1);
          if (!refused && track.now >= 1) { refused += 1; return { status: 429, headers: {}, body: { error: { message: 'Too many requests at once' } } }; }
          return counted.withKey(input);
        },
      };
    };
    const { steps, result } = await test(w, 'price_test', 'orbit-gate', { items: sameModel, maxSpendUsd: 0.5, requestsPerModel: 6 }, { wire: limited });
    expect(refused).toBe(1);
    // Every request answered, the refused one counted once; six were in flight, so five at a time from then on.
    expect(steps[2]!.note).toBe('Sent 12 of 12 requests; 12 answered. The panel refused requests sent at once (HTTP 429), so the rest went 5 at a time.');
    expect((result as unknown as ProbeResult).items.map(item => item.requests)).toEqual([6, 6]);
    expect(mostAfter).toBeLessThanOrEqual(PARALLEL_TEST_REQUESTS);
  });

  it('a quick test (the Test button) sends its first request alone, writing the cache, then the rest together', async () => {
    const w = await seeded({ firstByteMs: () => 300, tokensPerSec: 60 });
    const { revision, ...values } = await w.service.store.readSettings();
    await w.service.store.saveSettings({ ...values, quickTestRequests: 5 }, revision);
    const { track, wire } = counting();
    const { result, built } = await test(w, 'speed_test', 'harbor-relay', { group: 'default', model: 'claude-sonnet-5-5', maxSpendUsd: 0.5, test: 'model' } as ModelTestRunInput, { wire });
    expect(track.events[1]).toMatch(/^end /);
    expect(track.most).toBe(4);
    const reply = result as unknown as ModelTestResult;
    // Timed as before: each request its own first token and end.
    expect(reply.test).toMatchObject({ requests: 5, answered: 5, ttftMs: 300, latencyMs: 2_300, tokensPerSec: 60 });
    expect(reply.test.cache.state).toBe('hit');
    expect(built.plan.steps.find(step => step.text.startsWith('Send '))?.text).toContain('measure speed and cache as the Test button does, each model’s sharing one prompt of about');
    // About the time it takes: its price requests, then the speed requests' first, then the others at once.
    expect(built.plan.aboutSeconds).toBeLessThan(30);
  });

  it('knows a refusal for too many at once by its status, or by its words on another status (13 Dec 2026)', () => {
    expect(tooManyAtOnce(429, '')).toBe(true);
    expect(tooManyAtOnce(503, 'Concurrency limit exceeded for user, please retry later')).toBe(true);
    expect(tooManyAtOnce(500, 'Too many concurrent requests')).toBe(true);
    expect(tooManyAtOnce(403, '当前令牌并发数已达上限')).toBe(true);
    expect(tooManyAtOnce(400, '请求过于频繁，请稍后再试')).toBe(true);
    expect(tooManyAtOnce(502, '', 'concurrency_limit_exceeded')).toBe(true);
    // A provider that is only busy or has no account free: one at a time would not help.
    expect(tooManyAtOnce(529, 'Overloaded')).toBe(false);
    expect(tooManyAtOnce(503, 'No available accounts')).toBe(false);
    expect(tooManyAtOnce(503, '当前分组上游负载已饱和，请稍后再试')).toBe(false);
    expect(tooManyAtOnce(402, 'Insufficient balance')).toBe(false);
    expect(tooManyAtOnce(200, 'concurrency')).toBe(false);
  });

  it('a concurrency limit answered with another status (503 “Concurrency limit exceeded”) is treated as a 429: sent again, with fewer at once', async () => {
    const w = await seeded();
    const { track, wire: count } = counting();
    let refused = 0;
    const limited = (inner: PanelWire): PanelWire => {
      const counted = count(inner);
      return {
        ...counted,
        withKey: async input => {
          if (!refused && track.now >= 1) { refused += 1; return { status: 503, headers: {}, body: { error: { message: 'Concurrency limit exceeded for user, please retry later', type: 'concurrency_limit' } } }; }
          return counted.withKey(input);
        },
      };
    };
    const { steps, result } = await test(w, 'price_test', 'orbit-gate', { items: sameModel, maxSpendUsd: 0.5, requestsPerModel: 6 }, { wire: limited });
    expect(refused).toBe(1);
    expect(steps[2]!.note).toBe('Sent 12 of 12 requests; 12 answered. The panel refused requests sent at once (HTTP 503), so the rest went 5 at a time.');
    // The model was not given up on: both answered every request.
    expect((result as unknown as ProbeResult).items.map(item => [item.requests, item.ok])).toEqual([[6, true], [6, true]]);
    expect(track.most).toBeLessThanOrEqual(PARALLEL_TEST_REQUESTS);
  });

  it('a 503 that is not about requests at once still skips that model’s other requests, as before', async () => {
    const w = await seeded();
    const { track, wire: count } = counting();
    let refused = 0;
    const busy = (inner: PanelWire): PanelWire => {
      const counted = count(inner);
      return {
        ...counted,
        withKey: async input => {
          if (!refused && track.now >= 1) { refused += 1; return { status: 503, headers: {}, body: { error: { message: 'No available accounts' } } }; }
          return counted.withKey(input);
        },
      };
    };
    const { steps } = await test(w, 'price_test', 'orbit-gate', { items: sameModel, maxSpendUsd: 0.5, requestsPerModel: 6 }, { wire: busy });
    expect(refused).toBe(1);
    expect(steps[2]!.note).not.toContain('at a time');
  });

  it('learns a panel that takes only 3 at once: every request is answered, and its next tests start at what it took, for a day', async () => {
    const w = await seeded();
    const { track, wire: count } = counting();
    let refused = 0;
    // The panel refuses a request when 3 are in flight already.
    const three = (inner: PanelWire): PanelWire => {
      const counted = count(inner);
      return { ...counted, withKey: async input => track.now >= 3 ? (refused += 1, { status: 429, headers: {}, body: { error: { message: 'Concurrency limit exceeded for user, please retry later' } } }) : counted.withKey(input) };
    };
    const items = await fourModels(w);
    const { steps } = await test(w, 'price_test', 'orbit-gate', { items, maxSpendUsd: 0.5, requestsPerModel: 6 }, { wire: three });
    expect(refused).toBeGreaterThan(0);
    const note = steps[2]!.note!;
    expect(note).toMatch(/^Sent 24 of 24 requests; 24 answered\. The panel refused requests sent at once \(HTTP 429\), so the rest went (one|[23]) at a time\.$/);
    expect(track.most).toBeLessThanOrEqual(3);
    // Kept on the provider: the next plan sends that many at once.
    const learned = (await w.service.store.getProvider('orbit-gate'))!.testAtOnce!;
    expect(learned.value).toBeLessThanOrEqual(3);
    const next = await w.service.planTests('orbit-gate', 'price_test', { items, maxSpendUsd: 0.5 }, w.clock.now);
    expect(next.plan.atOnce).toBe(learned.value);
    expect(next.ops.find(op => op.kind === 'provider.sendTests')).toMatchObject({ atOnce: learned.value });
    // A day later, Settings' number is tried again.
    expect((await w.service.planTests('orbit-gate', 'price_test', { items, maxSpendUsd: 0.5 }, w.clock.now + 25 * 3_600_000)).plan.atOnce).toBe(PARALLEL_TEST_REQUESTS);
  });

  it('sends as many at once as Settings say (1 to MAX_PARALLEL_TEST_REQUESTS)', async () => {
    const w = await seeded();
    expect(settingsInputSchema.shape.testRequestsAtOnce.safeParse(MAX_PARALLEL_TEST_REQUESTS).success).toBe(true);
    expect(settingsInputSchema.shape.testRequestsAtOnce.safeParse(MAX_PARALLEL_TEST_REQUESTS + 1).success).toBe(false);
    expect(settingsInputSchema.shape.testRequestsAtOnce.safeParse(0).success).toBe(false);
    const { revision, ...values } = await w.service.store.readSettings();
    await w.service.store.saveSettings({ ...values, testRequestsAtOnce: 2 }, revision);
    const { track, wire } = counting();
    const { built, steps } = await test(w, 'price_test', 'orbit-gate', { items: await fourModels(w), maxSpendUsd: 0.5, requestsPerModel: 3 }, { wire });
    expect(built.plan.atOnce).toBe(2);
    expect(built.plan.steps.find(step => step.text.startsWith('Send '))?.text).toContain('up to 2 at a time');
    expect(track.most).toBe(2);
    expect(steps[2]!.note).toBe('Sent 12 of 12 requests; 12 answered.');
  });

  it('a model whose request gets no reply has only its own other requests skipped; the other models go on (13 Dec 2026)', async () => {
    const w = await seeded();
    const items = await fourModels(w);
    // The first request (the first model's) gets no reply.
    w.panels.failNext({ upstreamId: 'orbit-gate', method: 'POST', path: '/v1/chat/completions', as: 'no_reply', applied: false });
    const { steps, result } = await test(w, 'price_test', 'orbit-gate', { items, maxSpendUsd: 0.5, requestsPerModel: 3 });
    expect(steps[2]!.note).toBe('Sent 10 of 12 requests; 9 answered.');
    const byModel = (result as unknown as ProbeResult).items;
    expect(byModel.filter(entry => entry.ok)).toHaveLength(3);
    expect(byModel.find(entry => entry.model === items[0]!.model)).toMatchObject({ ok: false });
  });

  it('three requests in a row with no reply stop the group: the panel looks down', async () => {
    const w = await seeded();
    const items = await fourModels(w);
    // The panel stops answering: no request gets a reply.
    for (let count = 0; count < 12; count += 1) w.panels.failNext({ upstreamId: 'orbit-gate', method: 'POST', path: '/v1/chat/completions', as: 'no_reply', applied: false });
    const { steps } = await test(w, 'price_test', 'orbit-gate', { items, maxSpendUsd: 0.5, requestsPerModel: 3 });
    expect(steps[2]!.note).toContain('Stopped: 3 requests in a row got no reply');
    expect(steps[2]!.note).toContain('so this group’s other requests were not sent');
  });

  it('a passing server error (502) is sent once more a little later, and its answer counts', async () => {
    const w = await seeded();
    let failed = 0;
    const flaky = (inner: PanelWire): PanelWire => ({ ...inner, withKey: async input => failed++ ? inner.withKey(input) : { status: 502, headers: {}, body: { error: { message: 'Bad gateway' } } } });
    const start = w.clock.now;
    const { steps, result } = await test(w, 'price_test', 'orbit-gate', { items: [{ group: 'vip', model: 'glm-5.3-flash' }], maxSpendUsd: 0.5, requestsPerModel: 2 }, { wire: flaky });
    expect(steps[2]!.note).toBe('Sent 2 of 2 requests; 2 answered. 1 sent again after a passing error.');
    expect((result as unknown as ProbeResult).items[0]).toMatchObject({ ok: true, requests: 2 });
    expect(w.clock.now - start).toBeGreaterThanOrEqual(2_000);
  });

  it('gives a run whose requests take longer more time, up to 4 minutes, and its window 15 s more', () => {
    expect(maxMsFor(10)).toBe(75_000);
    expect(maxMsFor(150)).toBe(218_000);
    expect(maxMsFor(1_000)).toBe(240_000);
    expect(testWindowOf({ ops: [] })).toBe(90_000);
    expect(testWindowOf({ ops: [{ kind: 'provider.sendTests', upstreamId: 'p', upstreamName: 'P', platform: 'sub2api', key: { step: 0 } as never, name: 'k', mode: 'price', requests: [], maxMs: 218_000 }] })).toBe(233_000);
  });

  it('reads every page of a key’s log rows when its requests are more than a page holds (One API: 10 a page)', async () => {
    const w = await seeded();
    const { steps } = await test(w, 'price_test', 'orbit-gate', { items: await fourModels(w), maxSpendUsd: 0.5, requestsPerModel: 6 });
    expect(steps[2]!.note).toBe('Sent 24 of 24 requests; 24 answered.');
    // 24 rows: pages 0, 1 and 2 of the key's log; one page alone would find 10.
    expect(steps[3]!.note).toBe('Read back 24 of 24 log rows.');
    const pages = new Set(w.panels.requests.filter(request => request.path.startsWith('/api/log/self')).map(request => new URLSearchParams(request.path.split('?')[1]).get('p')));
    expect([...pages].sort()).toEqual(['0', '1', '2']);
  });

  it('a 429 when it was alone stops the key, as before', async () => {
    const w = await seeded();
    const refuse = (inner: PanelWire): PanelWire => ({ ...inner, withKey: async () => ({ status: 429, headers: {}, body: { error: { message: 'Quota used up' } } }) });
    const { steps } = await test(w, 'price_test', 'orbit-gate', { items: [{ group: 'vip', model: 'glm-5.3-flash' }], maxSpendUsd: 0.5, requestsPerModel: 6 }, { wire: refuse });
    expect(steps[2]!.note).toMatch(/^Sent 1 of 6 requests; 0 answered\. Stopped: HTTP 429/);
  });
});

describe('measure speed and cache in Test prices (13 Dec 2026)', () => {
  const input = { items: [{ group: 'codex', model: 'gpt-6-luna' }], maxSpendUsd: 0.5, requestsPerModel: 2, measure: true };

  it('offers it for each model priced by tokens, with what it adds', async () => {
    const w = await seeded();
    const plan = await w.service.probePlan('harbor-relay');
    const luna = plan.candidates.find(candidate => candidate.group === 'codex' && candidate.model === 'gpt-6-luna');
    expect(luna?.measure?.requests).toBe(DEFAULT_QUICK_TEST_REQUESTS);
    expect(luna?.measure?.estimateUsd).toBeGreaterThan(0);
    expect(probePlanInputSchema.safeParse(input).success).toBe(true);
  });

  it('adds the quick test’s requests after the price requests, one prompt of their own, and is part of the hash', async () => {
    const w = await seeded();
    const built = await w.service.planTests('harbor-relay', 'price_test', input, w.clock.now);
    const sent = built.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []);
    expect(sent.map(request => request.quick ? 'quick' : request.cached ? 'pair' : 'price')).toEqual(['price', 'price', 'quick', 'quick', 'quick']);
    expect(sent.filter(request => request.quick).every(request => request.cached && request.inputTokens === CACHE_PROMPT_TOKENS && request.maxTokens === QUICK_MAX_TOKENS && request.askTokens === QUICK_OUTPUT_TOKENS)).toBe(true);
    expect(built.plan.steps.find(step => step.text.startsWith('Send '))?.text).toContain('3 measure speed and cache as the Test button does');
    const plain = await w.service.planTests('harbor-relay', 'price_test', { ...input, measure: false }, w.clock.now);
    expect(plain.plan.hash).not.toBe(built.plan.hash);
    expect(plain.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []).some(request => request.quick)).toBe(false);
  });

  it('fills the model’s speed and cache figures, as the Test button does, from those requests only, and finds its price', async () => {
    // Replies that take time, so there is something to time.
    const w = await seeded({ firstByteMs: () => 300, tokensPerSec: 60 });
    const { result } = await test(w, 'price_test', 'harbor-relay', input);
    const item = (result as unknown as ProbeResult).items[0]!;
    expect(item.ok).toBe(true);
    const kept = (await w.service.detail('harbor-relay')).modelTests ?? [];
    const figures = kept.find(entry => entry.group === 'codex' && entry.model === 'gpt-6-luna');
    expect(figures).toMatchObject({ requests: 3, answered: 3, outputTokens: QUICK_OUTPUT_TOKENS });
    expect(figures!.ttftMs).not.toBeNull();
    expect(figures!.tokensPerSec).not.toBeNull();
    expect(figures!.cache.state).toBe('hit');
    // Its cache pair note stays for the cache pair only: none was asked for.
    expect(item.cache).toBeUndefined();
  });

  it('keeps the older figures when none of its speed and cache requests was answered', async () => {
    const w = await seeded();
    await test(w, 'speed_test', 'harbor-relay', { group: 'codex', model: 'gpt-6-luna', maxSpendUsd: 0.5, test: 'model' });
    const before = (await w.service.detail('harbor-relay')).modelTests?.[0];
    expect(before?.answered).toBeGreaterThan(0);
    // Every request with the long prompt is refused.
    const refuseLong = (inner: PanelWire): PanelWire => ({ ...inner, withKey: async request => JSON.stringify(request.body).length > 5_000 ? { status: 500, headers: {}, body: { error: { message: 'Busy' } } } : inner.withKey(request) });
    await test(w, 'price_test', 'harbor-relay', input, { wire: refuseLong });
    const after = (await w.service.detail('harbor-relay')).modelTests?.find(entry => entry.model === 'gpt-6-luna');
    expect(after?.changeId).toBe(before?.changeId);
  });
});
