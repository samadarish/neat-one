import { PROBE_RUN_LIMITS, type BilledRequest, type BilledTokens, type ChangeStep, type Platform, type ProbeCandidate, type ProbePlanInput, type ProbeRunPlan, type SpeedTestPlanInput, type SpendBudget, type UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { finite, labelLogs, list, newApiLogs, newApiRowKey, oneApiLogs, record, sub2apiUsage, text } from '@kineticrouter/upstream-client';
import { ROUTE_SAMPLES, type Ping } from './latency.js';
import {
  idempotencyKeyFor, isRef, opShape, planHash, refTo, resolveSymbols, scrub, shownName, testKeyNameFor,
  type HandlerRegistry, type Op, type PanelWire, type ProviderCreateKeyOp, type ProviderReadTestLogsOp, type ProviderSendTestsOp, type RunContext, type TestRequest,
} from './ops.js';
import { isNotServedReply } from './not-served.js';
import { keySpentRaw, outcomeOfFailure } from './panel-keys.js';

/**
 * Price tests and the model speed test as changes (design 5.4): their plans
 * and the handlers of `provider.sendTests` and `provider.readTestLogs`. Keys
 * are made, checked and deleted by the panel-keys.ts handlers.
 *
 * - **Plans** are worked out from what is stored (no panel is asked): at
 *   most 3 provider groups and 12 requests a run, and about 60 s; more items
 *   wait for another run. Every request sets `max_tokens`. The cap is the
 *   limit cut to what is left of today's budgets; it, the test keys' quotas
 *   and their expiries are symbols in the hash, so a preview and the plan
 *   rebuilt at apply time hash the same whatever the clock says.
 * - **Ops**, per provider group: a temporary key (`kr-pt-<change id>-<n>`),
 *   its check, its requests one at a time; then one log read for the whole
 *   run; then every key's delete. The log read and the deletes are flagged
 *   `always`: they run even when the run stopped early.
 * - **Runs** (TestRuns): while a run is sent, what it holds of today's
 *   budget, the keys it made, each request sent (with the reply's
 *   X-Client-Request-ID) and the log rows found.
 * - **Requests** go with the temporary key, only to an origin sealed with it,
 *   streamed as real clients send them, each prompt starting with a line of
 *   its own (`testTag`, so no provider cache reuses an earlier test's text).
 *   Each waits at most 20 s for its first byte and 60 s in all, and the
 *   stream is read to its end for its usage.
 *   A key's requests stop when the next estimate would pass its cap, after a
 *   request got no reply (the group is likely not answering), or 75 s after
 *   the run's first request.
 * - **Logs**: the panel's own rows for these requests, read every 3 s for at
 *   most 18 s, before the keys are deleted (a deleted Sub2API key's usage
 *   filter answers 404), whenever a request was sent, answered or not.
 *   Matched by `request_id` (Sub2API: `client:` + the reply header), else by
 *   model, time and tokens. Only real rows are kept (no synthetic rows); a
 *   row that charged nothing on a paid model says nothing about the price.
 *   Each key's own used counter is read too. `wait` and `now` are injected,
 *   so tests run instantly.
 * - **What a run spent** (`measuredSpend`) is only what the panel shows: its
 *   rows, else a key's own counter when it shows the missing charge (a
 *   counter lags as the rows do). A request whose charge neither shows is
 *   "not known yet" (pending): no estimate, key cap or limit is ever counted
 *   (the owner's rule, 5 Dec 2026). test-spend.ts settles it from a later
 *   read of the panel's logs.
 */
export type TestHandlers = Pick<HandlerRegistry, 'provider.sendTests' | 'provider.readTestLogs'>;

/** The API a test request is sent to. */
export type TestApi = TestRequest['api'];
/** One request's size and rough real cost. */
export type TestShape = { inputTokens: number; outputTokens: number; estimateUsd: number };
/** A model a price test may test: a ProbeCandidate with each request's size and cost, and its API (null: not tested this way, `why`). */
export type TestCandidate = ProbeCandidate & { shapes: TestShape[]; api: TestApi | null; why?: string };
/** A model the provider offers in a group, for the speed test: its API and price per 1M tokens (USD), or per request. */
export type TestModel = { group: string; model: string; api: TestApi | null; why?: string; perMillionUsd: { input: number; output: number } | null; perRequestUsd: number | null };

/** What planning a test run needs about one provider, read by the caller (service.ts testContext). */
export type TestRunContext = {
  /** `apiAddresses`: every listed API address, the preferred one first. */
  upstream: { id: string; name: string; platform: Platform; apiAddresses: string[]; marketplace: boolean };
  candidates: TestCandidate[];
  models: TestModel[];
  budget: SpendBudget;
  now: number;
  /** Why no test can run now (never synced, sign-in failing), or null. */
  blocked?: string | null;
  /** The panel balance in real USD, when known. */
  balanceUsd?: number | null;
};

/** A test run worked out: the preview the console shows (with its hash) and the ops the executor sends. */
export type BuiltTestRun = { kind: 'price_test' | 'speed_test'; request: unknown; plan: ProbeRunPlan; ops: Op[] };

/** A test request as sent: its size travels with it, so the prompt can be made at send time. */
export type SizedTestRequest = TestRequest & { inputTokens?: number };

/** Log reads: every 3 s, for at most 18 s (design 5.4). */
export const LOG_READ = { everyMs: 3_000, maxMs: 18_000 } as const;
/** A test request waits this long for its reply's first byte, and this long in all (its stream read to the end). */
export const FIRST_BYTE_MS = 20_000;
export const REQUEST_MS = 60_000;
/**
 * No new test request starts this long after the run's first request, so
 * one slow request (up to REQUEST_MS) still leaves time for the others.
 */
export const TEST_MAX_MS = 75_000;
/** No new step of a test run starts this long after its first (the executor's window); the log read and the deletes still run. */
export const TEST_WINDOW_MS = 90_000;
/** The prompt of a speed test request, in tokens (it asks for one word back). */
const SPEED_INPUT_TOKENS = 20;
/** When nothing prices a request, it is estimated at this much, on purpose high. */
const UNPRICED_REQUEST_USD = 0.01;

const money = (usd: number) => usd >= 0.01 || usd <= 0 ? `$${Math.max(0, usd).toFixed(2)}` : `$${usd.toPrecision(2)}`;
const dedupe = <T extends { group: string; model: string }>(items: T[]) => items.filter((item, index) => items.findIndex(other => other.group === item.group && other.model === item.model) === index);

/** About how long a request takes: its first token in a second or two, then its output at about 60 tokens a second. */
const requestSeconds = (request: TestRequest) => request.maxTokens <= 1 ? 1.5 : 2 + request.maxTokens / 60;

/** The preview's lines for test-run ops. */
function stepsOf(ops: Op[], upstream: { id: string; name: string }, platform: Platform): ChangeStep[] {
  const keyNames = new Map<number, string>();
  const call = (op: Op) => {
    const { method, path } = opShape(op);
    return `${method} ${path.replace(/\{step (\d+)\}/g, (_match, step: string) => `{${keyNames.get(Number(step)) ? 'the temporary key' : `step ${step}`}}`)}`;
  };
  const at = (text: string, note: string, op: Op, position: number): ChangeStep => ({ on: 'provider', where: upstream.name, upstreamId: upstream.id, text, call: call(op), note, position, ...(op.always ? { always: true } : {}) });
  return ops.map((op, position) => {
    switch (op.kind) {
      case 'provider.createKey': {
        keyNames.set(position, op.name);
        const expiry = op.expiry === 'one_day' ? 'expires in one day' : 'expires two hours after it is made';
        return at(`Create a temporary key named ${shownName(op.name)}${op.providerGroup ? ` in its ${op.providerGroup} group` : ''}`,
          `Spending cap: what is left of this test’s cap, in the panel’s units (set when applied); it ${expiry}. ${platform === 'newapi' ? 'Its id and key are read back from the key list by its name. ' : ''}The key is sealed at once and never shown.`, op, position);
      }
      case 'provider.checkKey':
        return at('Check the key has its spending cap and expiry', 'If the panel shows no finite cap or no expiry, no request is sent and the key is deleted.', op, position);
      case 'provider.sendTests': {
        const models = [...new Set(op.requests.map(request => request.model))];
        return at(op.mode === 'speed'
          ? `Send ${op.requests.length} one-token streamed requests for ${models.join(', ')}, timing the first byte`
          : `Send ${op.requests.length} streamed test request${op.requests.length === 1 ? '' : 's'} for ${models.join(', ')}, one at a time`,
        `Each sets max_tokens and waits at most ${FIRST_BYTE_MS / 1000} s for its first byte, ${REQUEST_MS / 1000} s in all. It stops before a request would pass the key’s cap, or ${Math.round(op.maxMs / 1000)} s after the run’s first request.`, op, position);
      }
      case 'provider.readTestLogs':
        return at('Read the panel’s log rows of these requests', `Every ${op.everyMs / 1000} s for at most ${op.maxMs / 1000} s, before the keys are deleted, also when the run stopped early. Only the panel’s own rows and the keys’ own counters count.`, op, position);
      case 'provider.deleteKey':
        return at(`Delete the temporary key ${shownName(op.name)}`, 'Always, even when a step before it failed. A key that cannot be deleted is listed, with Clean up.', op, position);
      default:
        return at(op.kind, '', op, position);
    }
  });
}

/** The ops of one temporary key and its requests, appended to `ops`. Returns the create's position. */
function keyOps(ops: Op[], upstream: TestRunContext['upstream'], nth: number, group: string, purpose: 'price_test' | 'speed_test', mode: 'price' | 'speed', requests: SizedTestRequest[]): number {
  const position = ops.length;
  const name = testKeyNameFor(nth);
  const base = { upstreamId: upstream.id, upstreamName: upstream.name, platform: upstream.platform };
  const create: ProviderCreateKeyOp = {
    kind: 'provider.createKey', ...base, providerGroup: upstream.platform === 'oneapi' ? null : group, name, purpose,
    quota: nth === 1 ? 'cap' : { left: nth }, expiry: upstream.platform === 'sub2api' ? 'one_day' : 'two_hours',
    idempotencyKey: upstream.platform === 'sub2api' ? idempotencyKeyFor(position) : null,
  };
  ops.push(create);
  ops.push({ kind: 'provider.checkKey', ...base, key: refTo(position), name, providerGroup: create.providerGroup, billing: false, capped: true });
  ops.push({ kind: 'provider.sendTests', ...base, key: refTo(position), name, mode, requests, maxMs: TEST_MAX_MS });
  return position;
}

/** The log read and the always-run deletes that end every run. */
function closingOps(ops: Op[], upstream: TestRunContext['upstream'], keys: number[]): void {
  const base = { upstreamId: upstream.id, upstreamName: upstream.name, platform: upstream.platform };
  const named = (position: number) => (ops[position] as ProviderCreateKeyOp).name;
  ops.push({ kind: 'provider.readTestLogs', ...base, keys: keys.map(position => ({ key: refTo(position), name: named(position) })), everyMs: LOG_READ.everyMs, maxMs: LOG_READ.maxMs, always: true });
  for (const position of keys) ops.push({ kind: 'provider.deleteKey', ...base, keyId: refTo(position), name: named(position), always: true });
}

/** What a run may spend: the limit, cut to what is left of today's budgets (rounded down to $0.0001). */
function capOf(context: TestRunContext, maxSpendUsd: number): { capUsd: number; wantUsd: number; warning: string | null } {
  const { limits, providerLeftUsd, globalLeftUsd } = context.budget;
  const wantUsd = Math.min(maxSpendUsd, limits.perTestUsd);
  const capUsd = Math.max(0, Math.floor(Math.min(wantUsd, providerLeftUsd, globalLeftUsd) * 10_000) / 10_000);
  return { capUsd, wantUsd, warning: maxSpendUsd > limits.perTestUsd ? `Settings allow at most ${money(limits.perTestUsd)} a test, so this one may spend ${money(limits.perTestUsd)}.` : null };
}

/** Why a run cannot start, given its first request's estimate and its whole estimate. */
function blockedBy(context: TestRunContext, capUsd: number, firstUsd: number, estimateUsd: number): string | null {
  if (context.blocked) return context.blocked;
  if (capUsd < firstUsd) return `Today’s test budget for ${context.upstream.name} has ${money(Math.min(context.budget.providerLeftUsd, context.budget.globalLeftUsd))} left, not enough for one request.`;
  if (context.balanceUsd !== null && context.balanceUsd !== undefined && estimateUsd > context.balanceUsd) return 'The panel balance is too low for these tests.';
  return null;
}

const marketplaceWarning = (name: string) => `${name} is a marketplace: each request is served by one seller’s channel, so a test shows only what that channel charged.`;

/**
 * POST …/:id/probe/plan, and the plan rebuilt at apply time. Items are
 * taken in order while the run stays within 3 provider groups, 12 requests
 * and about 60 s; the rest are `later`.
 */
export function planProbeRun(context: TestRunContext, input: ProbePlanInput): BuiltTestRun {
  const { upstream } = context;
  const warnings: string[] = [];
  const skipped: ProbeRunPlan['skipped'] = [];
  const later: ProbeRunPlan['later'] = [];
  const chosen: TestCandidate[] = [];
  let requests = 0, seconds = 0;
  const groups = new Set<string>();
  for (const item of dedupe(input.items)) {
    const candidate = context.candidates.find(option => option.group === item.group && option.model === item.model);
    if (!candidate) { skipped.push({ ...item, reason: 'Not offered for testing: its price is known and already checked.' }); continue; }
    if (!candidate.api) { skipped.push({ ...item, reason: candidate.why ?? candidate.skip ?? 'Not tested this way yet.' }); continue; }
    const time = candidate.shapes.reduce((sum, shape) => sum + 2 + shape.outputTokens / 60, 0);
    const fits = (groups.has(candidate.group) || groups.size < PROBE_RUN_LIMITS.groups) && requests + candidate.shapes.length <= PROBE_RUN_LIMITS.requests && seconds + time <= PROBE_RUN_LIMITS.seconds;
    if (!fits) { later.push(item); continue; }
    chosen.push(candidate);
    groups.add(candidate.group);
    requests += candidate.shapes.length;
    seconds += time;
  }
  const ops: Op[] = [];
  const keys: number[] = [];
  for (const [index, group] of [...groups].entries()) {
    const sized: SizedTestRequest[] = chosen.filter(candidate => candidate.group === group).flatMap(candidate => candidate.shapes.map(shape => ({
      group, model: candidate.model, api: candidate.api!, maxTokens: Math.max(1, shape.outputTokens), stream: true, estimateUsd: shape.estimateUsd, inputTokens: shape.inputTokens,
    })));
    keys.push(keyOps(ops, upstream, index + 1, group, 'price_test', 'price', sized));
  }
  if (keys.length) closingOps(ops, upstream, keys);
  const sent = ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []);
  const estimateUsd = sent.reduce((sum, request) => sum + request.estimateUsd, 0);
  const { capUsd, warning } = capOf(context, input.maxSpendUsd);
  if (warning) warnings.push(warning);
  if (later.length) warnings.push(`Testing the first ${chosen.length} of ${chosen.length + later.length}; run again for the rest.`);
  if (upstream.marketplace) warnings.push(marketplaceWarning(upstream.name));
  if (estimateUsd > capUsd && sent.length) warnings.push(`These requests could cost about ${money(estimateUsd)}, above the cap of ${money(capUsd)}: the requests stop before a key would pass it.`);
  const blocked = !chosen.length
    ? (context.blocked ?? (skipped.length ? `Nothing chosen can be tested this way: ${skipped.map(item => `${item.model} in ${item.group} (${item.reason.replace(/\.$/, '')})`).join('; ')}.` : 'Choose at least one model to test.'))
    : blockedBy(context, capUsd, sent[0]?.estimateUsd ?? 0, estimateUsd);
  const request = { upstreamId: upstream.id, items: dedupe(input.items), maxSpendUsd: input.maxSpendUsd };
  // The requests, each key's create, check and delete, and the log read.
  const aboutSeconds = Math.ceil(sent.reduce((sum, item) => sum + requestSeconds(item), 0) + keys.length * 3 + (keys.length ? LOG_READ.everyMs / 1000 : 0));
  return {
    kind: 'price_test', request, ops,
    plan: {
      upstreamId: upstream.id, steps: stepsOf(ops, upstream, upstream.platform), warnings,
      items: chosen.map(candidate => ({ group: candidate.group, model: candidate.model })), later, skipped,
      estimateUsd: Number(estimateUsd.toPrecision(3)), aboutSeconds, capUsd, budget: context.budget, blocked,
      hash: planHash({ kind: 'price_test', request, ops }),
    },
  };
}

