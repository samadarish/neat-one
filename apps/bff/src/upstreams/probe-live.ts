import {
  CACHE_PROMPT_TOKENS, DEFAULT_QUICK_TEST_REQUESTS, FIND_GROUPS_PER_RUN, MAX_PARALLEL_TEST_REQUESTS, MAX_QUICK_TEST_REQUESTS, PARALLEL_TEST_REQUESTS, PROBE_RUN_LIMITS,
  type BilledRequest, type BilledTokens, type ChangeStep, type FindableGroup, type ModelTest, type ModelTestPlanInput, type Platform, type ProbeCandidate, type ProbePlanInput, type ProbeRunPlan, type SpeedTestPlanInput, type SpendBudget, type UsageLog,
} from '@kineticrouter/portal-contract/upstreams';
import { finite, labelLogs, list, newApiLogs, newApiRowKey, oneApiLogs, record, sub2apiUsage, text } from '@kineticrouter/upstream-client';
import { ROUTE_SAMPLES, type Ping } from './latency.js';
import {
  idempotencyKeyFor, isRef, opShape, planHash, refTo, resolveSymbols, scrub, shownName, testKeyNameFor,
  type HandlerRegistry, type Op, type PanelWire, type ProviderCreateKeyOp, type ProviderReadTestLogsOp, type ProviderSendTestsOp, type RunContext, type TestRequest,
} from './ops.js';
import { isNotServedReply } from './not-served.js';
import { keySpentRaw, outcomeOfFailure } from './panel-keys.js';
import { modelIdsOf } from './found-models.js';

/**
 * Price tests and the model speed test as changes (design 5.4): their plans
 * and the handlers of `provider.sendTests` and `provider.readTestLogs`. Keys
 * are made, checked and deleted by the panel-keys.ts handlers.
 *
 * - **Plans** are worked out from what is stored (no panel is asked): at
 *   most PROBE_RUN_LIMITS (6 provider groups, 160 requests, about 150 s of
 *   requests sent the context's number at a time: Settings, or fewer for a
 *   panel that refused more lately) and the run's cap; more items wait for
 *   another run. Every request sets `max_tokens`. The cap is the
 *   limit cut to what is left of today's budgets; it, the test keys' quotas
 *   and their expiries are symbols in the hash, so a preview and the plan
 *   rebuilt at apply time hash the same whatever the clock says.
 * - **Ops**, per provider group: a temporary key (`kr-pt-<change id>-<n>`),
 *   its check, its requests (a price test's step marked `together`: the
 *   next group's key is made while they are in flight; a price test's and a
 *   quick test's up to PARALLEL_TEST_REQUESTS at a time over the whole run,
 *   in the order SendGate gives: each key's first alone, then each model's
 *   first, then the rest, a shared prompt's first before the others that
 *   read it; a speed test's one at a time); then one log read for the whole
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
 * - **The Test button** (`planModelTest`, a `speed_test` change with `test:
 *   'model'`; 14 Dec 2026): a price test of its one model with cache and
 *   speed measured (planProbeRun). Its speed-and-cache requests share a
 *   prompt of about CACHE_PROMPT_TOKENS tokens asking for about
 *   QUICK_OUTPUT_TOKENS back, within QUICK_MAX_TOKENS. The first writes the
 *   provider's cache, the rest can read it. Each is timed to its first token
 *   (the first text or thinking in its stream) and to its end; `modelTestOf`
 *   works out the medians, the speed and what the cache did.
 * - **Cache prices** (price tests with `cache`): a pair of requests sharing
 *   one long prompt (`cached`), added for models whose cache price is not
 *   known, where the panel's logs show each part's cost. Every other request
 *   starts with text of its own (`testTag`), so it never hits a cache.
 * - **Measure speed and cache** (price tests with `measure`; 13 Dec 2026):
 *   each model token-priced also gets its quick test's requests (`quick`,
 *   their own shared prompt: the first alone, then the others together); `modelTestOf` works out
 *   its figures from them alone, kept as its newest quick test, so the price
 *   table's Latency, TTFT, Cache and Speed fill as the Test button's do.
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
/** `maxTokens`: the request's limit when it is above the reply it asks for (`outputTokens`, what it is estimated at). */
export type TestShape = { inputTokens: number; outputTokens: number; estimateUsd: number; cached?: true; quick?: true; maxTokens?: number };
/**
 * A model a price test may test: a ProbeCandidate with each request's size and cost, and its API (null: not tested this way, `why`).
 * `shapes`: what Automatic sends (its `requests`); `allShapes`: every size in order, for the owner's own count (`requestsPerModel`).
 */
export type TestCandidate = ProbeCandidate & { shapes: TestShape[]; allShapes?: TestShape[]; api: TestApi | null; why?: string; cacheShapes?: TestShape[]; quickShapes?: TestShape[] };

/** The requests a run sends one model: what it needs, or the owner's own count of the sizes in order (never fewer than there are, when sizes run out). */
const shapesOf = (candidate: TestCandidate, perModel: number | undefined): TestShape[] => {
  if (!perModel) return candidate.shapes;
  const all = candidate.allShapes?.length ? candidate.allShapes : candidate.shapes;
  return all.slice(0, perModel);
};
/** A model the provider offers in a group, for the speed test: its API and price per 1M tokens (USD), or per request. */
export type TestModel = { group: string; model: string; api: TestApi | null; why?: string; perMillionUsd: { input: number; output: number } | null; perRequestUsd: number | null };

/** What planning a test run needs about one provider, read by the caller (service.ts testContext). */
export type TestRunContext = {
  /** `apiAddresses`: every listed API address, the preferred one first. */
  upstream: { id: string; name: string; platform: Platform; apiAddresses: string[]; marketplace: boolean };
  candidates: TestCandidate[];
  models: TestModel[];
  /** Sub2API panels: the groups whose models a run can find by asking the panel (found-models.ts). */
  findable?: FindableGroup[];
  budget: SpendBudget;
  now: number;
  /** Why no test can run now (never synced, sign-in failing), or null. */
  blocked?: string | null;
  /** The panel balance in real USD, when known. */
  balanceUsd?: number | null;
  /** How many requests a quick test sends (Settings). */
  quickRequests?: number;
  /** How many test requests go at once: Settings, or fewer when the panel refused more lately (UpstreamRecord.testAtOnce). */
  atOnce?: number;
};

/** The requests a run sends at once: the context's, within 1 and MAX_PARALLEL_TEST_REQUESTS. */
const atOnceOf = (context: Pick<TestRunContext, 'atOnce'>) => Math.max(1, Math.min(MAX_PARALLEL_TEST_REQUESTS, Math.round(context.atOnce ?? PARALLEL_TEST_REQUESTS)));

/** A quick test as the planner takes it: the plan input, marked as a quick test (routes.ts adds the mark). */
export type ModelTestRunInput = ModelTestPlanInput & { test: 'model' };

/** A test run worked out: the preview the console shows (with its hash) and the ops the executor sends. */
export type BuiltTestRun = { kind: 'price_test' | 'speed_test'; request: unknown; plan: ProbeRunPlan; ops: Op[]; title?: string };

/** A test request as sent: its size travels with it, so the prompt can be made at send time. */
export type SizedTestRequest = TestRequest & { inputTokens?: number };

/** Log reads: every 3 s, for at most 18 s (design 5.4). */
export const LOG_READ = { everyMs: 3_000, maxMs: 18_000 } as const;
/** A test request waits this long for its reply's first byte, and this long in all (its stream read to the end). */
export const FIRST_BYTE_MS = 20_000;
export const REQUEST_MS = 60_000;
/**
 * No new test request starts this long after the run's first request, so
 * one slow request (up to REQUEST_MS) still leaves time for the others: at
 * least TEST_MAX_MS, more for a run whose requests take longer
 * (`maxMsFor`: a quarter more than planned and 30 s), at most
 * LONGEST_TEST_MS.
 */