/** A request's rough cost for a model with these prices. */
function estimateFor(model: TestModel, inputTokens: number, outputTokens: number): number {
  if (model.perRequestUsd !== null) return model.perRequestUsd;
  if (!model.perMillionUsd) return UNPRICED_REQUEST_USD;
  return (inputTokens * model.perMillionUsd.input + outputTokens * model.perMillionUsd.output) / 1e6;
}

/**
 * POST …/:id/routes/test/plan, and the plan rebuilt at apply time: one
 * temporary key, then for each listed API address 3 streamed requests with
 * `max_tokens: 1`, timed to their first byte; the log read; the delete.
 */
export function planSpeedTest(context: TestRunContext, input: SpeedTestPlanInput): BuiltTestRun {
  const { upstream } = context;
  const warnings: string[] = [];
  const model = context.models.find(item => item.group === input.group && item.model === input.model);
  const ops: Op[] = [];
  let blocked: string | null = null;
  if (!model) blocked = `${input.model} is not offered in ${input.group} on ${upstream.name}.`;
  else if (!model.api) blocked = model.why ?? `${input.model} is not tested this way yet.`;
  else if (!upstream.apiAddresses.length) blocked = `${upstream.name} has no API address to test.`;
  if (model?.api && upstream.apiAddresses.length) {
    const estimateUsd = estimateFor(model, SPEED_INPUT_TOKENS, 1);
    const requests: SizedTestRequest[] = upstream.apiAddresses.flatMap(address => Array.from({ length: ROUTE_SAMPLES.model }, () => ({
      group: input.group, model: input.model, api: model.api!, maxTokens: 1, stream: true, estimateUsd, address, inputTokens: SPEED_INPUT_TOKENS,
    })));
    const key = keyOps(ops, upstream, 1, input.group, 'speed_test', 'speed', requests);
    closingOps(ops, upstream, [key]);
  }
  const sent = ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []);
  const estimateUsd = sent.reduce((sum, request) => sum + request.estimateUsd, 0);
  const { capUsd, warning } = capOf(context, input.maxSpendUsd);
  if (warning) warnings.push(warning);
  if (upstream.marketplace) warnings.push(marketplaceWarning(upstream.name));
  blocked ??= blockedBy(context, capUsd, sent[0]?.estimateUsd ?? 0, estimateUsd);
  const request = { upstreamId: upstream.id, group: input.group, model: input.model, maxSpendUsd: input.maxSpendUsd };
  return {
    kind: 'speed_test', request, ops,
    plan: {
      upstreamId: upstream.id, steps: stepsOf(ops, upstream, upstream.platform), warnings,
      items: model ? [{ group: input.group, model: input.model }] : [], later: [], skipped: [],
      estimateUsd: Number(estimateUsd.toPrecision(3)), aboutSeconds: Math.ceil(sent.reduce((sum, item) => sum + requestSeconds(item), 0) + (ops.length ? 6 : 0)),
      capUsd, budget: context.budget, blocked, hash: planHash({ kind: 'speed_test', request, ops }),
    },
  };
}

// ---------------------------------------------------------------- Runs in progress

/**
 * Whether a test request may have been charged: `yes` (a full reply), `no`
 * (refused before it left, or the panel answered with an error status), or
 * `maybe` (no reply, a reply cut off, or a stream that ended in an error).
 */
export type Billed = 'yes' | 'no' | 'maybe';

/** One test request as sent. `reached`: it left this server (false: refused before sending). */
export type SentTest = {
  group: string; model: string; address: string | null; at: number; reached: boolean;
  status: number | null; ok: boolean; requestId: string | null;
  /** Left out on runs from before streaming: read as `yes` when `ok`, `maybe` when there was no reply, else `no` (billedOf). */
  billed?: Billed;
  inputTokens: number | null; outputTokens: number | null; estimateUsd: number;
  firstByteMs: number | null; message?: string;
  /** A refused request: the code its reply carried (`error.code`, e.g. `model_not_found`). */
  code?: string;
  /** The log row found for it. */
  rowId?: string;
  /** What it was built to: its prompt's size in tokens and its `max_tokens` (left out on runs recorded before they were kept). */
  sizedInputTokens?: number;
  maxTokens?: number;
  /** How its row was found (match): by `request_id`, by its own output tokens, or as the first free row of its model (a guess). */
  rowBy?: 'id' | 'tokens' | 'guess';
  /** The reply showed thinking: how many of its output tokens were thinking, when it said (null: not said). Left out when it showed none. */
  thinkingTokens?: number | null;
};

/** One temporary key of a run, by the position of its create. */
export type TestKey = {
  position: number; group: string; name: string; keyId: string | null;
  /**
   * Its spending cap in real USD, once set (a limit on the panel, never
   * counted as spent); its first request's estimate (the floor of its cap);
   * all its requests' estimates (its share of the run's limit).
   */
  quotaUsd: number | null; firstEstimateUsd: number; plannedUsd: number;
  sent: SentTest[];
  /** What its own used counter says it was charged, in the panel's raw unit, once read. */
  counterRaw: number | null;
  /** The panel's log rows matched to its requests: their ids and what each charged, in the panel's raw unit. */
  rows: Array<{ id: string; raw: number }>;
};

/** A run of price tests or a speed test while it is sent (TestRuns). */
export type TestRun = {
  changeId: string; kind: 'price_test' | 'speed_test';
  upstreamId: string; upstreamName: string; platform: Platform;
  /** What the run may spend (USD), held of today's budget while it runs and split into its keys' caps; and what one raw panel unit really cost. */
  capUsd: number; usdPerRaw: number;
  /** New API and One API raw quota per unit, once read. */
  quotaPerUnit: number;
  marketplace: boolean;
  /** The provider's group names (to label marketplace rows), and One API's account group. */
  groups: string[]; accountGroup: string | null;
  items: Array<{ group: string; model: string }>;
  /** Speed test: the addresses timed. */
  urls: string[];
  keys: Map<number, TestKey>;
  firstSentAt: number | null;
  /** The panel's own rows found for these requests that charged something (test rows), and how many charged nothing. */
  rows: UsageLog[]; zeroRows: number;
};

export type TestRunStart = Pick<TestRun, 'changeId' | 'kind' | 'upstreamId' | 'upstreamName' | 'platform' | 'capUsd' | 'usdPerRaw' | 'marketplace' | 'groups' | 'accountGroup'> & { built: BuiltTestRun };

/** Whether a request may have been charged, also for a request recorded before `billed` existed. */
export const billedOf = (sent: SentTest): Billed => sent.billed ?? (sent.ok ? 'yes' : sent.reached && sent.status === null ? 'maybe' : 'no');

/**
 * The test runs this process is sending, by change id: what the key
 * handlers make each temporary key's cap from, what the test handlers
 * record, and what the service works the charge and the result out from.
 * Process-local, like the executor's own run: a run cut off by a restart has
 * its keys made `leftover` by recovery, and its charge is settled from the
 * panel's logs later (test-spend.ts).
 */
export class TestRuns {
  private readonly runs = new Map<string, TestRun>();