export const TEST_MAX_MS = 75_000;
export const LONGEST_TEST_MS = 240_000;
export const maxMsFor = (plannedSeconds: number) => Math.min(LONGEST_TEST_MS, Math.max(TEST_MAX_MS, Math.ceil(plannedSeconds * 1.25 + 30) * 1000));
/** No new step of a test run starts this long after its first (the executor's window); the log read and the deletes still run. */
export const TEST_WINDOW_MS = 90_000;
/** A run's window: TEST_WINDOW_MS, or 15 s past its requests' own limit when that is longer. */
export const testWindowOf = (built: Pick<BuiltTestRun, 'ops'>) => Math.max(TEST_WINDOW_MS, ...built.ops.map(op => op.kind === 'provider.sendTests' ? op.maxMs + 15_000 : 0));
/** A request refused with a passing server error (500, 502, 503, 504, 520-524, 529) goes once more this long after. */
export const RETRY_AFTER_MS = 2_000;
const PASSING = new Set([500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);
/** A group's requests stop after this many in a row got no reply: the panel looks down. One alone skips only its model's other requests. */
export const SILENT_IN_A_ROW = 3;
/** A refused request for too many at once is sent again at most this many times, each time with fewer at once. */
const AT_ONCE_RESENDS = 3;
/** The prompt of a speed test request, in tokens (it asks for one word back). */
const SPEED_INPUT_TOKENS = 20;
/** A quick test request asks for about this many output tokens: enough to time the speed after the first token. */
export const QUICK_OUTPUT_TOKENS = 120;
/**
 * The limit a speed-and-cache request sets (it still asks for about
 * QUICK_OUTPUT_TOKENS): a thinking model spends its thinking inside it, and
 * with only QUICK_OUTPUT_TOKENS it had nothing left to answer with, so its
 * speed could not be timed (zzshu's gemini-3.8-flash, 14 Dec 2026: 116 of
 * 120 tokens billed, none of them text).
 */
export const QUICK_MAX_TOKENS = 1_000;
/** A price test's cache pair asks for one word back (its prompt is what is priced). */
export const CACHE_PAIR_OUTPUT = 20;
/**
 * Cache writes cost up to this many times the input price (Claude's
 * 5-minute writes: 1.25×), and a read that missed the cache costs the full
 * input price: estimates use both, so they stay ceilings.
 */
export const CACHE_WRITE_FACTOR = 1.25;
/** When nothing prices a request, it is estimated at this much, on purpose high. */
const UNPRICED_REQUEST_USD = 0.01;
/**
 * The spending cap of a key made only to ask which models its group serves
 * (USD): that ask costs nothing, but a test key always gets a cap above 0
 * (0 would mean unlimited on Sub2API).
 */
export const FIND_KEY_USD = 0.001;
/** About how long finding one group's models takes: its key made and checked, the ask, the key deleted (about 7 s on panshiapi, 9 Dec 2026). */
const FIND_SECONDS = 7;
/** An ask for a group's models waits this long for its reply. */
const MODELS_MS = 20_000;

const money = (usd: number) => usd >= 0.01 || usd <= 0 ? `$${Math.max(0, usd).toFixed(2)}` : `$${usd.toPrecision(2)}`;
const dedupe = <T extends { group: string; model: string }>(items: T[]) => items.filter((item, index) => items.findIndex(other => other.group === item.group && other.model === item.model) === index);

/** About how long a request takes: its first token in a second or two, then its output at about 60 tokens a second. */
/** About how long one request takes: by the reply it asks for (`askTokens`, below its limit on speed-and-cache requests), else its limit. */
const requestSeconds = (request: Pick<TestRequest, 'maxTokens' | 'askTokens'>) => { const tokens = request.askTokens ?? request.maxTokens; return tokens <= 1 ? 1.5 : 2 + tokens / 60; };

type Chained = Pick<TestRequest, 'model' | 'cached' | 'quick'>;
/** Which requests share a prompt: `cached` ones of one model (its cache pair, and apart from it its speed and cache requests); the first of them writes the cache before the others read it. Any other request has a prompt of its own. */
const chainKey = (request: Chained, index: number): string => request.cached ? `${request.model}\u0000${request.quick ? 'quick' : 'pair'}` : `#${index}`;

/**
 * What each of a key's requests waits for before it is sent (positions, all
 * before it): the key's first (it goes alone: a refused key, an empty
 * balance or a group that does not answer shows before the rest go), its
 * model's first (a model the group does not serve is refused once, its other
 * requests never sent), and the first of the prompt it shares (`cached`: the
 * one that writes the cache, before those that read it). Everything else
 * goes side by side (13 Dec 2026).
 */
export function leadsOf(requests: readonly Chained[]): number[][] {
  const firstOfModel = new Map<string, number>(), firstOfPrompt = new Map<string, number>();
  requests.forEach((request, index) => {
    if (!firstOfModel.has(request.model)) firstOfModel.set(request.model, index);
    if (request.cached && !firstOfPrompt.has(chainKey(request, index))) firstOfPrompt.set(chainKey(request, index), index);
  });
  return requests.map((request, index) => [...new Set([0, firstOfModel.get(request.model)!, ...(request.cached ? [firstOfPrompt.get(chainKey(request, index))!] : [])])].filter(lead => lead !== index));
}

/**
 * The order a run's requests get room in (lowest first), over all its keys:
 * each key's first, then each model's first (so every model starts before
 * any model's other requests), then the first of each shared prompt, then
 * the rest; within each, by key and position.
 */
export function ranksOf(requests: readonly Chained[], keyPosition: number): number[] {
  const models = new Set<string>(), prompts = new Set<string>();
  return requests.map((request, index) => {
    const modelFirst = !models.has(request.model);
    models.add(request.model);
    const promptFirst = Boolean(request.cached) && !prompts.has(chainKey(request, index));
    if (request.cached) prompts.add(chainKey(request, index));
    const tier = index === 0 ? 0 : modelFirst ? 1 : promptFirst ? 2 : 3;
    return tier * 1e6 + keyPosition * 1e3 + Math.min(index, 999);
  });
}

/**
 * About how long a run's requests take, sent `parallel` at a time over all
 * its keys (each key's list in `groups`): the longest line of requests that
 * wait for one another (leadsOf), or all of them shared out, whichever is
 * longer.
 */
export function sendSeconds(groups: ReadonlyArray<ReadonlyArray<Chained & Pick<TestRequest, 'maxTokens' | 'askTokens'>>>, parallel = PARALLEL_TEST_REQUESTS): number {
  let total = 0, longest = 0;
  for (const requests of groups) {
    const leads = leadsOf(requests);
    const ends: number[] = [];
    requests.forEach((request, index) => {
      const seconds = requestSeconds(request);
      total += seconds;
      ends[index] = Math.max(0, ...leads[index]!.map(lead => ends[lead] ?? 0)) + seconds;
      longest = Math.max(longest, ends[index]!);
    });
  }
  return Math.max(longest, total / Math.max(1, parallel));
}

/** Words a panel uses for too many requests at once or too fast: a concurrency limit, "并发" (concurrency), "请求过于频繁" (requests too frequent), "限流" (throttled). */
const AT_ONCE = /concurren|too many (?:concurrent |parallel |simultaneous )?(?:requests|connections)|parallel requests?|simultaneous requests?|rate.?limit|并发|过于频繁|太频繁|频率过高|请求过快|限流/i;

/**
 * Whether a refused test request says the panel had too many requests at
 * once (or too fast): any 429, or another refusal whose message or code says
 * so, as some panels answer a concurrency limit with 400, 403 or 5xx
 * (13 Dec 2026, the owner's ask). Not a provider that is only overloaded or
 * has no account free ("overloaded", "no available accounts"): sending one
 * at a time would not help there.
 */
export function tooManyAtOnce(status: number, message: string, code?: string | null): boolean {
  if (status === 429) return true;
  if (status < 400) return false;
  return AT_ONCE.test(message) || (code ? AT_ONCE.test(code) : false);
}

/**
 * A run's requests in flight, shared by all its keys: at most `room` at
 * once. Whenever there is room, the waiting request that is `ready` (the
 * requests it waits for have ended: leadsOf) and ranks lowest (ranksOf) goes
 * next. After a panel's refusal for too many at once, fewer at a time
 * (`narrow`), down to one.
 */
export class SendGate {
  private busy = 0;
  private readonly waiting: Array<{ rank: number; ready: () => boolean; go(): void }> = [];
  /** Whether a panel refused requests for too many at once in this run. */
  narrowed = false;
  constructor(private room: number) {}
  /** How many requests are in flight now, and how many may be. */
  get inFlight(): number { return this.busy; }
  get limit(): number { return this.room; }
  /** A refusal for too many at once with `crowd` in flight: fewer than that from now on (and fewer than before), at least 1. */
  narrow(crowd: number): void { this.room = Math.max(1, Math.min(this.room, crowd) - 1); this.narrowed = true; }
  enter(rank: number, ready: () => boolean = () => true): Promise<void> {
    return new Promise(go => { this.waiting.push({ rank, ready, go }); this.pump(); });
  }
  leave(): void { this.busy -= 1; this.pump(); }
  /** Lets in what can go now: after a request left, or one a waiting request waits for ended. */
  pump(): void {
    while (this.busy < this.room) {
      let best = -1;
      this.waiting.forEach((item, index) => { if (item.ready() && (best < 0 || item.rank < this.waiting[best]!.rank)) best = index; });
      if (best < 0) return;
      const [next] = this.waiting.splice(best, 1);
      this.busy += 1;
      next!.go();
    }
  }
}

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
        if (op.mode === 'models') {
          return at('Ask the panel which models this group serves', 'One GET /v1/models with the temporary key. It calls no model, so nothing is charged. The models it names are kept for this group.', op, position);
        }
        const models = [...new Set(op.requests.map(request => request.model))];
        const cached = op.requests.filter(request => request.cached && !request.quick).length;
        const quick = op.requests.filter(request => request.quick).length;
        const tokens = CACHE_PROMPT_TOKENS.toLocaleString('en-US');
        return at(op.mode === 'speed'
          ? `Send ${op.requests.length} one-token streamed requests for ${models.join(', ')}, timing the first byte`
          : op.mode === 'model'
            ? `Send ${op.requests.length} streamed request${op.requests.length === 1 ? '' : 's'} for ${models.join(', ')}, each the same prompt of about ${tokens} tokens: the first alone, writing the cache${op.requests.length > 1 ? `, then the rest together (up to ${op.atOnce ?? PARALLEL_TEST_REQUESTS} at a time), reading it` : ''}. Each is timed to its first token and its end`
            : `Send ${op.requests.length} streamed test request${op.requests.length === 1 ? '' : 's'} for ${models.join(', ')}, up to ${op.atOnce ?? PARALLEL_TEST_REQUESTS} at a time with the run’s other groups: the first alone, then every model’s first, then the rest${cached ? `; ${cached} of them share a prompt of about ${tokens} tokens in pairs, the first writing the cache and the second reading it, to find cache prices` : ''}${quick ? `; ${quick} measure speed and cache as the Test button does, each model’s sharing one prompt of about ${tokens} tokens: its first alone, then the others together` : ''}`,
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
function keyOps(ops: Op[], upstream: TestRunContext['upstream'], nth: number, group: string, purpose: 'price_test' | 'speed_test', mode: ProviderSendTestsOp['mode'], requests: SizedTestRequest[], options: { together?: boolean; atOnce?: number; maxMs?: number } = {}): number {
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
  // A price run's group sends while the next group's key is made (keys still made one by one, so each key's cap is its share).
  ops.push({
    kind: 'provider.sendTests', ...base, key: refTo(position), name, mode, requests, maxMs: options.maxMs ?? TEST_MAX_MS,
    ...(options.atOnce !== undefined ? { atOnce: options.atOnce } : {}), ...(options.together ? { together: true as const } : {}),
  });
  return position;
}

/** The log read (when a key sends requests) and the always-run deletes that end every run. */
function closingOps(ops: Op[], upstream: TestRunContext['upstream'], keys: number[]): void {
  const base = { upstreamId: upstream.id, upstreamName: upstream.name, platform: upstream.platform };
  const named = (position: number) => (ops[position] as ProviderCreateKeyOp).name;
  const sends = (position: number) => ops.some(op => op.kind === 'provider.sendTests' && op.key.step === position && op.mode !== 'models');
  const logged = keys.filter(sends);
  if (logged.length) ops.push({ kind: 'provider.readTestLogs', ...base, keys: logged.map(position => ({ key: refTo(position), name: named(position) })), everyMs: LOG_READ.everyMs, maxMs: LOG_READ.maxMs, always: true });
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
 * POST …/:id/probe/plan, and the plan rebuilt at apply time. Groups whose
 * models to find come first (each a key that asks the panel, no request),
 * then the items, in order, while the run stays within PROBE_RUN_LIMITS
 * (provider groups, requests, and seconds of requests sent the context's
 * number at once: sendSeconds) and its cap (a model always goes in an empty
 * run); the rest are `findLater` and `later`, for the next runs.
 */
export function planProbeRun(context: TestRunContext, input: ProbePlanInput): BuiltTestRun {
  const { upstream } = context;
  const warnings: string[] = [];
  const skipped: ProbeRunPlan['skipped'] = [];
  const later: ProbeRunPlan['later'] = [];
  const chosen: TestCandidate[] = [];
  let requests = 0, seconds = 0, plannedUsd = 0;
  const groups = new Set<string>();
  /** Each group's requests so far, for how long they take side by side (sendSeconds). */
  const planned = new Map<string, Array<Chained & Pick<TestRequest, 'maxTokens'>>>();
  const atOnce = atOnceOf(context);
  const sendTime = (lists: ReadonlyArray<Array<Chained & Pick<TestRequest, 'maxTokens'>>>) => sendSeconds(lists, atOnce);
  const { capUsd, warning } = capOf(context, input.maxSpendUsd);
  // Finding a group's models: its own key, which asks the panel and sends no request.
  const asked = [...new Set(input.find ?? [])];
  const finding: string[] = [], findLater: string[] = [];
  for (const group of asked) {
    const findable = context.findable?.find(entry => entry.group === group);
    if (!findable) { warnings.push(`${group} is not a group whose models can be found on ${upstream.name}.`); continue; }
    if (findable.skip) { warnings.push(`${group}: ${findable.skip}`); continue; }
    // A run that only finds takes up to FIND_GROUPS_PER_RUN groups (no paid request, so no request limit); one with paid requests keeps to the run limits.
    const most = input.items.length ? PROBE_RUN_LIMITS.groups : FIND_GROUPS_PER_RUN;
    if (groups.size >= most || seconds + FIND_SECONDS > PROBE_RUN_LIMITS.seconds) { findLater.push(group); continue; }
    finding.push(group);
    groups.add(group);
    seconds += FIND_SECONDS;
  }
  for (const item of dedupe(input.items)) {
    const candidate = context.candidates.find(option => option.group === item.group && option.model === item.model);
    if (!candidate) { skipped.push({ ...item, reason: 'Not offered for testing: its price is known and already checked.' }); continue; }
    if (!candidate.api) { skipped.push({ ...item, reason: candidate.why ?? candidate.skip ?? 'Not tested this way yet.' }); continue; }
    // Find cache prices: the model's cache pair after its own sizes, where a test can find them.
    // Measure speed and cache: its quick test's requests, after the rest.
    const shapes = [...shapesOf(candidate, input.requestsPerModel), ...(input.cache && candidate.cacheShapes ? candidate.cacheShapes : []), ...(input.measure && candidate.quickShapes ? candidate.quickShapes : [])];
    const asSent = shapes.map(shape => ({ model: candidate.model, maxTokens: Math.max(1, shape.outputTokens), ...(shape.cached ? { cached: true as const } : {}), ...(shape.quick ? { quick: true as const } : {}) }));
    const before = planned.get(candidate.group) ?? [];
    const time = sendTime([...[...planned.entries()].filter(([group]) => group !== candidate.group).map(([, list]) => list), [...before, ...asSent]]);
    // A group whose models this run finds has a key that only asks: its models wait for another run.
    // One model always fits an empty run: its most requests (MAX_REQUESTS_PER_MODEL, a cache pair and MAX_QUICK_TEST_REQUESTS) are within the run's limits.
    // Within the cap too, so a long list goes in runs that can each afford theirs (the next run gets what is left of the limit).
    const costUsd = shapes.reduce((sum, shape) => sum + shape.estimateUsd, 0);
    const fits = !finding.includes(candidate.group) && (groups.has(candidate.group) || groups.size < PROBE_RUN_LIMITS.groups) && requests + shapes.length <= PROBE_RUN_LIMITS.requests && seconds + time <= PROBE_RUN_LIMITS.seconds
      && (!chosen.length || plannedUsd + costUsd <= capUsd);
    if (!fits) { later.push(item); continue; }
    chosen.push({ ...candidate, shapes });
    groups.add(candidate.group);
    planned.set(candidate.group, [...before, ...asSent]);
    requests += shapes.length;
    plannedUsd += costUsd;
  }
  const maxMs = maxMsFor(seconds + sendTime([...planned.values()]));
  const ops: Op[] = [];
  const keys: number[] = [];
  for (const [index, group] of [...groups].entries()) {
    if (finding.includes(group)) { keys.push(keyOps(ops, upstream, index + 1, group, 'price_test', 'models', [], { together: true, maxMs })); continue; }
    const sized: SizedTestRequest[] = chosen.filter(candidate => candidate.group === group).flatMap(candidate => candidate.shapes.map(shape => ({
      group, model: candidate.model, api: candidate.api!, maxTokens: shape.maxTokens ?? Math.max(1, shape.outputTokens), stream: true, estimateUsd: shape.estimateUsd, inputTokens: shape.inputTokens,
      ...(shape.maxTokens ? { askTokens: shape.outputTokens } : {}),
      ...(shape.cached ? { cached: true as const } : {}), ...(shape.quick ? { quick: true as const } : {}),
    })));
    keys.push(keyOps(ops, upstream, index + 1, group, 'price_test', 'price', sized, { together: true, atOnce, maxMs }));
  }
  if (keys.length) closingOps(ops, upstream, keys);
  const sent = ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []);
  const estimateUsd = sent.reduce((sum, request) => sum + request.estimateUsd, 0);
  if (warning) warnings.push(warning);
  if (later.length) warnings.push(`Testing the first ${chosen.length} of ${chosen.length + later.length}; run again for the rest.`);
  if (findLater.length) warnings.push(`Finding the models of ${finding.length} of ${finding.length + findLater.length} groups; run again for the rest.`);
  if (upstream.marketplace) warnings.push(marketplaceWarning(upstream.name));
  if (input.cache && chosen.length && !chosen.some(candidate => candidate.cacheShapes)) warnings.push('None of these models has a cache price a test can find: either it is known already, or this panel’s logs show only the total each request cost.');
  const unmeasured = input.measure ? chosen.filter(candidate => !candidate.quickShapes).map(candidate => candidate.model) : [];
  if (unmeasured.length) warnings.push(`Speed and cache are not measured for ${unmeasured.length === chosen.length && chosen.length > 1 ? 'these models' : [...new Set(unmeasured)].join(', ')}: ${unmeasured.length === 1 ? 'it is' : 'they are'} charged per call.`);
  if (estimateUsd > capUsd && sent.length) warnings.push(`These requests could cost about ${money(estimateUsd)}, above the cap of ${money(capUsd)}: the requests stop before a key would pass it.`);
  const blocked = !chosen.length && !finding.length
    ? (context.blocked ?? (skipped.length ? `Nothing chosen can be tested this way: ${skipped.map(item => `${item.model} in ${item.group} (${item.reason.replace(/\.$/, '')})`).join('; ')}.` : 'Choose at least one model to test.'))
    // The first key made needs at least its first request's estimate as its cap (a key that only asks: FIND_KEY_USD).
    : blockedBy(context, capUsd, finding.length ? FIND_KEY_USD : sent[0]?.estimateUsd ?? 0, estimateUsd);
  const request = { upstreamId: upstream.id, items: dedupe(input.items), ...(asked.length ? { find: asked } : {}), maxSpendUsd: input.maxSpendUsd, ...(input.requestsPerModel ? { requestsPerModel: input.requestsPerModel } : {}), ...(input.cache ? { cache: true } : {}), ...(input.measure ? { measure: true } : {}) };
  // The requests, each key's create, check and delete, and the log read.
  const logRead = ops.some(op => op.kind === 'provider.readTestLogs');
  const sendingSeconds = sendSeconds(ops.flatMap(op => op.kind === 'provider.sendTests' ? [op.requests] : []), atOnce);
  const aboutSeconds = Math.ceil(sendingSeconds + keys.length * 3 + finding.length + (logRead ? LOG_READ.everyMs / 1000 : 0));
  return {
    kind: 'price_test', request, ops,
    plan: {
      upstreamId: upstream.id, steps: stepsOf(ops, upstream, upstream.platform), warnings,
      items: chosen.map(candidate => ({ group: candidate.group, model: candidate.model })), later, skipped,
      ...(asked.length ? { find: finding, findLater } : {}),
      estimateUsd: Number(estimateUsd.toPrecision(3)), requests: sent.length, aboutSeconds, ...(sent.length ? { atOnce } : {}), capUsd, budget: context.budget, blocked,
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


/**
 * POST …/:id/model-test/plan, and the plan rebuilt at apply time: the Test
 * button at the right of a price row, the same test as Test prices for its
 * one model (14 Dec 2026, asked for by the owner: one test, quicker to
 * reach). Its price requests (as many as Automatic sends), its cache pair
 * where its cache price can be found, and its speed-and-cache requests (the
 * number Settings gives, context `quickRequests`: the first writes the
 * cache, the rest can read it), through one temporary key; the log read,
 * which learns its price; the delete. A `speed_test` change with
 * `test: 'model'`, so its reply is the model's figures with the price
 * test's own result (service.ts modelTestResult).
 */
export function planModelTest(context: TestRunContext, input: ModelTestPlanInput): BuiltTestRun {
  const { upstream } = context;
  const count = Math.max(1, Math.min(MAX_QUICK_TEST_REQUESTS, Math.round(context.quickRequests ?? DEFAULT_QUICK_TEST_REQUESTS)));
  const item = { group: input.group, model: input.model };
  const candidate = context.candidates.find(option => option.group === item.group && option.model === item.model);
  // Its speed-and-cache requests, as many as Settings gives: the first writes the cache, each other reads it.
  const shapes = candidate?.quickShapes;
  const quickShapes = shapes?.length ? Array.from({ length: count }, (_, index) => shapes[Math.min(index, shapes.length - 1)]!) : undefined;
  const sized: TestRunContext = candidate ? { ...context, candidates: context.candidates.map(option => option === candidate ? { ...option, ...(quickShapes ? { quickShapes } : {}) } : option) } : context;
  const built = planProbeRun(sized, { items: [item], maxSpendUsd: input.maxSpendUsd, cache: true, measure: true });
  const sent = built.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests : []);
  const blocked = !candidate ? `${input.model} is not offered in ${input.group} on ${upstream.name}.`
    : !candidate.api ? candidate.why ?? candidate.skip ?? `${input.model} is not tested this way yet.`
    : !upstream.apiAddresses.length ? `${upstream.name} has no API address to test.`
    : built.plan.blocked;
  // A model charged per call has no speed-and-cache requests: its price requests are timed instead.
  const warnings = built.plan.warnings.map(warning => warning.startsWith('Speed and cache are not measured') ? `${input.model} is charged per call: its test requests are timed, and the cache saves nothing.` : warning);
  if (quickShapes && count < 2) warnings.push('One request cannot test the cache: a second one reads what the first wrote. Settings sets how many speed-and-cache requests a test sends.');
  const request = { upstreamId: upstream.id, test: 'model', group: input.group, model: input.model, maxSpendUsd: input.maxSpendUsd, requests: sent.length };
  return {
    ...built, kind: 'speed_test', title: `Quick test of ${input.model} on ${upstream.name}`, request,
    plan: { ...built.plan, warnings, blocked, hash: planHash({ kind: 'speed_test', request, ops: built.ops }) },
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
  /**
   * Quick tests (and cache pairs): ms from sending to the first token (the
   * first text or thinking in its stream) and to the end of the reply, and the
   * cached tokens its usage said it read and wrote (null: it did not say).
   */
  firstTokenMs?: number | null; totalMs?: number | null;
  cacheReadTokens?: number | null; cacheWriteTokens?: number | null;
  /** It shared a long prompt to test the cache (TestRequest `cached`). */
  cached?: true;
  /** One of a price test's speed and cache requests (TestRequest `quick`). */
  quick?: true;
  /** The API format it was sent in (kept for quick tests and cache pairs). */
  api?: TestApi;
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
  /** Why it stopped sending before its last request, in plain words: said on each model it left unsent ("Not sent: …"). */
  stopped?: string;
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
  /** Groups whose models the run asks the panel for, and what it answered: the models it named, or why it could not say. */
  find: string[];
  found: Map<string, { models: string[] } | { error: string }>;
  /** A quick test of one model (planModelTest). */
  test?: 'model';
  /** Its requests in flight over all its keys (SendGate), made by its first sending step. */
  gate?: SendGate;
  /** No new request or step after this long since its first request (its sending steps' `maxMs`). */
  maxMs?: number;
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
      // A key that only asks for its group's models sends nothing: it gets a token cap (FIND_KEY_USD), never 0.
      const asks = sends?.mode === 'models';
      keys.set(position, {
        position, group: op.providerGroup ?? sends?.requests[0]?.group ?? '', name: op.name, keyId: null, quotaUsd: null,
        firstEstimateUsd: asks ? FIND_KEY_USD : sends?.requests[0]?.estimateUsd ?? 0, plannedUsd: asks ? FIND_KEY_USD : sends?.requests.reduce((sum, request) => sum + request.estimateUsd, 0) ?? 0,
        sent: [], counterRaw: null, rows: [],
      });
    });
    const quick = (built.request as { test?: unknown } | null)?.test === 'model';
    const run: TestRun = {
      ...rest, quotaPerUnit: 500_000, keys, firstSentAt: null, rows: [], zeroRows: 0, ...(quick ? { test: 'model' as const } : {}),
      maxMs: Math.max(TEST_MAX_MS, ...built.ops.map(op => op.kind === 'provider.sendTests' ? op.maxMs : 0)),
      items: built.plan.items, find: built.plan.find ?? [], found: new Map(),
      urls: [...new Set(built.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests.map(request => request.address).filter((url): url is string => Boolean(url)) : []))],
    };
    this.runs.set(start.changeId, run);
    return run;
  }

  get(changeId: string): TestRun | undefined { return this.runs.get(changeId); }

  /** How many requests the key made at step `keyStep` has started so far (the one in flight included). */
  sentSoFar(changeId: string, keyStep: number): number | undefined {
    return this.runs.get(changeId)?.keys.get(keyStep)?.sent.length;
  }

  /**
   * Why no new step of a run may start at `now` (the executor's stopWhen):
   * its `maxMs` (TEST_MAX_MS or more) passed since its first request, so no more keys are made
   * (each would be deleted again with nothing sent). Its log read and
   * deletes still run. Null while it may go on.
   */
  timeUp(changeId: string, now: number): string | null {
    const run = this.runs.get(changeId);
    const first = run?.firstSentAt ?? null, maxMs = run?.maxMs ?? TEST_MAX_MS;
    return first !== null && now - first >= maxMs ? `${Math.round(maxMs / 1000)} s passed since the first test request, so the rest was not sent. Run the test again for it.` : null;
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

// ---------------------------------------------------------------- Quick tests

/** Whether a log row shows what each part of its request cost: Sub2API's cost of each part, or New API's exact factors. */
export const showsParts = (log: UsageLog): boolean => Boolean(log.componentCosts) || (log.ratios?.group !== undefined && !log.ratiosRounded);

const median = (values: number[]): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
/** Output tokens a reply needs before its speed says anything. */
const SPEED_MIN_TOKENS = 10;

/**
 * A quick test as it came out (ModelTest), from what its requests recorded
 * and the panel's rows found for them. Times are medians over the requests
 * answered in full. The cache: over the requests after the first answered
 * one (which writes it), the cached tokens read ÷ their prompt tokens; each
 * request's cached tokens are what its reply or its log row says, the
 * larger; its prompt, what its reply says in all (Claude's `input_tokens`
 * leave the cache out, so it is added back), else its row's, else its size.
 */
export function modelTestOf(run: Pick<TestRun, 'keys' | 'rows' | 'items'>, changeId: string, at: string, spentUsd?: number, only: (request: SentTest) => boolean = () => true): ModelTest | undefined {
  const item = run.items[0];
  if (!item) return undefined;
  const sent = [...run.keys.values()].flatMap(key => key.sent).filter(request => request.group === item.group && request.model === item.model && only(request));
  const answered = sent.filter(request => request.ok);
  const rowOf = (request: SentTest) => request.rowId ? run.rows.find(row => row.id === request.rowId) : undefined;
  const known = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isFinite(value);
  const ttftMs = median(answered.map(request => request.firstTokenMs).filter(known));
  const latencyMs = median(answered.map(request => request.totalMs).filter(known));
  const tokensPerSec = median(answered.flatMap(request => known(request.totalMs) && known(request.firstTokenMs) && known(request.outputTokens) && request.outputTokens >= SPEED_MIN_TOKENS && request.totalMs > request.firstTokenMs
    ? [request.outputTokens / ((request.totalMs - request.firstTokenMs) / 1000)] : []));
  const outputTokens = median(answered.map(request => request.outputTokens).filter(known));
  const cached = (request: SentTest, part: 'read' | 'write'): number | null => {
    const said = part === 'read' ? request.cacheReadTokens : request.cacheWriteTokens;
    const row = rowOf(request);
    // A row's 0 says something only where rows show cache figures at all (One API's never do).
    const counts = row && (row.cacheReadTokens > 0 || row.cacheWriteTokens > 0 || showsParts(row));
    const logged = counts ? (part === 'read' ? row.cacheReadTokens : row.cacheWriteTokens) : undefined;
    return known(said) || known(logged) ? Math.max(said ?? 0, logged ?? 0) : null;
  };
  // A Claude-format reply's input leaves its cached tokens out and an OpenAI-style one counts them in; a log row always leaves them out (UsageLog).
  const promptOf = (request: SentTest): number => {
    const row = rowOf(request);
    const read = cached(request, 'read') ?? 0, write = cached(request, 'write') ?? 0;
    const said = !known(request.inputTokens) ? null : request.api === 'messages' ? request.inputTokens + read + write : request.inputTokens;
    // Never less than its row says it billed: zzshu's replies counted 2,567 prompt tokens, all from the cache, where its rows billed 4,607 with 2,566 from it (14 Dec 2026).
    const logged = row ? row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens : null;
    const total = said !== null || logged !== null ? Math.max(said ?? 0, logged ?? 0) : request.sizedInputTokens ?? CACHE_PROMPT_TOKENS;
    // Never less than what was read from the cache (a relay that counts its input another way).
    return Math.max(total, read);
  };
  const later = answered.slice(1);
  const reads = later.map(request => cached(request, 'read'));
  const readTokens = reads.filter(known).reduce((sum, value) => sum + value, 0);
  const writeTokens = answered.map(request => cached(request, 'write')).filter(known).reduce((sum, value) => sum + value, 0);
  const prompts = later.reduce((sum, request) => sum + promptOf(request), 0);
  const hitPct = later.length && reads.some(known) && prompts > 0 ? Math.min(100, Number((readTokens / prompts * 100).toFixed(1))) : null;
  const state: ModelTest['cache']['state'] = !later.length ? 'not_tested' : hitPct === null ? 'unknown' : hitPct >= 50 ? 'hit' : hitPct > 0 ? 'partial' : 'miss';
  const failed = sent.find(request => !request.ok && request.message)?.message ?? [...run.keys.values()].find(key => key.stopped)?.stopped;
  // Answered, but with too little text to time: say so, with what the rows billed when they show more (thinking the reply left out).
  const silent = answered.length > 0 && tokensPerSec === null && answered.every(request => known(request.outputTokens) && request.outputTokens < SPEED_MIN_TOKENS);
  const billedOut = median(answered.map(request => rowOf(request)?.outputTokens).filter(known));
  const note = silent ? `Its replies had ${outputTokens === 0 ? 'no text' : 'too little text'} to time, so its speed is not known${billedOut !== null && billedOut >= SPEED_MIN_TOKENS ? `: the panel billed about ${Math.round(billedOut)} output tokens a reply, most likely spent thinking` : ''}.` : undefined;
  return {
    group: item.group, model: item.model, at, changeId, api: sent[0]?.api ?? 'chat_completions',
    requests: sent.filter(request => request.reached).length, answered: answered.length,
    ttftMs: ttftMs === null ? null : Math.round(ttftMs), latencyMs: latencyMs === null ? null : Math.round(latencyMs),
    tokensPerSec: tokensPerSec === null ? null : Number(tokensPerSec.toFixed(1)), outputTokens: outputTokens === null ? null : Math.round(outputTokens),
    cache: { state, hitPct, readTokens, writeTokens },
    ...(answered.length ? {} : { message: (failed ? failed.replace(/[.!]*$/, '.') : 'No request was answered.').slice(0, 300) }),
    ...(note ? { note } : {}),
    ...(spentUsd !== undefined ? { spentUsd } : {}),
  };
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

/**
 * The body of one test request. Every one sets max_tokens; a streamed chat
 * completion asks for its usage at the end. `tag`: its prompt's first line
 * (testTag). A `cached` Claude-format request marks its prompt for the cache
 * (`cache_control`, the 5-minute kind); OpenAI-style providers cache a long
 * enough prompt by themselves.
 */
export function testBody(request: SizedTestRequest, tag?: string): Record<string, unknown> {
  const prompt = testPrompt(request.inputTokens ?? SPEED_INPUT_TOKENS, request.askTokens ?? request.maxTokens, tag);
  const content = request.cached && request.api === 'messages' ? [{ type: 'text', text: prompt, cache_control: { type: 'ephemeral' } }] : prompt;
  const messages = [{ role: 'user', content }];
  return request.api === 'messages'
    ? { model: request.model, max_tokens: request.maxTokens, messages, stream: request.stream }
    : { model: request.model, max_tokens: request.maxTokens, messages, stream: request.stream, ...(request.stream ? { stream_options: { include_usage: true } } : {}) };
}

/**
 * The cached tokens a usage says were read and written, each undefined when
 * it does not say: Claude's `cache_read_input_tokens` and
 * `cache_creation_input_tokens`; OpenAI's `prompt_tokens_details.cached_tokens`
 * (chat) or `input_tokens_details.cached_tokens` (responses); DeepSeek's
 * `prompt_cache_hit_tokens`.
 */
export function cacheTokensOf(usage: Record<string, unknown>): { read?: number; write?: number } {
  const read = finite(usage.cache_read_input_tokens) ?? finite(record(usage.prompt_tokens_details).cached_tokens) ?? finite(record(usage.input_tokens_details).cached_tokens) ?? finite(usage.prompt_cache_hit_tokens);
  const write = finite(usage.cache_creation_input_tokens);
  return { ...(read === undefined ? {} : { read }), ...(write === undefined ? {} : { write }) };
}

/** The tokens a JSON reply says it used. */
function usageOf(body: unknown): { input: number | null; output: number | null; cacheRead?: number; cacheWrite?: number } {
  const usage = record(record(body).usage);
  const cache = cacheTokensOf(usage);
  return {
    input: finite(usage.input_tokens) ?? finite(usage.prompt_tokens) ?? null, output: finite(usage.output_tokens) ?? finite(usage.completion_tokens) ?? null,
    ...(cache.read === undefined ? {} : { cacheRead: cache.read }), ...(cache.write === undefined ? {} : { cacheWrite: cache.write }),
  };
}

/**
 * Whether streamed text holds a model's first token: a Claude content delta
 * (text or thinking), or an OpenAI-style delta with some text or reasoning in
 * it (the first chunk often carries only the role, or empty content).
 */
const FIRST_TOKEN = /"type"\s*:\s*"content_block_delta"|"delta"\s*:\s*\{[^{}]*"(?:content|reasoning_content|reasoning)"\s*:\s*"(?!")/;
export const hasFirstToken = (text: string): boolean => FIRST_TOKEN.test(text);

/** What a streamed reply said: its tokens, whether it reached its end, the words of an error event, and how many events it held. */
/** `thinking`: set only when the reply showed thinking; its token count when the usage gave one, else null. */
/** `cacheRead` and `cacheWrite`: the cached tokens its usage said it read and wrote (left out when it did not say). */
export type StreamRead = { input: number | null; output: number | null; complete: boolean; error: string | null; events: number; thinking?: number | null; cacheRead?: number; cacheWrite?: number };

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
    const cache = cacheTokensOf(usage);
    if (cache.read !== undefined) read.cacheRead = cache.read;
    if (cache.write !== undefined) read.cacheWrite = cache.write;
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
/** The most log pages one poll reads for one key: a run of many requests has more rows than a page (13 Dec 2026). */
const LOG_PAGES = 8;

/**
 * A key's log rows, newest first: page after page until there are as many
 * as its requests that reached the panel, a page comes back short or empty
 * or with no row not seen already (a panel that ignores the page asked for),
 * or LOG_PAGES were read.
 */
async function rowsOf(wire: PanelWire, run: TestRun, key: TestKey): Promise<RawRow[]> {
  const want = key.sent.filter(sent => sent.reached).length;
  const rows: RawRow[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < LOG_PAGES; page++) {
    const { batch, size } = await logPage(wire, run, key, page);
    const fresh = batch.filter(row => { const sign = JSON.stringify(row); if (seen.has(sign)) return false; seen.add(sign); return true; });
    rows.push(...fresh);
    if (!fresh.length || (size !== null && batch.length < size) || rows.length >= want) break;
  }
  // New API rows name their key's id: rows of another key with the same name are not these.
  return run.platform === 'newapi' ? rows.filter(row => row.token_id === undefined || text(row.token_id) === key.keyId) : rows;
}

/** One page of a key's log rows (`page` from 0), and the page size when the panel keeps to the one asked (One API's is its own). */
async function logPage(wire: PanelWire, run: TestRun, key: TestKey, page: number): Promise<{ batch: RawRow[]; size: number | null }> {
  if (run.platform === 'sub2api') {
    const data = record(await wire.request('GET', `/api/v1/usage?api_key_id=${encodeURIComponent(key.keyId!)}&page=${page + 1}&page_size=50&sort_by=created_at&sort_order=desc`));
    return { batch: list(data.items).map(record), size: 50 };
  }
  const from = Math.floor(Math.min(...key.sent.map(sent => sent.at), run.firstSentAt ?? Date.now()) / 1000) - 60;
  const path = run.platform === 'newapi'
    ? `/api/log/self?type=2&token_name=${encodeURIComponent(key.name)}&start_timestamp=${from}&p=${page + 1}&page_size=100`
    : `/api/log/self?p=${page}&type=2&token_name=${encodeURIComponent(key.name)}`;
  const envelope = record(await wire.request('GET', path));
  if (envelope.success !== true) throw new Error(text(envelope.message) || 'The panel refused to show its logs.');
  const data = envelope.data;
  return { batch: (Array.isArray(data) ? data : list(record(data).items)).map(record), size: run.platform === 'newapi' ? 100 : null };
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
 * filtered by it), so a request with no reply takes a row of its model too,
 * and so does one whose reply said other output tokens than its row: a
 * reply can leave out what its row bills (zzshu's gemini-3.8-flash, 14 Dec
 * 2026: replies said 0 output tokens, rows billed 116 of thinking, so no row
 * matched and neither the price nor the charge was found). Those take the
 * nearest row of their model in time, after every exact match.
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
  // Then the key's own rows of each model left, nearest in time, for requests whose reply said other output tokens.
  for (const sent of key.sent) {
    if (!awaitingRow(sent) || found.some(pair => pair.sent === sent)) continue;
    const near = free.filter(item => rowModel(run.platform, item.row) === sent.model && rowTime(run.platform, item.row) >= sent.at - 5_000)
      .sort((left, right) => Math.abs(rowTime(run.platform, left.row) - sent.at) - Math.abs(rowTime(run.platform, right.row) - sent.at))[0];
    if (!near) continue;
    sent.rowBy = 'guess';
    free.splice(free.indexOf(near), 1);
    taken.add(near.id);
    found.push({ sent, row: near.row });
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

  /**
   * A key that only asks which models its group serves (found-models.ts):
   * one `GET /v1/models` to the preferred API address. It calls no model,
   * so nothing is charged. What the panel names, or why it named nothing,
   * is kept on the run for its result.
   */
  const askModels = async (op: ProviderSendTestsOp, ctx: RunContext, run: TestRun, group: string, sealed: string, address: string | undefined) => {
    const failed = (error: string) => {
      run.found.set(group, { error: error.slice(0, 200) });
      return { state: 'done' as const, note: 'The panel named no models.', warning: error.slice(0, 200) };
    };
    if (!address) return failed('The provider has no API address.');
    let opened;
    try { opened = ctx.keys.open(sealed, { providerId: op.upstreamId, origin: address }); } catch (error) {
      return failed(error instanceof Error ? error.message : 'The key could not be opened.');
    }
    try {
      const reply = await ctx.panel(op.upstreamId).withKey({ url: `${new URL(address).origin}/v1/models`, origins: opened.origins, key: opened.key, method: 'GET', timeoutMs: MODELS_MS });
      if (reply.status < 200 || reply.status >= 300) {
        const said = replyMessage(reply.body, keySecrets(opened.key));
        return failed(scrub(`The panel answered HTTP ${reply.status}${said ? `: ${said}` : ''}`, keySecrets(opened.key)));
      }
      const models = modelIdsOf(reply.body);
      run.found.set(group, { models });
      return { state: 'done' as const, note: models.length ? `The panel named ${models.length} model${models.length === 1 ? '' : 's'}.` : 'The panel named no model for this group.' };
    } catch (error) {
      return failed(outcomeOfFailure(error, keySecrets(opened.key)).message);
    }
  };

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
      if (op.mode === 'models') return askModels(op, ctx, run, key.group, sealed, preferred);
      const wire = ctx.panel(op.upstreamId);
      let stopped: string | null = null;
      /** The same, as said on each model left unsent. */
      let unsent: string | null = null;
      /** Models the panel refused in this group, and addresses that did not answer or refused (speed test): their other requests are not sent. */
      const refusedModels = new Set<string>(), silentAddresses = new Set<string>();
      /** One prompt per chain of `cached` requests (a model's cache pair; its speed and cache requests): their shared first line, from the first of them. */
      const cacheTags = new Map<string, string>();
      /** Stops the key's requests: the first reason is kept, and requests in flight still finish. */
      const halt = (why: string, left: string) => { stopped ??= why; unsent ??= left; return 'stop' as const; };
      const requests = op.requests as SizedTestRequest[];
      // A price test's and a quick test's requests share the run's gate (PARALLEL_TEST_REQUESTS at once over all its keys); a speed test's go one at a time, in order.
      const gate = op.mode === 'speed' ? new SendGate(1) : run.gate ??= new SendGate(op.atOnce ?? PARALLEL_TEST_REQUESTS);
      /** What each request waits for first (leadsOf), and its rank for room (ranksOf); a speed test's: nothing, and its position. */
      const leads = op.mode === 'speed' ? requests.map(() => [] as number[]) : leadsOf(requests);
      const ranks = op.mode === 'speed' ? requests.map((_request, index) => index) : ranksOf(requests, key.position);
      /** Which requests have ended (sent once more too, when they were), for the requests that wait for them. */
      const ended = requests.map(() => false);
      const ready = (index: number) => () => leads[index]!.every(lead => ended[lead]);
      /** Requests sent and not answered yet: what they may cost counts against the key's cap with what was sent. */
      const flying = new Set<SentTest>();
      /** How often each position was sent again after a refusal for too many at once while others were in flight; the first such refusal's status. */
      const resent = new Map<number, number>();
      let limited: number | null = null;
      /** Positions sent once more after a passing server error; requests in a row that got no reply. */
      const retried = new Set<number>();
      let silent = 0;
      /** Sends one request: `again` when it is to be sent again at once (fewer at once), `later` once more after RETRY_AFTER_MS. */
      const one = async (request: SizedTestRequest, index: number): Promise<'next' | 'stop' | 'again' | 'later'> => {
        let entered = false, sent: SentTest | undefined;
        try {
        await gate.enter(ranks[index]!, ready(index));
        entered = true;
        if (stopped) return 'stop';
        if (ctx.draining()) return halt('the server is restarting', 'the server was restarting');
        const at = now(ctx);
        if (run.firstSentAt !== null && at - run.firstSentAt >= op.maxMs) {
          return halt(`${Math.round(op.maxMs / 1000)} s passed since the first request`, `this run’s ${Math.round(op.maxMs / 1000)} s ran out before it (the models before it answered slowly)`);
        }
        const spent = key.sent.reduce((sum, item) => sum + (item.reached || flying.has(item) ? item.estimateUsd : 0), 0);
        if (key.quotaUsd !== null && spent + request.estimateUsd > key.quotaUsd * (1 + 1e-9)) return halt('the next request could pass the key’s cap', 'it could have passed this run’s spend limit');
        const address = request.address ?? preferred;
        if (refusedModels.has(request.model) || (address && silentAddresses.has(address))) return 'next';
        sent = {
          group: request.group, model: request.model, address: request.address ?? null, at, reached: false, status: null, ok: false, billed: 'no', requestId: null, inputTokens: null, outputTokens: null,
          estimateUsd: request.estimateUsd, firstByteMs: null, sizedInputTokens: request.inputTokens ?? SPEED_INPUT_TOKENS, maxTokens: request.maxTokens, ...(request.cached ? { cached: true as const, api: request.api } : {}),
          ...(request.quick ? { quick: true as const } : {}),
        };
        key.sent.push(sent);
        if (!address) { sent.message = 'The provider has no API address.'; return 'next'; }
        let opened;
        try { opened = ctx.keys.open(sealed, { providerId: op.upstreamId, origin: address }); } catch (error) {
          sent.message = error instanceof Error ? error.message : 'The key could not be opened.';
          return 'next';
        }
        run.firstSentAt ??= at;
        // Cached requests of one chain share their first line, so the later ones can read what the first wrote.
        const own = testTag(ctx.changeId, op.key.step, index);
        const chain = chainKey(request, index);
        const tag = request.cached ? cacheTags.get(chain) ?? (cacheTags.set(chain, own), own) : own;
        flying.add(sent);
        const together = gate.inFlight > 1;
        const started = clock();
        let firstByte: number | null = null;
        // The first token, found in the stream as it arrives (only the tail is kept: a token's marker is short).
        let firstToken: number | null = null, tail = '';
        const timed = op.mode === 'model' || request.cached;
        try {
          const reply = await wire.withKey({
            url: `${new URL(address).origin}${request.api === 'messages' ? '/v1/messages' : '/v1/chat/completions'}`, origins: opened.origins, key: opened.key, method: 'POST',
            body: testBody(request, tag), headers: request.api === 'messages' ? { 'anthropic-version': '2023-06-01' } : {},
            timeoutMs: REQUEST_MS, firstByteTimeoutMs: FIRST_BYTE_MS,
            onFirstByte: () => { firstByte ??= clock(); },
            ...(timed ? { onChunk: (text: string) => {
              if (firstToken !== null) return;
              tail = `${tail.slice(-2_000)}${text}`;
              if (hasFirstToken(tail)) firstToken = clock();
            } } : {}),
          });
          const ended = clock();
          // Any reply, even a refusal: the panel answers.
          silent = 0;
          const answered = reply.status >= 200 && reply.status < 300;
          // A streamed reply comes as text; a panel that answers with JSON instead is read as such.
          const stream = answered && typeof reply.body === 'string' ? readStream(reply.body) : null;
          const usage = stream ?? usageOf(reply.body);
          const billed: Billed = !answered ? 'no' : stream && !stream.complete ? 'maybe' : 'yes';
          const since = (mark: number | null) => mark === null ? null : Math.max(0, Math.round(mark - started));
          Object.assign(sent, {
            reached: true, status: reply.status, ok: billed === 'yes', billed, requestId: reply.headers['x-client-request-id'] ?? null,
            inputTokens: usage.input, outputTokens: usage.output, firstByteMs: since(firstByte),
            ...(stream?.thinking !== undefined ? { thinkingTokens: stream.thinking } : {}),
            // A stream whose first token was not found (an unusual relay) is timed to its first byte; a reply that was not streamed says nothing.
            ...(timed ? { firstTokenMs: since(firstToken ?? (stream ? firstByte : null)), totalMs: since(ended), cacheReadTokens: usage.cacheRead ?? null, cacheWriteTokens: usage.cacheWrite ?? null } : {}),
          });
          if (!answered) {
            const said = replyMessage(reply.body, keySecrets(opened.key));
            sent.message = scrub(`HTTP ${reply.status}${said ? `: ${said}` : ''}`, keySecrets(opened.key));
            const code = replyCode(reply.body);
            if (code) sent.code = code;
            // The panel's limiter, with several requests at once (a 429, or a refusal that says so): not handled, so not charged. It goes again, with fewer at once from now on.
            if (op.mode !== 'speed' && tooManyAtOnce(reply.status, said, code) && (together || gate.inFlight > 1) && (resent.get(index) ?? 0) < AT_ONCE_RESENDS) {
              key.sent.splice(key.sent.indexOf(sent), 1);
              resent.set(index, (resent.get(index) ?? 0) + 1);
              limited ??= reply.status;
              gate.narrow(gate.inFlight);
              return 'again';
            }
            // A passing server error (a relay's 502, an upstream's 503 that is not "not served"): not charged; it goes once more, a little later.
            if (op.mode !== 'speed' && PASSING.has(reply.status) && !tooManyAtOnce(reply.status, said, code) && !isNotServedReply(reply.status, said, code) && !retried.has(index)) {
              key.sent.splice(key.sent.indexOf(sent), 1);
              retried.add(index);
              return 'later';
            }
            // The key is refused, spent or expired: its other requests would be refused too.
            if (reply.status === 401 || reply.status === 403 || reply.status === 429) return halt(sent.message, `the panel refused ${request.model} before it in this group (${sent.message.replace(/[.!]+$/, '')})`);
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
            // No reply: a speed test moves on to the next address. A price test skips this model's other requests (it is slow or stuck),
            // and stops the group's only when SILENT_IN_A_ROW in a row got none: the panel looks down.
            if (op.mode === 'speed') silentAddresses.add(address);
            else if (++silent >= SILENT_IN_A_ROW) return halt(`${SILENT_IN_A_ROW} requests in a row got no reply (${outcome.message.replace(/[.!]+$/, '')}), so this group’s other requests were not sent`, `the panel stopped answering before it in this group (${outcome.message.replace(/[.!]+$/, '')})`);
            else refusedModels.add(request.model);
          }
        }
        return 'next';
        } finally {
          if (sent) flying.delete(sent);
          if (entered) gate.leave();
        }
      };
      // Every request is its own task: it waits for its leads, then for room; a stop lets the ones in flight finish and starts no other.
      const task = async (request: SizedTestRequest, index: number) => {
        try {
          // Sent again (each position a bounded number of times): at once after a refusal for too many at once, a little later after a passing error.
          for (let outcome = await one(request, index); outcome === 'again' || outcome === 'later'; outcome = await one(request, index)) {
            if (outcome === 'later') await wait(ctx, RETRY_AFTER_MS);
          }
        } catch (error) {
          stopped ??= 'an error stopped it';
          throw error;
        } finally {
          // The requests that wait for this one may go now.
          ended[index] = true;
          gate.pump();
        }
      };
      const settled = await Promise.allSettled(requests.map((request, index) => task(request, index)));
      const crashed = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
      if (crashed) throw crashed.reason;
      if (unsent) key.stopped = unsent;
      const reached = key.sent.filter(sent => sent.reached).length;
      const answered = key.sent.filter(sent => sent.ok).length;
      const failures = [...new Set(key.sent.filter(sent => !sent.ok && sent.message).map(sent => sent.message!))];
      return {
        state: 'done' as const,
        note: `Sent ${reached} of ${op.requests.length} request${op.requests.length === 1 ? '' : 's'}; ${answered} answered.${stopped ? ` Stopped: ${stopped}.` : ''}${limited !== null ? ` The panel refused requests sent at once (HTTP ${limited}), so the rest went ${gate.limit === 1 ? 'one at a time' : `${gate.limit} at a time`}.` : ''}${retried.size ? ` ${retried.size} sent again after a passing error.` : ''}`.slice(0, 280),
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
      /** Rows of a price test's speed and cache requests: one long cached prompt, as a quick test's. */
      const quickRows = new Set<string>();
      for (const key of keys) {
        const pairs = found.get(key.position) ?? [];
        const logs = asLogs(run, key, pairs.map(pair => pair.row), ctx.changeId);
        // Each request points at its row; a row the platform's reading could not read leaves its request without one (not known).
        pairs.forEach((pair, index) => {
          const log = logs[index];
          if (log) { pair.sent.rowId = log.id; if (pair.sent.quick) quickRows.add(log.id); } else delete pair.sent.rowId;
        });
        key.rows = logs.map(log => ({ id: log.id, raw: log.chargedQuotaUsd }));
        // A row that charged nothing says nothing about the price: it is kept out of the prices, and counts as charging nothing.
        for (const log of logs) if (log.chargedQuotaUsd > 0) rows.push(log); else run.zeroRows += 1;
      }
      run.rows.push(...rows);
      // A quick test's rows (and a price test's speed and cache rows) join the prices only where each shows what its parts cost: elsewhere a row of one long cached prompt could keep a fitted price from separating.
      const kept = rows.filter(row => !quickRows.has(row.id) || showsParts(row));
      if (kept.length) {
        try { await options.saveRows(op.upstreamId, kept); } catch (error) { failures.push(error instanceof Error ? error.message : 'The rows could not be kept.'); }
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