  begin(start: TestRunStart): TestRun {
    const { built, ...rest } = start;
    const keys = new Map<number, TestKey>();
    built.ops.forEach((op, position) => {
      if (op.kind !== 'provider.createKey') return;
      const sends = built.ops.find((other): other is ProviderSendTestsOp => other.kind === 'provider.sendTests' && other.key.step === position);
      keys.set(position, {
        position, group: op.providerGroup ?? sends?.requests[0]?.group ?? '', name: op.name, keyId: null, quotaUsd: null,
        firstEstimateUsd: sends?.requests[0]?.estimateUsd ?? 0, plannedUsd: sends?.requests.reduce((sum, request) => sum + request.estimateUsd, 0) ?? 0,
        sent: [], counterRaw: null, rows: [],
      });
    });
    const run: TestRun = {
      ...rest, quotaPerUnit: 500_000, keys, firstSentAt: null, rows: [], zeroRows: 0,
      items: built.plan.items,
      urls: [...new Set(built.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests.map(request => request.address).filter((url): url is string => Boolean(url)) : []))],
    };
    this.runs.set(start.changeId, run);
    return run;
  }

  get(changeId: string): TestRun | undefined { return this.runs.get(changeId); }

  /**
   * Why no new step of a run may start at `now` (the executor's stopWhen):
   * TEST_MAX_MS passed since its first request, so no more keys are made
   * (each would be deleted again with nothing sent). Its log read and
   * deletes still run. Null while it may go on.
   */
  timeUp(changeId: string, now: number): string | null {
    const first = this.runs.get(changeId)?.firstSentAt ?? null;
    return first !== null && now - first >= TEST_MAX_MS ? `${Math.round(TEST_MAX_MS / 1000)} s passed since the first test request, so the rest was not sent. Run the test again for it.` : null;
  }

  /** Takes the run out (when its result is worked out, or it never started). */
  end(changeId: string): TestRun | undefined {
    const run = this.runs.get(changeId);
    this.runs.delete(changeId);
    return run;
  }

  /**
   * The spending cap of the key made at `position`: its share of what is
   * left of the run's limit, so the caps of all its keys together never pass
   * that limit (a hard limit on the panel; caps are never counted as spent).
   * What is left is the limit minus each earlier key's whole cap, or its
   * counter or its requests' estimates when they say more (a counter read
   * right after the requests can lag behind them: Sub2API bills on a worker
   * after the reply). Its share is what is left in proportion to its
   * requests' estimates among it and the keys after it, so the first key
   * never takes the whole limit; at least its first request's estimate while
   * that much is left. `floorUsd`: that first estimate.
   */
  async left(changeId: string, position: number, spentRaw: (keyId: string) => Promise<number | null>): Promise<{ leftUsd: number; floorUsd: number; usdPerRaw: number } | null> {
    const run = this.runs.get(changeId);
    const key = run?.keys.get(position);
    if (!run || !key) return null;
    let committed = 0;
    for (const earlier of run.keys.values()) {
      if (earlier.position >= position) continue;
      // Refused before its create was sent: it can spend nothing.
      if (earlier.keyId === null && earlier.quotaUsd === null) continue;
      const estimated = earlier.sent.reduce((sum, sent) => sum + (sent.reached ? sent.estimateUsd : 0), 0);
      const counted = earlier.keyId === null ? null : await spentRaw(earlier.keyId);
      if (counted !== null) earlier.counterRaw = counted;
      committed += Math.max(earlier.quotaUsd ?? run.capUsd, counted === null ? 0 : counted * run.usdPerRaw, estimated);
    }
    const remaining = Math.max(0, run.capUsd - committed);
    const ahead = [...run.keys.values()].filter(item => item.position >= position);
    const planned = ahead.reduce((sum, item) => sum + item.plannedUsd, 0);
    const share = planned > 0 ? remaining * key.plannedUsd / planned : remaining / ahead.length;
    return { leftUsd: Math.min(remaining, Math.max(share, key.firstEstimateUsd)), floorUsd: key.firstEstimateUsd, usdPerRaw: run.usdPerRaw };
  }

  /** The cap a key is created with, in real USD. */
  quotaSet(changeId: string, position: number, usd: number): void {
    const key = this.runs.get(changeId)?.keys.get(position);
    if (key) key.quotaUsd = usd;
  }

  /** A key the run made. */
  keyMade(changeId: string, position: number, keyId: string, name: string): void {
    const key = this.runs.get(changeId)?.keys.get(position);
    if (key) Object.assign(key, { keyId, name });
  }
}

/** One key's charge, as the panel shows it. */
export type KeySpend = {
  position: number; name: string; keyId: string | null;
  /** `pending`: some request may have been charged, and neither a row nor the key's counter shows it yet. */
  state: 'known' | 'pending';
  /** In the panel's raw unit: what its rows or its counter show (pending: the rows found so far). */
  raw: number;
  from: 'logs' | 'counter' | 'none';
  /** Its requests that may have been charged (answered, or no reply): how many rows a later read of the logs looks for. */
  billable: number;
  /** A request got no reply, or its reply was cut off. */
  noReply: boolean;
  /** Its spending cap on the panel, in USD: a limit, never counted. */
  capUsd: number | null;
};

/** What a run spent, as the panel shows it, in all and per key. */
export type RunSpend = { state: 'known' | 'pending'; usd: number; raw: number; from: Array<'logs' | 'counter'>; keys: KeySpend[] };

const round8 = (value: number) => Number(value.toFixed(8));

/** Whether a key's counter shows more than its rows, beyond rounding (a counter kept to 8 decimals, rows summed). */
const beyondRows = (counterRaw: number, logged: number) => counterRaw > logged + Math.max(1e-8, logged * 1e-6);

/**
 * One key's charge (design 5.4; the owner's rule of 5 Dec 2026): its log
 * rows when every request that may have been charged has one; else its own
 * used counter, but only when it shows a charge the rows do not and a
 * single request still waits for its row (the difference can then only be
 * that request's charge); else what is shown so far, and the rest is not
 * known yet (pending). A counter read right after the requests lags as
 * their rows do (Sub2API and New API bill both in the same step after the
 * reply), so a counter no higher than the rows says nothing about a request
 * still waiting: that charge stays pending until a later read of the logs
 * lists it. A request the panel refused, or that never left, is not
 * charged. Never an estimate, the key's cap or the run's limit.
 */
export function keySpend(key: TestKey): KeySpend {
  const billable = key.sent.filter(sent => sent.reached && billedOf(sent) !== 'no');
  const logged = key.rows.reduce((sum, row) => sum + row.raw, 0);
  const base = { position: key.position, name: key.name, keyId: key.keyId, billable: billable.length, noReply: billable.some(sent => billedOf(sent) === 'maybe'), capUsd: key.quotaUsd };
  const counted = key.counterRaw !== null && beyondRows(key.counterRaw, logged) ? key.counterRaw : null;
  if (billable.every(sent => sent.rowId)) {
    // Nothing that may have been charged: still, a counter that says otherwise has the last word.
    if (!billable.length && counted !== null) return { ...base, state: 'known', raw: counted, from: 'counter' };
    return { ...base, state: 'known', raw: logged, from: billable.length ? 'logs' : 'none' };
  }
  if (counted !== null && billable.filter(sent => !sent.rowId).length === 1) return { ...base, state: 'known', raw: counted, from: 'counter' };
  // Not known yet: what the counter or the rows show so far.
  if (counted !== null) return { ...base, state: 'pending', raw: counted, from: 'counter' };
  return { ...base, state: 'pending', raw: logged, from: logged > 0 ? 'logs' : 'none' };
}

/** What a run spent: the sum of its keys' charges as the panel shows them; pending while any key's is not known yet. */
export function measuredSpend(run: Pick<TestRun, 'keys' | 'usdPerRaw'>): RunSpend {
  const keys = [...run.keys.values()].map(keySpend);
  const raw = keys.reduce((sum, key) => sum + key.raw, 0);
  return {
    state: keys.some(key => key.state === 'pending') ? 'pending' : 'known',
    raw: round8(raw), usd: round8(raw * run.usdPerRaw),
    from: [...new Set(keys.flatMap(key => key.from === 'none' ? [] : [key.from]))],
    keys,
  };
}

/** The speed test's timings, per address and attempt, as pings for latency.ts testRoutes. */
export function pingsOf(run: TestRun): Map<string, Ping[]> {
  const pings = new Map<string, Ping[]>();
  for (const key of run.keys.values()) {
    for (const sent of key.sent) {
      if (!sent.address) continue;
      const list = pings.get(sent.address) ?? [];
      list.push(sent.ok && sent.firstByteMs !== null ? { ok: true, ms: sent.firstByteMs } : { ok: false, ms: null, error: sent.message ?? 'The request failed' });
      pings.set(sent.address, list);
    }
  }
  return pings;
}

/**
 * One note per item a marketplace's seller channel served (design 5.4):
 * the test only shows what that channel charged.
 */
export function marketplaceNotes(run: TestRun): string[] {
  const notes: string[] = [];
  for (const item of run.items) {
    const multipliers = [...new Set(run.rows.filter(row => row.group === item.group && row.model === item.model).map(row => row.marketplace?.multiplier).filter((value): value is number => typeof value === 'number'))];
    if (!run.marketplace && !multipliers.length) continue;
    const shown = multipliers.length ? ` (${multipliers.map(value => `×${value}`).join(', ')})` : '';
    notes.push(`${run.upstreamName} is a marketplace: ${item.model} in ${item.group} was served by one seller’s channel${shown}. Other channels can charge differently, so this is that channel’s price, not the provider’s.`);
  }
  return notes;
}

/**
 * Input billed above a request's size is flagged only at twice that size and
 * 1,000 tokens more: tokenizers differ, and a panel may add a system prompt
 * of its own, so smaller gaps say nothing (a6api, 6 Dec 2026: 16,044 billed
 * for a request of about 1,200).
 */
const PADDED_INPUT = { times: 2, more: 1_000 } as const;
/**
 * Output billed up to this many tokens above `max_tokens` is not flagged: a
 * relay that turns one API format into another can count the closing stop
 * token or a role token as output, so a reply cut at its limit may be billed
 * a token or two over it. Anything beyond is a reply that did not stop
 * (a6api, 6 Dec 2026: 6,916 billed where 60 were allowed).
 */
const OUTPUT_SLACK = 3;

const tokenCount = (value: number) => Math.round(value).toLocaleString('en-US');

/** What a row is compared with: one request's size, or the largest of its model's requests when which one it belongs to is not certain. */
type Sizes = { sizedInputTokens?: number; maxTokens?: number; thinkingTokens?: number | null; largest?: true };

/**
 * What one test request was billed beyond what it was built to, from its log
 * row; undefined when nothing went over. `UsageLog.inputTokens` leaves cache
 * reads and writes out on every platform (newapi.ts takes them out of
 * `prompt_tokens` except on Claude-format rows, whose `prompt_tokens` already
 * leaves them out; Sub2API logs them apart; One API logs no cache), so the
 * input billed in all adds them back. A thinking model's output counts its
 * thinking, which some vendors do not hold to `max_tokens`: when the reply
 * said how many thinking tokens it had, only the rest is held to the limit;
 * when it showed thinking but not how much, the output is still flagged,
 * marked `thinking`, and never said to have ignored the limit.
 */
function overBilled(sizes: Sizes, row: UsageLog): BilledRequest | undefined {
  const input = row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens;
  const sized = sizes.sizedInputTokens;
  const padded = sized !== undefined && input >= sized * PADDED_INPUT.times && input - sized >= PADDED_INPUT.more;
  const thought = typeof sizes.thinkingTokens === 'number' ? sizes.thinkingTokens : 0;
  const longer = sizes.maxTokens !== undefined && row.outputTokens - thought > sizes.maxTokens + OUTPUT_SLACK;
  if (!padded && !longer) return undefined;
  const channel = row.channel?.id ? `Channel ID ${row.channel.id}` : row.channel?.name;
  return {
    ...(padded ? { input: { billed: input, sized: sized! } } : {}),
    ...(longer ? { output: { billed: row.outputTokens, maxTokens: sizes.maxTokens!, ...(sizes.thinkingTokens === null ? { thinking: true as const } : {}) } } : {}),
    ...(sizes.largest ? { largest: true as const } : {}),
    ...(row.marketplace?.supplierId ? { seller: row.marketplace.supplierId } : {}),
    ...(channel ? { channel } : {}),
  };
}

/**
 * What a matched row is compared with. On New API and One API a row is paired
 * with its request by model, time and output tokens, which can be a guess (a
 * reply with no usage takes the first free row of its model). The pairing is
 * certain when it was made by `request_id`, when every request of the model
 * was built alike (any pairing compares the same sizes), or when it was made
 * on output tokens that no other request of the model could share. Otherwise
 * the row is held to the largest of the model's requests, which is true
 * whichever of them it belongs to; undefined when a request's size was not
 * kept (a run from before).
 */
function sizesFor(sent: SentTest, models: SentTest[]): Sizes | undefined {
  const alike = models.every(other => other.sizedInputTokens === sent.sizedInputTokens && other.maxTokens === sent.maxTokens);
  const ownTokens = sent.rowBy === 'tokens' && sent.outputTokens !== null
    && models.every(other => other === sent || (other.outputTokens !== null && other.outputTokens !== sent.outputTokens));
  if (sent.rowBy === 'id' || alike || ownTokens) return sent;
  if (models.some(other => other.sizedInputTokens === undefined || other.maxTokens === undefined)) return undefined;
  // Which request it belongs to is not known, so neither is how much of it was thinking.
  const thinking = models.some(other => other.thinkingTokens !== undefined);
  return {
    sizedInputTokens: Math.max(...models.map(other => other.sizedInputTokens!)), maxTokens: Math.max(...models.map(other => other.maxTokens!)),
    ...(thinking ? { thinkingTokens: null } : {}), largest: true,
  };
}

/** "16,044 input tokens for a request of about 1,200": the parts of one kind that went over, alike sizes together. */
function overText(parts: Array<{ billed: number; limit: number; largest: boolean }>, kind: 'input' | 'output', single: boolean): string {
  const byLimit = new Map<string, { limit: number; largest: boolean; billed: number[] }>();
  for (const part of parts) {
    const key = `${part.largest}|${part.limit}`;
    const entry = byLimit.get(key) ?? { limit: part.limit, largest: part.largest, billed: [] };
    entry.billed.push(part.billed);
    byLimit.set(key, entry);
  }
  return [...byLimit.values()].map(({ limit, largest, billed }) => {
    const low = Math.min(...billed), high = Math.max(...billed);
    const amount = low === high ? tokenCount(low) : `${tokenCount(low)} to ${tokenCount(high)}`;
    const many = billed.length > 1 ? `${billed.length} requests` : single ? 'the request' : 'a request';
    if (kind === 'input') return largest ? `${amount} input tokens where no request had more than about ${tokenCount(limit)}` : `${amount} input tokens for ${billed.length > 1 ? `${billed.length} requests` : 'a request'} of about ${tokenCount(limit)}`;
    return largest ? `${amount} output tokens where no request allowed more than ${tokenCount(limit)}` : `${amount} output tokens where ${many} allowed ${tokenCount(limit)}`;
  }).join(' and ');
}

/**
 * A tested model's requests whose panel billed far more tokens than they
 * had (asked for on 6 Dec 2026), from the panel's own log rows: input in all
 * at twice the size and 1,000 tokens more, or output past `max_tokens`. One
 * sentence per seller channel (on a marketplace) or for the panel, with the
 * panel's own numbers only; undefined when nothing went over.
 */
export function billedTokens(run: Pick<TestRun, 'keys' | 'rows' | 'marketplace'>, item: { group: string; model: string }): BilledTokens | undefined {
  const flagged: Array<{ by: string; request: BilledRequest }> = [];
  for (const key of run.keys.values()) {
    // The model's requests on this key that may have a row: the ones a row could belong to.
    const models = key.sent.filter(sent => sent.group === item.group && sent.model === item.model && sent.reached && billedOf(sent) !== 'no');
    for (const sent of models) {
      if (!sent.rowId) continue;
      const row = run.rows.find(log => log.id === sent.rowId);
      const sizes = row ? sizesFor(sent, models) : undefined;
      const request = row && sizes ? overBilled(sizes, row) : undefined;
      if (!row || !request) continue;
      const by = !run.marketplace && !row.marketplace ? 'The panel' : `${request.seller ? `Seller ${request.seller}` : 'The seller'}${request.channel ? ` (${request.channel})` : ''}`;
      flagged.push({ by, request });
    }
  }
  if (!flagged.length) return undefined;
  const sentences = [...new Set(flagged.map(entry => entry.by))].map(by => {
    const mine = flagged.filter(entry => entry.by === by).map(entry => entry.request);
    const single = mine.length === 1;
    const input = mine.flatMap(request => request.input ? [{ billed: request.input.billed, limit: request.input.sized, largest: Boolean(request.largest) }] : []);
    const output = mine.flatMap(request => request.output ? [{ billed: request.output.billed, limit: request.output.maxTokens, largest: Boolean(request.largest) }] : []);
    const parts = [input.length ? overText(input, 'input', single) : '', output.length ? overText(output, 'output', single) : ''].filter(Boolean);
    return `${by} billed ${parts.join(', and ')}.`;
  });
  const longer = flagged.filter(entry => entry.request.output && !entry.request.output.thinking).length;
  if (longer) sentences.push(longer === 1 ? 'It did not stop at the length limit.' : 'The replies did not stop at the length limit.');
  if (flagged.some(entry => entry.request.output?.thinking)) sentences.push('This model thinks before it answers, and the length limit may not cover its thinking.');
  return { group: item.group, model: item.model, note: sentences.join(' '), requests: flagged.map(entry => entry.request) };
}

// ---------------------------------------------------------------- Requests

const FILLER = ['river', 'stone', 'cloud', 'maple', 'lantern', 'harbor', 'meadow', 'copper', 'violet', 'ember', 'canyon', 'willow'];

/**
 * The first line of one test request's prompt, different for every request:
 * the change's id, its key's step and the request's place among that key's
 * requests. At the very start, a provider's prefix cache (DeepSeek's is
 * automatic) cannot match an earlier test's prompt, so a test is never
 * billed partly at a cache price, a third price its two shapes could not
 * separate (maticai, 7 Dec 2026). Deterministic: a retried request sends the
 * same text.
 */
export const testTag = (changeId: string, step: number, index: number) => `Test ${changeId}-${step}-${index + 1}.`;

/** About how many tokens a tag takes: ids split into short pieces, so about one token every 3 characters. */
const tagTokens = (tag: string) => Math.ceil(tag.length / 3);

/**
 * A prompt of about `inputTokens` tokens that asks for a single word, or for
 * a set number of short numbered lines sized to `maxTokens` (about 8 tokens
 * a line) and then to stop: a panel that ignores max_tokens still gets a
 * short answer (a6api, 6 Dec 2026, billed 6,916 output tokens for 60).
 * `tag` (testTag), when given, is its first line, counted in the padding so
 * the size stays the same.
 */
export function testPrompt(inputTokens: number, maxTokens: number, tag?: string): string {
  const lines = Math.max(2, Math.round(maxTokens / 8));
  const ask = maxTokens > 20 ? `Write exactly ${lines} numbered lines, each a short sentence using a word from below. Then stop: write nothing after line ${lines}.` : 'Reply with the single word: ok.';
  const words = Math.max(0, Math.min(6_000, Math.round(inputTokens) - 30 - (tag ? tagTokens(tag) : 0)));
  const prompt = words ? `${ask}\n\n${Array.from({ length: words }, (_, index) => FILLER[index % FILLER.length]).join(' ')}` : ask;
  return tag ? `${tag}\n${prompt}` : prompt;
}

/** The body of one test request. Every one sets max_tokens; a streamed chat completion asks for its usage at the end. `tag`: its prompt's first line (testTag). */
export function testBody(request: SizedTestRequest, tag?: string): Record<string, unknown> {
  const messages = [{ role: 'user', content: testPrompt(request.inputTokens ?? SPEED_INPUT_TOKENS, request.maxTokens, tag) }];
  return request.api === 'messages'
    ? { model: request.model, max_tokens: request.maxTokens, messages, stream: request.stream }
    : { model: request.model, max_tokens: request.maxTokens, messages, stream: request.stream, ...(request.stream ? { stream_options: { include_usage: true } } : {}) };
}

/** The tokens a JSON reply says it used. */
function usageOf(body: unknown): { input: number | null; output: number | null } {
  const usage = record(record(body).usage);
  return { input: finite(usage.input_tokens) ?? finite(usage.prompt_tokens) ?? null, output: finite(usage.output_tokens) ?? finite(usage.completion_tokens) ?? null };
}

/** What a streamed reply said: its tokens, whether it reached its end, the words of an error event, and how many events it held. */
/** `thinking`: set only when the reply showed thinking; its token count when the usage gave one, else null. */
export type StreamRead = { input: number | null; output: number | null; complete: boolean; error: string | null; events: number; thinking?: number | null };

/**
 * Reads a streamed reply (server-sent events) to its end: Anthropic
 * `/v1/messages` (usage in `message_start` and `message_delta`, ended by
 * `message_stop`), OpenAI chat completions (usage in the last chunk with
 * `stream_options.include_usage`, ended by `[DONE]`) and the OpenAI
 * responses API (usage in `response.completed`). Later counts replace
 * earlier ones (they are running totals). A stream whose body ended
 * cleanly without its closing event (some relays leave it out) is
 * finished when the reply said it stopped: a `message_delta` with a stop
 * reason, a chunk with a finish reason or the closing usage chunk, and no
 * error event.
 */
export function readStream(body: string): StreamRead {
  const read: StreamRead = { input: null, output: null, complete: false, error: null, events: 0 };
  let stopped = false;
  for (const block of body.split(/\r?\n\r?\n/)) {
    let event = '';
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (!event && !data.length) continue;
    read.events += 1;
    const payload = data.join('\n').trim();
    if (payload === '[DONE]') { read.complete = true; continue; }
    let value: Record<string, unknown>;
    try { value = record(JSON.parse(payload)); } catch { continue; }
    const type = text(value.type) || event;
    if (type === 'message_stop' || type === 'response.completed') read.complete = true;
    if (type === 'error' || type === 'response.failed' || value.error) {
      const error = record(value.error ?? record(value.response).error);
      read.error = text(error.message) || text(value.error) || text(value.message) || 'the stream ended with an error';
    }
    const usage = record(type === 'message_start' ? record(value.message).usage : type.startsWith('response.') ? record(value.response).usage : value.usage);
    read.input = finite(usage.input_tokens) ?? finite(usage.prompt_tokens) ?? read.input;
    read.output = finite(usage.output_tokens) ?? finite(usage.completion_tokens) ?? read.output;
    // Thinking: Anthropic thinking blocks, OpenAI-style reasoning deltas or reasoning items, or a usage that counts reasoning tokens.
    const reasoning = finite(record(usage.completion_tokens_details).reasoning_tokens) ?? finite(record(usage.output_tokens_details).reasoning_tokens);
    const started = record(value.content_block), delta = record(value.delta);
    const showed = /^(redacted_)?thinking$/.test(text(started.type)) || text(delta.type) === 'thinking_delta' || type.startsWith('response.reasoning')
      || (Array.isArray(value.choices) && value.choices.some(choice => { const said = record(record(choice).delta); return Boolean(text(said.reasoning_content) || text(said.reasoning)); }));
    if (reasoning !== undefined && reasoning > 0) read.thinking = reasoning;
    else if (showed && read.thinking === undefined) read.thinking = null;
    const choices = Array.isArray(value.choices) ? value.choices : null;
    if ((type === 'message_delta' && text(record(value.delta).stop_reason)) || type === 'response.incomplete'
      || choices?.some(choice => text(record(choice).finish_reason))
      || (choices?.length === 0 && (finite(usage.completion_tokens) !== undefined || finite(usage.prompt_tokens) !== undefined))) stopped = true;
  }
  if (stopped && !read.error) read.complete = true;
  return read;
}

/** The panel's words for a refused test request, from either error shape: scrubbed of `secrets` first, then cut (design 4.6). */
function replyMessage(body: unknown, secrets: Array<string | null | undefined>): string {
  const value = record(body);
  const said = typeof body === 'string' ? body : text(record(value.error).message) || text(value.message) || text(value.error);
  return said ? scrub(said, secrets) : '';
}

/** The code a refused test request's JSON reply carries (New API and OpenAI style: `error.code`, e.g. `model_not_found`), or null. */
function replyCode(body: unknown): string | null {
  const value = record(body);
  const code = text(record(value.error).code) || text(value.code);
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(code) ? code : null;
}

/** A key as the scrub looks for it: as kept (`sk-…`), and without `sk-` (New API and One API answer with the bare key). */
const keySecrets = (key: string) => [key, key.replace(/^sk-/, '')];

// ---------------------------------------------------------------- Log rows

type RawRow = Record<string, unknown>;

/** The panel's raw rows of one test key. Sub2API's filter needs the key to exist still. */
async function rowsOf(wire: PanelWire, run: TestRun, key: TestKey): Promise<RawRow[]> {
  if (run.platform === 'sub2api') {
    const data = record(await wire.request('GET', `/api/v1/usage?api_key_id=${encodeURIComponent(key.keyId!)}&page=1&page_size=50&sort_by=created_at&sort_order=desc`));
    return list(data.items).map(record);
  }
  const from = Math.floor(Math.min(...key.sent.map(sent => sent.at), run.firstSentAt ?? Date.now()) / 1000) - 60;
  const path = run.platform === 'newapi'
    ? `/api/log/self?type=2&token_name=${encodeURIComponent(key.name)}&start_timestamp=${from}&p=1&page_size=100`
    : `/api/log/self?p=0&type=2&token_name=${encodeURIComponent(key.name)}`;
  const envelope = record(await wire.request('GET', path));
  if (envelope.success !== true) throw new Error(text(envelope.message) || 'The panel refused to show its logs.');
  const data = envelope.data;
  const rows = (Array.isArray(data) ? data : list(record(data).items)).map(record);
  // New API rows name their key's id: rows of another key with the same name are not these.
  return run.platform === 'newapi' ? rows.filter(row => row.token_id === undefined || text(row.token_id) === key.keyId) : rows;
}

const rowTime = (platform: Platform, row: RawRow) => platform === 'sub2api' ? Date.parse(text(row.created_at)) : (finite(row.created_at) ?? 0) * 1000;
const rowOutput = (platform: Platform, row: RawRow) => finite(platform === 'sub2api' ? row.output_tokens : row.completion_tokens);
const rowModel = (platform: Platform, row: RawRow) => text(platform === 'sub2api' ? row.model : row.model_name);
/** A row the same in every poll: One API's have no id; a New API row's `id` can be its position in the reply (a6api), so `newApiRowKey`. */
const rowKey = (platform: Platform, row: RawRow, index: number) => platform === 'oneapi'
  ? `${text(row.created_at)}|${text(row.model_name)}|${text(row.prompt_tokens)}|${text(row.completion_tokens)}|${index}`
  : platform === 'newapi' ? newApiRowKey(row) : text(row.id);

/** A request still waiting for its row: it reached the panel and may have been charged. */
const awaitingRow = (sent: SentTest) => sent.reached && billedOf(sent) !== 'no' && !sent.rowId;

/**
 * Matches a key's requests to its rows: Sub2API by `request_id`, else by
 * model, time and output tokens (a request with no reply has no tokens to
 * compare); each row once. Every row read is the key's own (the read is
 * filtered by it), so a request with no reply takes a row of its model too.
 */
function match(run: TestRun, key: TestKey, rows: RawRow[], taken: Set<string>): Array<{ sent: SentTest; row: RawRow }> {
  const found: Array<{ sent: SentTest; row: RawRow }> = [];
  const free = rows.map((row, index) => ({ row, id: rowKey(run.platform, row, index) })).filter(item => !taken.has(item.id));
  for (const sent of key.sent) {
    if (!awaitingRow(sent)) continue;
    let pick = run.platform === 'sub2api' && sent.requestId ? free.find(item => text(item.row.request_id) === `client:${sent.requestId}`) : undefined;
    let by: SentTest['rowBy'] = 'id';
    if (!pick) {
      pick = free.find(item => rowModel(run.platform, item.row) === sent.model && rowTime(run.platform, item.row) >= sent.at - 5_000
        && (sent.outputTokens === null || rowOutput(run.platform, item.row) === undefined || rowOutput(run.platform, item.row) === sent.outputTokens));
      by = pick && sent.outputTokens !== null && rowOutput(run.platform, pick.row) === sent.outputTokens ? 'tokens' : 'guess';
    }
    if (!pick) continue;
    sent.rowBy = by;
    free.splice(free.indexOf(pick), 1);
    taken.add(pick.id);
    found.push({ sent, row: pick.row });
  }
  return found;
}

/** Raw rows as the dashboard's test logs: the platform's own reading, the tested group, `test: true`. */
function asLogs(run: TestRun, key: TestKey, rows: RawRow[], changeId: string): UsageLog[] {
  let logs: UsageLog[];
  if (run.platform === 'sub2api') logs = sub2apiUsage({ code: 0, data: { items: rows } }, run.upstreamId).map(log => ({ ...log, group: key.group || log.group }));
  else if (run.platform === 'newapi') logs = labelLogs(newApiLogs({ success: true, data: { items: rows } }, run.upstreamId, run.quotaPerUnit), run.groups, key.group || undefined);
  // One API rows have no id: one is made that no other read can repeat.
  else logs = oneApiLogs({ success: true, data: rows }, run.upstreamId, run.accountGroup ?? key.group).map((log, index) => ({ ...log, id: `${run.upstreamId}:test-${changeId}-${key.position}-${index}` }));
  return logs.map(log => ({ ...log, test: true }));
}

// ---------------------------------------------------------------- The handlers

export type TestHandlerOptions = {
  runs: TestRuns;
  /** Keeps the rows found as the provider's test logs (store.mergeLogs(id, 'test', rows)). */
  saveRows(upstreamId: string, rows: UsageLog[]): Promise<void>;
  /** The provider's listed API addresses (the preferred one first) and your Sub2API's origin. */
  originsOf(upstreamId: string): Promise<{ provider: string[]; own: string | null }>;
  /** Tests: how a log read waits, and its clock (ms). Left out: the step's RunContext. */
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  /** How first bytes are timed (ms). Left out: performance.now. */
  clock?: () => number;
};

/** The test-request and log-read handlers. `wait` and `now` default to the RunContext's (real time). */
export function createTestHandlers(options: TestHandlerOptions): TestHandlers {
  const now = (ctx: RunContext) => options.now?.() ?? ctx.now();
  const wait = (ctx: RunContext, ms: number) => options.wait?.(ms) ?? ctx.wait(ms);
  const clock = options.clock ?? (() => performance.now());
  const notRunning = { state: 'failed' as const, message: 'This test is not running on this server any more, so nothing was sent.', notSent: true, definite: true };

  const sendTests = {
    check: async () => 'send' as const,
    async send(op: ProviderSendTestsOp, ctx: RunContext) {
      const run = options.runs.get(ctx.changeId);
      const key = run?.keys.get(op.key.step);
      if (!run || !key) return notRunning;
      const sealed = await ctx.sealedKey(op.key);
      if (!sealed) return { state: 'failed' as const, message: 'The temporary key is no longer kept here, so no request was sent. Clean up deletes it.', notSent: true, definite: true };
      let preferred: string | undefined;
      try { preferred = (await options.originsOf(op.upstreamId)).provider[0]; } catch { preferred = undefined; }
      const wire = ctx.panel(op.upstreamId);
      let stopped: string | null = null;
      /** Models the panel refused in this group, and addresses that did not answer or refused (speed test): their other requests are not sent. */
      const refusedModels = new Set<string>(), silentAddresses = new Set<string>();
      for (const [index, request] of (op.requests as SizedTestRequest[]).entries()) {
        if (ctx.draining()) { stopped = 'the server is restarting'; break; }
        const at = now(ctx);
        if (run.firstSentAt !== null && at - run.firstSentAt >= op.maxMs) { stopped = `${Math.round(op.maxMs / 1000)} s passed since the first request`; break; }
        const spent = key.sent.reduce((sum, sent) => sum + (sent.reached ? sent.estimateUsd : 0), 0);
        if (key.quotaUsd !== null && spent + request.estimateUsd > key.quotaUsd * (1 + 1e-9)) { stopped = 'the next request could pass the key’s cap'; break; }
        const address = request.address ?? preferred;
        if (refusedModels.has(request.model) || (address && silentAddresses.has(address))) continue;
        const sent: SentTest = { group: request.group, model: request.model, address: request.address ?? null, at, reached: false, status: null, ok: false, billed: 'no', requestId: null, inputTokens: null, outputTokens: null, estimateUsd: request.estimateUsd, firstByteMs: null, sizedInputTokens: request.inputTokens ?? SPEED_INPUT_TOKENS, maxTokens: request.maxTokens };
        key.sent.push(sent);
        if (!address) { sent.message = 'The provider has no API address.'; continue; }
        let opened;
        try { opened = ctx.keys.open(sealed, { providerId: op.upstreamId, origin: address }); } catch (error) {
          sent.message = error instanceof Error ? error.message : 'The key could not be opened.';
          continue;
        }
        run.firstSentAt ??= at;
        const started = clock();
        let firstByte: number | null = null;
        try {
          const reply = await wire.withKey({
            url: `${new URL(address).origin}${request.api === 'messages' ? '/v1/messages' : '/v1/chat/completions'}`, origins: opened.origins, key: opened.key, method: 'POST',
            body: testBody(request, testTag(ctx.changeId, op.key.step, index)), headers: request.api === 'messages' ? { 'anthropic-version': '2023-06-01' } : {},
            timeoutMs: REQUEST_MS, firstByteTimeoutMs: FIRST_BYTE_MS,
            onFirstByte: () => { firstByte ??= clock(); },
          });
          const answered = reply.status >= 200 && reply.status < 300;
          // A streamed reply comes as text; a panel that answers with JSON instead is read as such.
          const stream = answered && typeof reply.body === 'string' ? readStream(reply.body) : null;
          const usage = stream ?? usageOf(reply.body);
          const billed: Billed = !answered ? 'no' : stream && !stream.complete ? 'maybe' : 'yes';
          Object.assign(sent, {
            reached: true, status: reply.status, ok: billed === 'yes', billed, requestId: reply.headers['x-client-request-id'] ?? null,
            inputTokens: usage.input, outputTokens: usage.output, firstByteMs: firstByte === null ? null : Math.max(0, Math.round(firstByte - started)),
            ...(stream?.thinking !== undefined ? { thinkingTokens: stream.thinking } : {}),
          });
          if (!answered) {
            const said = replyMessage(reply.body, keySecrets(opened.key));
            sent.message = scrub(`HTTP ${reply.status}${said ? `: ${said}` : ''}`, keySecrets(opened.key));
            const code = replyCode(reply.body);
            if (code) sent.code = code;
            // The key is refused, spent or expired: its other requests would be refused too.
            if (reply.status === 401 || reply.status === 403 || reply.status === 429) { stopped = sent.message; break; }
            // The group does not serve this model (every address would say so), or a price test's request was refused: the model's other requests are not sent.
            // A speed test's other refusal belongs to that address (a CDN's 502, a host that does not route the API): the next address is still timed.
            if (op.mode === 'speed' && !isNotServedReply(reply.status, sent.message, code)) silentAddresses.add(address);
            else refusedModels.add(request.model);
          } else if (billed === 'maybe') {
            const said = stream?.error ? scrub(stream.error, keySecrets(opened.key)) : '';
            sent.message = said ? `The stream ended with an error: ${said}` : stream && !stream.events ? 'The reply was not a stream the dashboard could read.' : 'The reply stopped before it finished.';
          }
        } catch (error) {
          const outcome = outcomeOfFailure(error, keySecrets(opened.key));
          // Refused before it left (an address the key was not sealed for): not sent. Anything else may have reached the panel.
          sent.reached = !(outcome.state === 'failed' && outcome.notSent);
          sent.billed = sent.reached ? 'maybe' : 'no';
          sent.message = outcome.message;
          if (sent.reached) {
            // No reply: the next request would most likely wait as long. A speed test moves on to the next address.
            if (op.mode === 'speed') silentAddresses.add(address);
            else { stopped = `${outcome.message.replace(/[.!]+$/, '')}, so this group’s other requests were not sent`; break; }
          }
        }
      }
      const reached = key.sent.filter(sent => sent.reached).length;
      const answered = key.sent.filter(sent => sent.ok).length;
      const failures = [...new Set(key.sent.filter(sent => !sent.ok && sent.message).map(sent => sent.message!))];
      return {
        state: 'done' as const,
        note: `Sent ${reached} of ${op.requests.length} request${op.requests.length === 1 ? '' : 's'}; ${answered} answered.${stopped ? ` Stopped: ${stopped}.` : ''}`.slice(0, 200),
        ...(failures.length ? { warning: scrub(failures.join(' · ')) } : {}),
      };
    },
    // Never sent again: what the log read finds counts.
    readBack: async () => ({ state: 'done' as const, note: 'Not sent again: the log read counts what was charged.' }),
    inverse: () => [],
  };

  const readTestLogs = {
    check: async () => 'send' as const,
    async send(op: ProviderReadTestLogsOp, ctx: RunContext) {
      const run = options.runs.get(ctx.changeId);
      if (!run) return { state: 'done' as const, note: 'Nothing to read: this test is not running on this server any more.' };
      const wire = ctx.panel(op.upstreamId);
      const keys = op.keys.flatMap(item => {
        const key = run.keys.get(item.key.step);
        if (!key) return [];
        try { key.keyId ??= ctx.resolve(item.key); } catch { /* That key was never made. */ }
        key.name = resolveSymbols(item.name, ctx);
        // Only keys a request was sent with, answered or not (also when the run stopped early).
        return key.keyId && key.sent.some(sent => sent.reached) ? [key] : [];
      });
      if (!keys.length) return { state: 'done' as const, note: 'Nothing to read: no test request reached the panel.' };
      const taken = new Set<string>();
      const found = new Map<number, Array<{ sent: SentTest; row: RawRow }>>();
      const failures: string[] = [];
      const deadline = now(ctx) + op.maxMs;
      const pending = () => keys.some(key => key.sent.some(awaitingRow));
      while (pending()) {
        for (const key of keys) {
          if (!key.sent.some(awaitingRow)) continue;
          try {
            for (const pair of match(run, key, await rowsOf(wire, run, key), taken)) {
              // Marked found at once; its id is made below, with the key's other rows.
              pair.sent.rowId = `found-${taken.size}`;
              found.set(key.position, [...found.get(key.position) ?? [], pair]);
            }
          } catch (error) {
            failures.push(error instanceof Error ? outcomeOfFailure(error).message : 'The panel’s logs could not be read.');
          }
        }
        if (!pending() || now(ctx) + op.everyMs > deadline) break;
        await wait(ctx, op.everyMs);
      }
      // Each key's own used counter, while the key still exists.
      let counters = 0;
      for (const key of keys) {
        const spent = await keySpentRaw(wire, run.platform, key.keyId!, run.quotaPerUnit);
        if (spent !== null) { key.counterRaw = spent; counters += 1; }
      }
      const rows: UsageLog[] = [];
      for (const key of keys) {
        const pairs = found.get(key.position) ?? [];
        const logs = asLogs(run, key, pairs.map(pair => pair.row), ctx.changeId);
        // Each request points at its row; a row the platform's reading could not read leaves its request without one (not known).
        pairs.forEach((pair, index) => { const log = logs[index]; if (log) pair.sent.rowId = log.id; else delete pair.sent.rowId; });
        key.rows = logs.map(log => ({ id: log.id, raw: log.chargedQuotaUsd }));
        // A row that charged nothing says nothing about the price: it is kept out of the prices, and counts as charging nothing.
        for (const log of logs) if (log.chargedQuotaUsd > 0) rows.push(log); else run.zeroRows += 1;
      }
      run.rows.push(...rows);
      if (rows.length) {
        try { await options.saveRows(op.upstreamId, rows); } catch (error) { failures.push(error instanceof Error ? error.message : 'The rows could not be kept.'); }
      }
      const charged = (sent: SentTest) => sent.reached && billedOf(sent) !== 'no';
      const expected = keys.reduce((sum, key) => sum + key.sent.filter(charged).length, 0);
      const matched = keys.reduce((sum, key) => sum + key.sent.filter(sent => charged(sent) && sent.rowId).length, 0);
      const missing = matched < expected;
      // A key's counter fills in a missing row only when it shows that charge (keySpend); else it is not known yet.
      const unknown = keys.some(key => keySpend(key).state === 'pending');
      return {
        state: 'done' as const,
        note: `Read back ${matched} of ${expected} log row${expected === 1 ? '' : 's'}${run.zeroRows ? `; ${run.zeroRows} charged nothing` : ''}.`,
        ...(failures.length ? { warning: scrub([...new Set(failures)].join(' · ')) }
          : missing && !unknown ? { warning: 'Some rows had not arrived in time: the charge counts the keys’ own counters instead.' }
          : missing ? { warning: `Some rows had not arrived in time${counters < keys.length ? ' and a key’s counter could not be read' : ', and the keys’ counters do not show those charges yet'}: they show once the panel’s logs list them.` } : {}),
      };
    },
    // A read: made again.
    readBack(op: ProviderReadTestLogsOp, ctx: RunContext) { return readTestLogs.send(op, ctx); },
    inverse: () => [],
  };

  return { 'provider.sendTests': sendTests, 'provider.readTestLogs': readTestLogs };
}

/** Whether an op's key reference is one this run made (for callers that walk a run's ops). */
export const keyRefOf = (op: Op): number | null => op.kind === 'provider.sendTests' || op.kind === 'provider.checkKey' ? op.key.step : op.kind === 'provider.deleteKey' && isRef(op.keyId) ? op.keyId.step : null;
