import { useEffect, useId, useMemo, useReducer, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, FlaskConical, KeyRound, ScanSearch, Search, Square, Store, Wrench, XCircle } from 'lucide-react';
import { DEFAULT_SPEND_LIMITS, FIND_GROUPS_PER_RUN, FIND_SPEND_USD, MAX_REQUESTS_PER_MODEL, MAX_TEST_SPEND_USD, PROBE_RUN_LIMITS, platformLabels, spendLimitsOf, testRequestsAtOnceOf, type AppliedChange, type BilledTokens, type FindableGroup, type PriceComponents, type ProbeCandidate, type ProbePlan, type ProbePlanInput, type ProbeResult, type ProbeRunPlan, type TestFormat, type TestRequestApi, type TestSpend, type Upstream } from '@kineticrouter/portal-contract/upstreams';
import { Modal } from '../../components/Modal';
import { Button, ErrorState, LoadingState } from '../../components/Ui';
import { Switch, WritesOffNote } from './Layout';
import { StepsFold, TrialNote } from './ChangeSteps';
import { ChangeResult, TrackedStatus, type FollowUp } from './ChangeRun';
import { FollowUpModal, UndoModal } from './UndoModal';
import type { Notify } from './Toast';
import { useTrackedSend } from '../lib/changes';
import { changesApi, useChangeOff, useDashboardMode, useProbePlan, useProbeRunPlan, useSetTestFormat, useSettings, useUpstreamsMeta } from '../lib/upstreams';
import { amount, balance, dateTime, usd } from '../lib/format';
import { SendProgress } from './SendProgress';

const pairKey = (group: string, model: string) => `${group}\u0000${model}`;
type Item = { group: string; model: string };

/**
 * The most models one price-test plan or Send may carry. The server refuses more
 * (probeItemsSchema in packages/portal-contract/src/upstreams.ts, `.max(50)`), so
 * each run's plan carries the next 50 ticked and the runs after it the rest.
 */
export const MAX_PROBE_ITEMS = 50;

/**
 * About how many runs one Send takes: each run first finds the models of up
 * to PROBE_RUN_LIMITS.groups groups (FIND_GROUPS_PER_RUN in a run that only
 * finds), then takes the ticked models in order within the groups left,
 * PROBE_RUN_LIMITS.requests and MAX_PROBE_ITEMS models (what one plan carries). The server also keeps a run to about
 * PROBE_RUN_LIMITS.seconds of requests and to its share of the spend limit,
 * so it may take a few more.
 */
export function runsGuess(items: ProbeCandidate[], finds: number): number {
  let left = items.filter(item => !item.skip), finding = finds, runs = 0;
  while ((left.length || finding > 0) && runs < 1000) {
    const most = left.length ? PROBE_RUN_LIMITS.groups : FIND_GROUPS_PER_RUN;
    const slots = PROBE_RUN_LIMITS.groups - Math.min(finding, PROBE_RUN_LIMITS.groups);
    finding = Math.max(0, finding - most);
    if (slots > 0 && left.length) {
      const groups = new Set<string>();
      const taken = new Set<ProbeCandidate>();
      let requests = 0;
      for (const item of left) {
        if (taken.size >= MAX_PROBE_ITEMS) break;
        if (!(groups.has(item.group) || groups.size < slots) || requests + item.requests > PROBE_RUN_LIMITS.requests) continue;
        taken.add(item);
        groups.add(item.group);
        requests += item.requests;
      }
      // A model with more requests than a run allows still goes, in a run of its own.
      if (!taken.size) taken.add(left[0]!);
      left = left.filter(item => !taken.has(item));
    }
    runs += 1;
  }
  return runs;
}

/** A cost like $0.000384 reads as "under $0.01" until it is worth showing in cents; nothing reads "$0". */
export function smallUsd(value: number): string {
  return value > 0 && value < 0.01 ? `under $0.01 (${usd(value)})` : usd(value);
}

/**
 * What a finished test was charged, in one sentence for its notice: the
 * panel's own figure, or that it is not known yet (never the key's cap).
 */
export function chargeSentence(spend: TestSpend | undefined, spentUsd: number, upstreamName: string): string {
  if (spend?.state === 'pending') return `The charge is not known yet: it shows once ${upstreamName}’s logs list it.`;
  if (spend?.state === 'unknown') return `The charge is not known: ${upstreamName}’s logs no longer show it.`;
  return spentUsd > 0 ? `Charged ${smallUsd(spentUsd)}.` : 'Charged nothing.';
}

/** The spend limit typed for one test, checked as the server checks it (at most $5). */
export function spendLimitProblem(text: string): string | undefined {
  const value = Number(text);
  if (!text.trim() || !(value > 0)) return 'Enter a limit above $0.';
  if (value > MAX_TEST_SPEND_USD) return `At most $${MAX_TEST_SPEND_USD} a test.`;
  return undefined;
}

/** The limit a test starts with: the one set in Settings. */
export function useDefaultLimit(): string {
  const settings = useSettings();
  return (settings.data ? spendLimitsOf(settings.data) : DEFAULT_SPEND_LIMITS).perTestUsd.toFixed(2);
}

/** "Budget left today: $1.40 at this provider, $8.10 in all". */
export const budgetText = (plan: Pick<ProbeRunPlan, 'budget'>) => `${usd(plan.budget.providerLeftUsd)} at this provider, ${usd(plan.budget.globalLeftUsd)} in all`;

/**
 * A run of tests worked out before it is sent (price tests and the model
 * speed test): why it cannot run, its requests in order, and what to watch for.
 */
export function TestPlanView({ plan, loading, error, more, findOnly }: { plan?: ProbeRunPlan; loading: boolean; error?: Error | null; more?: string; findOnly?: boolean }) {
  const { live } = useDashboardMode();
  if (error) return <p className="pd-form-error" role="alert">{error.message}</p>;
  if (!plan) return loading ? <LoadingState shape="list" label="Working out the requests" /> : null;
  return <section className={`pd-plan${loading ? ' loading' : ''}`} aria-busy={loading}>
    {plan.blocked && <div className="pd-banner pd-banner-danger" role="alert"><AlertTriangle size={16} /><div><strong>This cannot run yet</strong><span>{plan.blocked}</span></div></div>}
    {plan.steps.length > 0
      ? <StepsFold title={more ? 'What the first run will do' : 'What Send will do'} steps={plan.steps}
        summary={`${plan.steps.length} request${plan.steps.length === 1 ? '' : 's'} in this order, about ${Math.max(1, Math.round(plan.aboutSeconds))} s. ${findOnly ? 'Deleting the temporary keys runs even if an ask fails.' : 'Reading what the panel charged and deleting the temporary keys run even if a test fails.'}${more ? ` ${more}` : ''}`} />
      : <div className="pd-plan-head"><h3>{more ? 'What the first run will do' : 'What Send will do'}</h3><span className="pd-muted">Nothing to send.</span></div>}
    {plan.warnings.map(warning => <p key={warning} className="pd-plan-warning"><AlertTriangle size={14} /><span>{warning}</span></p>)}
    {plan.steps.length > 0 && !live && <p className="pd-hint">In this demo nothing is sent: the panel’s answers and logs are simulated.</p>}
  </section>;
}

/**
 * Several runs' results as one: their models, requests, charges, keys and
 * notes added up. A charge not known yet in any run makes the whole one
 * not known yet. One run's result is returned as it is.
 */
export function mergeResults(results: ProbeResult[]): ProbeResult | undefined {
  if (results.length <= 1) return results[0];
  const spends = results.map(result => result.spend).filter((spend): spend is TestSpend => Boolean(spend));
  const state: TestSpend['state'] = spends.some(spend => spend.state === 'pending') ? 'pending' : spends.some(spend => spend.state === 'unknown') ? 'unknown' : 'known';
  const unsure = spends.filter(spend => spend.state !== 'known');
  const caps = unsure.reduce((sum, spend) => sum + (spend.capUsd ?? 0), 0);
  const spend: TestSpend | undefined = spends.length ? {
    state, usd: spends.reduce((sum, item) => sum + item.usd, 0), raw: spends.reduce((sum, item) => sum + item.raw, 0),
    from: [...new Set(spends.flatMap(item => item.from))],
    ...(unsure[0]?.why ? { why: unsure[0].why } : {}), ...(caps > 0 ? { capUsd: caps } : {}),
  } : undefined;
  const leftover = results.flatMap(result => result.leftover ?? []);
  const marketplace = [...new Set(results.flatMap(result => result.marketplace ?? []))];
  const found = results.flatMap(result => result.found ?? []);
  const last = results[results.length - 1]!;
  // A model a later run of the same Send took again (it was not sent the first time) shows once: its latest result.
  const items = new Map(results.flatMap(result => result.items).map(item => [pairKey(item.group, item.model), item]));
  return {
    items: [...items.values()],
    requests: results.reduce((sum, result) => sum + result.requests, 0),
    spentRaw: results.reduce((sum, result) => sum + result.spentRaw, 0),
    spentUsd: results.reduce((sum, result) => sum + result.spentUsd, 0),
    ...(spend ? { spend } : {}),
    keys: { created: results.flatMap(result => result.keys.created), deleted: results.every(result => result.keys.deleted) },
    // Clean up acts on one change: the run a key was left over in (a Send stops after such a run).
    ...(last.changeId ? { changeId: (results.find(result => result.leftover?.length) ?? last).changeId } : {}),
    ...(results.some(result => result.leftover) ? { leftover } : {}),
    ...(marketplace.length ? { marketplace } : {}),
    ...(found.length ? { found } : {}),
  };
}

/** What USD a result counts against a Send's limit: what the panel showed, and the caps of charges not known yet. */
const heldBy = (result: ProbeResult) => result.spentUsd + (result.spend && result.spend.state !== 'known' ? result.spend.capUsd ?? 0 : 0);

/** A Send that runs every ticked model, one run after another (the owner's rule, 9 Dec 2026). */
type Sending = {
  /** This Send, so an answer that arrives after the dialog moved on changes nothing. */
  id: number;
  /** Models and groups not sent yet, in order. */
  items: Item[]; finds: string[];
  /** What the run in flight carries (its plan's items and finds). */
  current: { items: Item[]; finds: string[] };
  results: ProbeResult[];
  /** Ticked when it started, to say how many were tested. */
  total: number;
  /** The spend limit typed for the whole Send (USD). */
  limitUsd: number;
  runs: number;
  stopAsked: boolean;
  /** Models a plan said it cannot test, with why. */
  skipped: Array<Item & { reason: string }>;
  /** The owner's own count of requests for each model; left out on Automatic. */
  requestsPerModel?: number;
  /** Also find cache prices: each run adds a cache pair to the models whose cache price a test can find. */
  cache?: true;
  /** Measure speed and cache: each run adds the quick test's requests to the models priced by tokens. */
  measure?: true;
  /** Models a run left unsent (its time ran out first, …) that a later run of this Send takes again: once each. */
  again: string[];
  /** About how long the run in flight takes (s), from its plan: for the progress bar. */
  about?: number;
};

/**
 * A model as tested with the owner's own count of requests (none: its own,
 * Automatic). Its cost scales with the count: a rough guide only, since the
 * sizes differ (the plan under the list adds up the real requests).
 */
export function withCount(candidate: ProbeCandidate, perModel: number | undefined): ProbeCandidate {
  if (!perModel || perModel === candidate.requests) return candidate;
  return { ...candidate, requests: perModel, estimateUsd: candidate.estimateUsd / Math.max(1, candidate.requests) * perModel };
}

/** A model as tested with "Measure speed and cache" on: its quick test's requests and their cost added (ProbeCandidate `measure`). */
export function withMeasure(candidate: ProbeCandidate, on: boolean | undefined): ProbeCandidate {
  if (!on || !candidate.measure) return candidate;
  return { ...candidate, requests: candidate.requests + candidate.measure.requests, estimateUsd: candidate.estimateUsd + candidate.measure.estimateUsd };
}

/** Models and groups a Send's runs have done so far: each once, and not those waiting for another try. */
function doneSoFar(sending: Sending): number {
  const waiting = new Set(sending.items.map(item => pairKey(item.group, item.model)));
  const models = new Set(sending.results.flatMap(result => result.items.map(item => pairKey(item.group, item.model))).filter(key => !waiting.has(key)));
  return models.size + sending.results.reduce((sum, result) => sum + (result.found?.length ?? 0), 0);
}

/** What a Send did not get done: models without a price (or not sent), and groups not asked. "Test the rest again" ticks them. */
type Rest = { items: Item[]; finds: string[] };

/**
 * Models a run did not send at all (its time ran out before them, an earlier
 * request in the group was refused or got no reply): the next run of the
 * same Send takes each of them once more, so one Send gets them done.
 */
export function unsentOf(result: ProbeResult, again: readonly string[]): Item[] {
  return result.items.filter(item => !item.ok && item.requests === 0 && !again.includes(pairKey(item.group, item.model))).map(({ group, model }) => ({ group, model }));
}

/**
 * "Also find cache prices": off unless switched on. `count`: the ticked
 * models whose cache price a test can find (ProbeCandidate `cacheable`); each
 * gets 2 more requests, one long prompt sent twice.
 */
function CacheSwitch({ count, on, onChange, disabled }: { count: number; on: boolean; onChange(next: boolean): void; disabled: boolean }) {
  const what = count
    ? `For ${count === 1 ? '1 ticked model' : `${count} ticked models`} whose cache price is not known: 2 more requests each, one long prompt sent twice, the first writing the cache and the second reading it.`
    : 'None of the ticked models has a cache price a test can find.';
  return <div className="pd-probe-cache">
    <span><strong>Also find cache prices</strong><small className="pd-muted pd-block">{`${what} Only where the panel’s logs show what each part of a request cost.`}</small></span>
    <Switch checked={on} onChange={onChange} label="Also find cache prices" disabled={disabled} />
  </div>;
}

/**
 * "Measure speed and cache" (the owner's ask, 13 Dec 2026): on unless
 * switched off. Each ticked model priced by tokens also gets its quick
 * test's requests (`requests` each), so the price table's Latency, TTFT,
 * Cache and Speed fill as the Test button's do. `count`: the ticked models
 * it applies to.
 */
function MeasureSwitch({ count, requests, on, onChange, disabled }: { count: number; requests: number; on: boolean; onChange(next: boolean): void; disabled: boolean }) {
  const what = count
    ? `For ${count === 1 ? '1 ticked model' : `${count} ticked models`}: ${requests} more request${requests === 1 ? '' : 's'} each, the same as its Test button, so Latency, TTFT, Cache and Speed fill in the price table.`
    : 'None of the ticked models can be measured this way: each is charged per call.';
  return <div className="pd-probe-cache pd-probe-measure">
    <span><strong>Measure speed and cache</strong><small className="pd-muted pd-block">{what}</small></span>
    <Switch checked={on} onChange={onChange} label="Measure speed and cache" disabled={disabled} />
  </div>;
}

/**
 * Price tests: a few tiny paid requests through a temporary key in each group,
 * then the panel's own logs are read straight back. Fills prices the panel does
 * not list, and checks that listed prices are what is really charged. Every
 * model of every group is listed (the owner's rule, 9 Dec 2026), with a
 * search: missing prices and one listed price per group start ticked, the
 * others can be ticked to test again ("Prices already known" stays folded
 * until opened or searched). `mode="find"` (Model discovery, on a Sub2API
 * provider's page; 9 Dec 2026) lists instead the groups whose models the
 * panel lists nowhere, all ticked, to ask each which models it serves: a
 * temporary key per group, no paid request, and the daily discovery's last run.
 * One Send does everything ticked: run after run (each at most
 * PROBE_RUN_LIMITS), each worked out and sent as the first was, until all
 * are done, the spend limit or today's budget is reached, a run fails, or
 * Stop is pressed. Models the server says it cannot test are unticked for
 * the rest of the dialog, so their places go to models it can.
 */
export function ProbeModal({ upstream, open, onClose, onDone, onNotice, mode = 'price' }: { upstream: Upstream; open: boolean; onClose(): void; onDone(message: string): void; onNotice?: Notify; mode?: 'price' | 'find' }) {
  const finding = mode === 'find';
  /** The button after a Send that ticks what it did not get done. */
  const againLabel = finding ? 'Ask the rest again' : 'Test the rest again';
  const candidatesQuery = useProbePlan(upstream.id, open);
  const setFormat = useSetTestFormat(upstream.id);
  const off = useChangeOff('price_test', [upstream.platform]);
  // Send also stops for trial mode; Clean up never does (the server decides it).
  const { trialOff } = useDashboardMode();
  const sendOff = off ?? trialOff('price_test', { providers: [{ id: upstream.id, name: upstream.name }] });
  const defaultLimit = useDefaultLimit();
  const sectionId = useId();
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [findChosen, setFindChosen] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  // "Prices already known" is folded until opened (or a search shows what matches in it).
  const [showKnown, setShowKnown] = useState(false);
  // Models a plan came back with in `skipped` (the server cannot test them this way), with its reason.
  const [untestable, setUntestable] = useState<Map<string, string>>(() => new Map());
  const [cap, setCap] = useState(defaultLimit);
  // Requests per model: Automatic (what each price still needs), or the owner's own count for every model (the owner's ask, 9 Dec 2026).
  const [perModel, setPerModel] = useState<number | 'auto'>('auto');
  // Also find cache prices: two more requests for each ticked model whose cache price a test can find.
  // On each time the dialog opens, as the Test button always does (the owner's ask, 14 Dec 2026; off unless switched on before).
  const [findCache, setFindCache] = useState(true);
  // Measure speed and cache: each ticked model priced by tokens also gets its quick test's requests (on each time the dialog opens).
  const [measureOn, setMeasureOn] = useState(true);
  const [rest, setRest] = useState<Rest>();
  const [result, setResult] = useState<ProbeResult>();
  const [stopped, setStopped] = useState<string>();
  const [outcome, setOutcome] = useState<AppliedChange>();
  const [followUp, setFollowUp] = useState<FollowUp>();
  const [cleaning, setCleaning] = useState<string>();
  // The Send in progress: kept in a ref (its runs follow one another outside React's renders), shown through `rerender`.
  const sendingRef = useRef<Sending | undefined>(undefined);
  const sendCount = useRef(0);
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const setSending = (state: Sending | undefined) => { sendingRef.current = state; rerender(); };
  const sending = sendingRef.current;
  /** Whether `state` is still the Send in progress. */
  const live = (state: Sending) => sendingRef.current?.id === state.id;
  const ticksSet = useRef(false);

  /** The Send is over: its runs' results as one, why it stopped early (if it did), and one notice. */
  const finishSend = (state: Sending, why?: string, failed?: AppliedChange) => {
    if (!live(state)) return;
    setSending(undefined);
    const merged = mergeResults(state.results);
    // Ticked models and groups no run took (and the one that did not finish).
    const left = state.items.length + state.finds.length + (failed ? state.current.items.length + state.current.finds.length : 0);
    // Said only when something ticked was left undone.
    const reason = why && left ? `${why} ${left} of the ticked ${finding ? 'groups' : 'models and groups'} ${left === 1 ? 'was' : 'were'} not done: ${againLabel} ticks ${left === 1 ? 'it' : 'them'}.` : undefined;
    // What "Test the rest again" ticks: models still without a price, groups not asked, and what no run took.
    // A model the panel said it does not serve there is left out: tests skip it for a while (service.ts, "Not served in this group: …").
    const undone = [...(merged?.items ?? []).filter(item => !item.ok && !item.message.startsWith('Not served in this group')), ...state.items, ...(failed ? state.current.items : [])];
    const unasked = [...(merged?.found ?? []).filter(item => !item.ok).map(item => item.group), ...state.finds, ...(failed ? state.current.finds : [])];
    const restItems = [...new Map(undone.map(({ group, model }) => [pairKey(group, model), { group, model }])).values()];
    setRest(restItems.length || unasked.length ? { items: restItems, finds: [...new Set(unasked)] } : undefined);
    if (failed) { setOutcome(failed); if (merged) setResult(merged); setStopped(reason); return; }
    if (!merged) return;
    setResult(merged);
    setStopped(reason);
    const worked = merged.items.filter(item => item.ok).length;
    const leftKeys = merged.leftover?.length ?? 0;
    const foundCount = (merged.found ?? []).filter(item => item.ok).length;
    const runs = state.results.length;
    const keysLine = leftKeys ? ` ${leftKeys} temporary key${leftKeys === 1 ? ' was' : 's were'} not deleted: the change log offers Clean up.` : why ? ` ${why}` : '';
    if (finding) {
      const asked = merged.found?.length ?? 0;
      onDone(`Asked ${asked} group${asked === 1 ? '' : 's'} on ${upstream.name}${runs > 1 ? ` in ${runs} runs` : ''}: models found in ${foundCount}.${keysLine}`.replace(/\s+/g, ' ').trim());
      return;
    }
    onDone(`${worked} of ${merged.items.length} test${merged.items.length === 1 ? '' : 's'} on ${upstream.name} worked${runs > 1 ? ` in ${runs} runs` : ''}.${foundCount ? ` Models found in ${foundCount} group${foundCount === 1 ? '' : 's'}.` : ''} ${chargeSentence(merged.spend, merged.spentUsd, upstream.name)}${keysLine}`.replace(/\s+/g, ' ').trim());
  };

  /** Works out and sends the next run of a Send, or ends it when nothing is left or it cannot go on. */
  const sendNext = async (state: Sending) => {
    if (!live(state)) return;
    if (sendingRef.current!.stopAsked) return finishSend(state, 'Stopped after the last run.');
    if (!state.items.length && !state.finds.length) return finishSend(state);
    const spent = state.results.reduce((sum, item) => sum + heldBy(item), 0);
    // Rounded down to $0.0001, past floating-point dust (0.5 - 0.3 is 0.19999…).
    const leftUsd = Math.floor((state.limitUsd - spent) * 10_000 + 1e-6) / 10_000;
    if (leftUsd <= 0) return finishSend(state, `The spend limit of ${usd(state.limitUsd)} for this Send was reached.`);
    const input: ProbePlanInput = {
      items: state.items.slice(0, MAX_PROBE_ITEMS), ...(state.finds.length ? { find: state.finds.slice(0, MAX_PROBE_ITEMS) } : {}), maxSpendUsd: Math.min(leftUsd, MAX_TEST_SPEND_USD),
      ...(state.requestsPerModel ? { requestsPerModel: state.requestsPerModel } : {}), ...(state.cache ? { cache: true } : {}), ...(state.measure ? { measure: true } : {}),
    };
    let next: ProbeRunPlan;
    try { next = await changesApi.probePlan(upstream.id, input); } catch (error) {
      return finishSend(state, `The next run could not be worked out: ${error instanceof Error ? error.message : 'the server did not answer'}.`);
    }
    if (!live(state)) return;
    if (sendingRef.current!.stopAsked) return finishSend(state, 'Stopped after the last run.');
    // What the server cannot test leaves the Send; models it did not take this run (`later`, past the first 50) stay for the next.
    const runItems = next.items, runFinds = next.find ?? [];
    const taken = new Set([...runItems, ...next.skipped].map(item => pairKey(item.group, item.model)));
    const progressed: Sending = {
      ...state, skipped: [...state.skipped, ...next.skipped],
      items: state.items.filter(item => !taken.has(pairKey(item.group, item.model))),
      // A group the server would not ask (a warning says why) leaves the Send too.
      finds: [...(next.findLater ?? []), ...state.finds.slice(MAX_PROBE_ITEMS)],
      current: { items: runItems, finds: runFinds },
    };
    if (!runItems.length && !runFinds.length) {
      if (next.blocked && !next.skipped.length) return finishSend(progressed, next.blocked);
      // Only models it cannot test were left in this batch: go on with the rest.
      if (progressed.items.length < state.items.length || progressed.finds.length < state.finds.length) { setSending(progressed); return void sendNext(progressed); }
      return finishSend(progressed, next.blocked ?? 'Nothing left could be tested this way.');
    }
    if (next.blocked) return finishSend({ ...state, current: { items: [], finds: [] } }, next.blocked);
    const running = { ...progressed, runs: state.runs + 1, about: next.aboutSeconds };
    setSending(running);
    tracked.send(clientToken => changesApi.probe(upstream.id, { ...input, planHash: next.hash, clientToken }));
  };

  const tracked = useTrackedSend<ProbeResult>(done => {
    const state = sendingRef.current;
    if (!state) return;
    if (done.result) {
      // Models this run did not send go to the end of the Send for one more try.
      const unsent = unsentOf(done.result, state.again);
      const after: Sending = {
        ...state, results: [...state.results, done.result], current: { items: [], finds: [] },
        items: [...state.items, ...unsent], again: [...state.again, ...unsent.map(item => pairKey(item.group, item.model))],
      };
      setSending(after);
      // A key left over stops the Send: Clean up deals with it first.
      if (done.result.leftover?.length) return finishSend(after, 'A temporary key could not be deleted, so no further run was sent.');
      void sendNext(after);
    } else if (done.change) finishSend(state, 'No further run was sent after this one.', done.change);
  });
  // A run refused (a preview that changed, …) or never started ends the Send; its banner says why.
  useEffect(() => {
    const state = sendingRef.current;
    if (!state || (tracked.state.phase !== 'refused' && tracked.state.phase !== 'not_started')) return;
    finishSend(state, tracked.state.phase === 'refused' ? `A run was refused: ${tracked.state.error.message}` : 'A run never started, so no further run was sent.');
  }, [tracked.state.phase]); // eslint-disable-line react-hooks/exhaustive-deps

  // Leaving the page ends a Send: the run in flight finishes on the server, and no further run is sent unseen.
  useEffect(() => () => { sendingRef.current = undefined; }, []);
  useEffect(() => {
    if (!open) return;
    ticksSet.current = false;
    setResult(undefined); setOutcome(undefined); setFollowUp(undefined); setCleaning(undefined); setStopped(undefined); setSending(undefined); tracked.reset(); setCap(defaultLimit); setUntestable(new Map()); setSearch(''); setShowKnown(false);
    setPerModel('auto'); setFindCache(true); setMeasureOn(true); setRest(undefined); setFormat.reset();
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // Ticked once per opening. Test prices: missing prices and one listed price per group. Model discovery: every group it can ask.
    // Later reads of the list keep the ticks.
    if (!open || !candidatesQuery.data || ticksSet.current) return;
    ticksSet.current = true;
    setChosen(new Set(finding ? [] : candidatesQuery.data.candidates.filter(candidate => candidate.reason !== 'known' && !candidate.skip).map(candidate => pairKey(candidate.group, candidate.model))));
    setFindChosen(new Set(finding ? (candidatesQuery.data.findable ?? []).filter(group => !group.skip).map(group => group.group) : []));
  }, [open, candidatesQuery.data, finding]);

  /** Why a model cannot be tested this way: from the list, or from a plan's `skipped`. */
  const cannotTest = (candidate: ProbeCandidate) => candidate.skip ?? untestable.get(pairKey(candidate.group, candidate.model));
  const candidates = candidatesQuery.data?.candidates ?? [];
  const findable = candidatesQuery.data?.findable ?? [];
  // Ticked models that can be tested, in the order the dialog lists them: missing prices, spot checks, then the rest.
  const selected = useMemo(() => {
    const all = candidatesQuery.data?.candidates ?? [];
    return (['missing', 'spot_check', 'known'] as const).flatMap(reason => all.filter(candidate => candidate.reason === reason))
      .filter(candidate => chosen.has(pairKey(candidate.group, candidate.model)) && !candidate.skip && !untestable.has(pairKey(candidate.group, candidate.model)));
  }, [candidatesQuery.data, chosen, untestable]);
  const finds = useMemo(() => (candidatesQuery.data?.findable ?? []).filter(group => findChosen.has(group.group) && !group.skip).map(group => group.group), [candidatesQuery.data, findChosen]);
  // Model discovery sends no paid request: its runs go with the smallest limit (FIND_SPEND_USD), and there is none to type.
  const capProblem = finding ? undefined : spendLimitProblem(cap);
  const limitUsd = finding ? FIND_SPEND_USD : Number(cap);
  const requestsPerModel = finding || perModel === 'auto' ? undefined : perModel;
  const cache = !finding && findCache;
  const measure = !finding && measureOn;
  // The first run's plan (the server takes the first 50 models; the runs after it the rest).
  const input = useMemo(() => open && !result && !sending && (selected.length || finds.length) && !capProblem
    ? {
      items: selected.slice(0, MAX_PROBE_ITEMS).map(candidate => ({ group: candidate.group, model: candidate.model })), ...(finds.length ? { find: finds.slice(0, MAX_PROBE_ITEMS) } : {}), maxSpendUsd: limitUsd,
      ...(requestsPerModel ? { requestsPerModel } : {}), ...(cache ? { cache: true } : {}), ...(measure ? { measure: true } : {}),
    }
    : null, [open, result, sending, selected, finds, capProblem, limitUsd, requestsPerModel, cache, measure]);
  const plan = useProbeRunPlan(upstream.id, input);
  const settings = useSettings();
  /** How many requests go at once: the plan's (fewer when the panel refused more lately), else Settings'. */
  const atOnce = plan.data?.atOnce ?? testRequestsAtOnceOf(settings.data ?? {});
  // Keep what the server cannot test out of the next plan, so its places go to models it can.
  useEffect(() => {
    const skipped = plan.data?.skipped;
    if (!open || !skipped?.length) return;
    setUntestable(known => {
      const fresh = skipped.filter(item => !known.has(pairKey(item.group, item.model)));
      if (!fresh.length) return known;
      const next = new Map(known);
      for (const item of fresh) next.set(pairKey(item.group, item.model), item.reason);
      return next;
    });
  }, [open, plan.data]);
  const shown = input ? plan.data : undefined;
  const current = shown && !plan.isFetching && !plan.isPlaceholderData && !plan.isError ? shown : undefined;
  const inFirstRun = (candidate: Item) => !shown || shown.items.some(item => item.group === candidate.group && item.model === candidate.model);
  // Everything ticked is sent, run after run: each model's own count on Automatic, else the count chosen.
  const sized = selected.map(candidate => withMeasure(withCount(candidate, requestsPerModel), measure));
  const requests = sized.reduce((sum, candidate) => sum + candidate.requests, 0);
  const estimate = sized.reduce((sum, candidate) => sum + candidate.estimateUsd, 0);
  const runs = runsGuess(sized, finds.length);
  const planShown = shown && { ...shown, warnings: shown.warnings.filter(warning => !warning.startsWith('Testing the first ') && !warning.startsWith('Finding the models of ')) };
  const busy = tracked.busy || Boolean(sending);
  const ready = Boolean(current?.hash && !current.blocked && (current.items.length || current.find?.length)) && !busy && !sendOff;
  const toggle = (key: string) => setChosen(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const toggleFind = (group: string) => setFindChosen(current => { const next = new Set(current); if (next.has(group)) next.delete(group); else next.add(group); return next; });
  /** Ticks or unticks every model shown in one section. Models that cannot be tested this way stay unticked. */
  const tickAll = (items: ProbeCandidate[], on: boolean) => setChosen(current => {
    const next = new Set(current);
    for (const candidate of items) {
      const key = pairKey(candidate.group, candidate.model);
      if (!on) next.delete(key);
      else if (!cannotTest(candidate)) next.add(key);
    }
    return next;
  });
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (...texts: string[]) => !words.length || words.every(word => texts.some(text => text.toLowerCase().includes(word)));
  const noneTestable = finding ? findable.length > 0 && findable.every(group => group.skip) : candidates.length > 0 && candidates.every(candidate => cannotTest(candidate));
  const unit = upstream.funding.unit;
  const sendLabel = busy ? (finding ? 'Discovering models…' : 'Sending test requests…')
    : !requests && finds.length ? `Discover models in ${finds.length} group${finds.length === 1 ? '' : 's'}`
    : `Send ${requests} test request${requests === 1 ? '' : 's'}${finds.length ? ` and discover models in ${finds.length} group${finds.length === 1 ? '' : 's'}` : ''}`;

  /**
   * Your format for a group type the dashboard does not know (FormatPicker): its models the list now
   * offers are ticked as they would have been on opening (missing prices and spot checks), and
   * what a plan skipped for them is forgotten, so the next plan takes them.
   */
  const pickFormat = (scope: FormatScope, api: TestRequestApi | null) => setFormat.mutate(
    { ...(scope.type !== undefined ? { type: scope.type } : { group: scope.group ?? '' }), api },
    {
      onSuccess: next => {
        const inScope = (candidate: ProbeCandidate) => Boolean(candidate.format && sameScope(candidate.format, scope));
        const keys = next.candidates.filter(inScope).map(candidate => pairKey(candidate.group, candidate.model));
        setUntestable(known => { const left = new Map(known); for (const key of keys) left.delete(key); return left; });
        setChosen(current => {
          const ticked = new Set(current);
          for (const candidate of next.candidates.filter(inScope)) if (candidate.reason !== 'known' && !candidate.skip) ticked.add(pairKey(candidate.group, candidate.model));
          return ticked;
        });
      },
    },
  );

  const run = () => {
    if (!input || !current?.hash || !ready) return;
    const items = selected.map(candidate => ({ group: candidate.group, model: candidate.model }));
    const runItems = current.items, runFinds = current.find ?? [];
    const taken = new Set([...runItems, ...current.skipped].map(item => pairKey(item.group, item.model)));
    sendCount.current += 1;
    const state: Sending = {
      id: sendCount.current,
      items: items.filter(item => !taken.has(pairKey(item.group, item.model))), finds: [...(current.findLater ?? []), ...finds.slice(MAX_PROBE_ITEMS)],
      current: { items: runItems, finds: runFinds }, results: [], total: items.length + finds.length, limitUsd, runs: 1, stopAsked: false, skipped: current.skipped,
      ...(requestsPerModel ? { requestsPerModel } : {}), ...(cache ? { cache: true as const } : {}), ...(measure ? { measure: true as const } : {}), again: [],
    };
    setSending(state);
    tracked.send(clientToken => changesApi.probe(upstream.id, { ...input, planHash: current.hash, clientToken }));
  };
  const stop = () => { if (sendingRef.current) setSending({ ...sendingRef.current, stopAsked: true }); };
  /** Back to the list with only what the last Send did not get done ticked (the list is read again: what a price still needs may have changed). */
  const again = () => {
    if (!rest) return;
    setChosen(new Set(rest.items.map(item => pairKey(item.group, item.model))));
    setFindChosen(new Set(rest.finds));
    setResult(undefined); setOutcome(undefined); setStopped(undefined); setRest(undefined); setSearch('');
    tracked.reset();
    void candidatesQuery.refetch();
  };
  const restCount = rest ? rest.items.length + rest.finds.length : 0;

  if (open && followUp && onNotice) return <FollowUpModal followUp={followUp} onClose={onClose} onNotice={onNotice} />;
  if (open && cleaning) return <UndoModal change={{ id: cleaning, title: `${finding ? 'Model discovery' : 'Price tests'} on ${upstream.name}` }} onClose={onClose} onNotice={onNotice ?? (message => onDone(message))} />;

  const section = (reason: ProbeCandidate['reason'], title: string, hint: string) => {
    const all = candidates.filter(candidate => candidate.reason === reason);
    const items = all.filter(candidate => matches(candidate.model, candidate.group));
    if (!all.length) return null;
    // "Prices already known" can be long (every model of every group): folded until opened, or while a search looks into it.
    const foldable = reason === 'known';
    const folded = foldable && !showKnown && !words.length;
    const tickedHere = all.filter(candidate => chosen.has(pairKey(candidate.group, candidate.model)) && !cannotTest(candidate)).length;
    return <div className="pd-probe-section" role="group" aria-labelledby={`${sectionId}-${reason}`}>
      <div className="pd-probe-head">
        <strong><span id={`${sectionId}-${reason}`}>{title}</span> <span className="pd-muted">({words.length ? `${items.length} of ${all.length}` : all.length}{folded && tickedHere ? `, ${tickedHere} ticked` : ''})</span></strong><span className="pd-muted">{hint}</span>
        <span className="pd-probe-ticks">
          {foldable && !words.length && <Button type="button" variant="ghost" className="pd-button-sm" onClick={() => setShowKnown(value => !value)} aria-expanded={!folded}>{folded ? <><ChevronRight size={13} /> Show</> : <><ChevronDown size={13} /> Hide</>}</Button>}
          {!folded && <>
            <Button type="button" variant="ghost" className="pd-button-sm" onClick={() => tickAll(items, true)} disabled={busy || !items.length}>Tick all</Button>
            <Button type="button" variant="ghost" className="pd-button-sm" onClick={() => tickAll(items, false)} disabled={busy || !items.length}>Untick all</Button>
          </>}
        </span>
      </div>
      {!folded && items.map(listed => {
        const candidate = withCount(listed, requestsPerModel);
        const key = pairKey(candidate.group, candidate.model);
        // A plan's skipped models count here at once; they join `untestable` straight after.
        const why = cannotTest(candidate) ?? shown?.skipped.find(item => item.group === candidate.group && item.model === candidate.model)?.reason;
        const ticked = chosen.has(key) && !why;
        const later = ticked && !inFirstRun(candidate);
        return <label key={key} className={`pd-probe-row${why ? ' disabled' : ''}`}>
          <input type="checkbox" checked={ticked} disabled={Boolean(why) || busy} onChange={() => toggle(key)} />
          <span className="mono">{candidate.model}{why && <small className="pd-muted pd-block">{why}</small>}{later && <small className="pd-muted pd-block">Later run</small>}</span>
          <span className="pd-group">{candidate.group}</span>
          <span className="pd-muted">{candidate.requests} request{candidate.requests === 1 ? '' : 's'}</span>
          <span className="pd-muted pd-probe-cost">≈ {smallUsd(candidate.estimateUsd)}</span>
        </label>;
      })}
      {!folded && !items.length && <p className="pd-muted pd-probe-none">None match “{search.trim()}”.</p>}
    </div>;
  };

  const findSection = () => {
    if (!findable.length) return null;
    const groups = findable.filter(group => matches(group.group));
    const tick = (on: boolean) => setFindChosen(current => {
      const next = new Set(current);
      for (const group of groups) if (!on) next.delete(group.group); else if (!group.skip) next.add(group.group);
      return next;
    });
    return <div className="pd-probe-section" role="group" aria-labelledby={`${sectionId}-find`}>
      <div className="pd-probe-head">
        <strong><span id={`${sectionId}-find`}>Groups with no models listed</span> <span className="pd-muted">({words.length ? `${groups.length} of ${findable.length}` : findable.length})</span></strong>
        <span className="pd-muted">The panel’s price list names no model in these. Each is asked which models it serves.</span>
        <span className="pd-probe-ticks">
          <Button type="button" variant="ghost" className="pd-button-sm" onClick={() => tick(true)} disabled={busy || !groups.length}>Tick all</Button>
          <Button type="button" variant="ghost" className="pd-button-sm" onClick={() => tick(false)} disabled={busy || !groups.length}>Untick all</Button>
        </span>
      </div>
      {groups.map(group => <FindRow key={group.group} group={group} ticked={findChosen.has(group.group) && !group.skip} disabled={busy} later={findChosen.has(group.group) && Boolean(shown) && !(shown?.find ?? []).includes(group.group)} onToggle={() => toggleFind(group.group)} />)}
      {!groups.length && <p className="pd-muted pd-probe-none">None match “{search.trim()}”.</p>}
    </div>;
  };

  /** How many runs this Send is likely to take in all, the one in flight included. */
  const runsAbout = sending ? sending.runs + runsGuess(candidates.filter(candidate => sending.items.some(item => item.group === candidate.group && item.model === candidate.model)).map(candidate => withMeasure(withCount(candidate, sending.requestsPerModel), sending.measure)), sending.finds.length) : 0;
  const progress = sending && <div className="pd-banner pd-probe-progress" role="status">
    {finding ? <ScanSearch size={16} /> : <FlaskConical size={16} />}
    <div>
      <strong>Run {sending.runs} of about {runsAbout}</strong>
      <span>{doneSoFar(sending)} of {sending.total} done so far. {sending.stopAsked ? 'Stopping after this run.' : `Each run is worked out and sent like the first, until every ticked ${finding ? 'group is asked' : 'model is done'}.`}</span>
    </div>
    <Button type="button" variant="secondary" onClick={stop} disabled={sending.stopAsked}><Square size={13} /> Stop after this run</Button>
  </div>;

  const title = finding ? `Model discovery on ${upstream.name}` : `Test prices on ${upstream.name}`;
  const description = finding
    ? 'Asks the panel which models each group serves, for the groups whose models its price list does not name. No model is called, so nothing is paid.'
    : 'Sends a few tiny paid requests, then reads what the panel charged for them from its own logs. Prices appear within seconds instead of waiting for traffic.';
  return <Modal open={open} wide title={title} description={description} onClose={onClose} dismissDisabled={busy}
    footer={(result || outcome) && !sending
      ? <>
        {restCount > 0 && <button className="button button-secondary" onClick={again} disabled={Boolean(sendOff)} title={sendOff ?? `Back to the list with the ${restCount} ${finding ? `group${restCount === 1 ? '' : 's'} not asked` : `model${restCount === 1 ? '' : 's'} still without a price`} ticked`}>{finding ? <ScanSearch size={15} /> : <FlaskConical size={15} />} {againLabel} ({restCount})</button>}
        <button className="button button-primary" onClick={onClose}>Done</button>
      </>
      : <>
        {sending && <SendProgress tracking={tracked} {...(sending.about ? { aboutSeconds: sending.about } : {})} {...(runsAbout > 1 ? { prefix: `Run ${sending.runs} of about ${runsAbout}` } : {})}
          {...(tracked.busy ? {} : { waiting: sending.runs ? 'Working out the next run…' : 'Working out the run…' })} />}
        <button className="button button-secondary" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="button button-primary" onClick={run} disabled={!ready || !(selected.length || finds.length) || Boolean(sendOff)} title={sendOff}>{finding ? <ScanSearch size={15} /> : <FlaskConical size={15} />} {sendLabel}</button>
      </>}>
    <div className="pd-form pd-probe">
      {progress}
      {(!sending || tracked.state.phase !== 'sending') && <TrackedStatus state={tracked.state} onBack={tracked.reset} />}
      {candidatesQuery.isLoading ? <LoadingState shape="list" />
      : candidatesQuery.isError ? <ErrorState error={candidatesQuery.error} retry={() => void candidatesQuery.refetch()} />
      : (result || outcome) && !sending ? <>
        {stopped && <div className="pd-banner pd-banner-warning" role="status"><AlertTriangle size={16} /><div><strong>Not everything ticked was tested</strong><span>{stopped}</span></div></div>}
        {result && <ProbeResults result={result} unit={unit} scale={upstream.funding.unitsPerRawUnit} />}
        {result?.changeId && result.leftover && result.leftover.length > 0 && <div className="pd-banner pd-banner-warning" role="alert">
          <KeyRound size={16} />
          <div><strong>Temporary key{result.leftover.length === 1 ? '' : 's'} left on {upstream.name}: {result.leftover.map(item => item.name).join(', ')}</strong><span>It could not be deleted. Clean up deletes it and nothing else.</span></div>
          <Button variant="secondary" onClick={() => setCleaning(result.changeId)} disabled={Boolean(off)} title={off}><Wrench size={14} /> Clean up</Button>
        </div>}
        {outcome && <ChangeResult change={outcome} onChange={setOutcome} onFollowUp={next => next.mode === 'undo' ? setCleaning(next.change.id) : setFollowUp(next)} />}
      </>
      : finding ? <>
        <DailyFindLine upstream={upstream} daily={candidatesQuery.data?.daily} />
        {!findable.length && <p className="pd-muted">{upstream.platform === 'sub2api' ? 'The panel’s price list or channel list names the models of every group: there is nothing to find.' : 'Only Sub2API panels can be asked which models a group serves.'}</p>}
        {findable.length > 8 && <label className="search-field pd-search pd-probe-search"><Search size={15} /><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search groups" aria-label="Search groups" /></label>}
        {findSection()}
        {findable.length > 0 && <>
          <div className="pd-probe-summary">
            <div><span className="pd-muted">Groups to ask</span><strong>{finds.length}</strong><small className="pd-muted">{runs > 1 ? `in about ${runs} runs, one after another` : shown ? `about ${Math.max(1, Math.round(shown.aboutSeconds))} s` : ''}</small></div>
            <div><span className="pd-muted">Cost</span><strong>Free</strong><small className="pd-muted">no model is called</small></div>
          </div>
          {noneTestable && <p className="pd-hint">None of these groups can be asked.</p>}
          {runs > 1 && <p className="pd-hint pd-later">One run asks at most {FIND_GROUPS_PER_RUN} groups, so Send asks them all in about {runs} runs, one after another. You can stop after any run.</p>}
          <div className="pd-probe-keys">
            <KeyRound size={15} />
            <span>A temporary key named <code>kr-pt-…</code> is made in each group asked, through the panel’s own key settings, with the smallest spending cap, only to ask <code>GET /v1/models</code>. It is deleted straight after; one that cannot be deleted is listed as left over.</span>
          </div>
          {input && <TestPlanView plan={planShown} loading={plan.isFetching} error={plan.error} findOnly {...(runs > 1 ? { more: 'The runs after it are worked out and sent the same way.' } : {})} />}
        </>}
        <WritesOffNote reason={sendOff} />
        <TrialNote />
      </>
      : <>
        {candidates.length === 0 && <p className="pd-muted">This provider has no models to test yet. Sync it first{upstream.platform === 'sub2api' ? ', or use Model discovery for groups whose models its panel does not name' : ''}.</p>}
        {candidates.length > 0 && <label className="search-field pd-search pd-probe-search"><Search size={15} /><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search models or groups" aria-label="Search models or groups" /></label>}
        {upstream.platform === 'sub2api' && <FormatPicker upstream={upstream} candidates={candidates} disabled={busy || setFormat.isPending} onPick={pickFormat} error={setFormat.error} />}
        {section('missing', 'Missing prices', 'Not listed by the panel and no usable logs yet')}
        {section('spot_check', 'Check a listed price', 'The cheapest in each group: is the panel charging what it lists?')}
        {section('known', 'Prices already known', `Listed, checked or learned from requests. Tick any to test it again: ${requestsPerModel ? `${requestsPerModel} request${requestsPerModel === 1 ? '' : 's'}` : 'one request'} each.`)}
        {findable.some(group => group.empty && !group.skip) && <p className="pd-hint">{(() => { const empty = findable.filter(group => group.empty && !group.skip).length; return `${empty} group${empty === 1 ? ' names' : 's name'} no models, so none of ${empty === 1 ? 'its' : 'their'} models are here yet. Model discovery, on this provider’s page, asks the panel for them.`; })()}</p>}
        {candidates.length > 0 && <>
          <div className="pd-probe-summary">
            <div>
              <span className="pd-muted">Requests</span><strong>{requests}</strong><small className="pd-muted">{runs > 1 ? `in about ${runs} runs, one after another` : shown ? `about ${Math.max(1, Math.round(shown.aboutSeconds))} s` : ''}</small>
              <label className="pd-per-model"><small className="pd-muted">Per model</small>
                <select className="field-input" value={String(perModel)} disabled={busy} onChange={event => setPerModel(event.target.value === 'auto' ? 'auto' : Number(event.target.value))} aria-label="Requests per model"
                  title="Automatic sends each model what its price still needs: 2 where the panel’s logs show how it priced each request, more where the price has to be worked out from what each request cost.">
                  <option value="auto">Automatic</option>
                  {Array.from({ length: MAX_REQUESTS_PER_MODEL }, (_, index) => index + 1).map(count => <option key={count} value={count}>{count}</option>)}
                </select>
              </label>
            </div>
            <div><span className="pd-muted">Estimated cost</span><strong>{smallUsd(estimate)}</strong><small className="pd-muted">a ceiling, from official prices</small></div>
            <div><span className="pd-muted">Budget left today</span><strong className="pd-budget">{shown ? budgetText(shown) : '…'}</strong><small className="pd-muted">Panel balance {balance(candidatesQuery.data?.balanceUsd)}</small></div>
            <label><span className="pd-muted">Stop if it would cost over</span><span className="pd-amount"><span className="pd-amount-unit">$</span><input className="field-input" value={cap} disabled={busy} onChange={event => setCap(event.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" aria-label="Spend limit for this test" /></span><small className="pd-muted">for this whole Send, at most ${MAX_TEST_SPEND_USD}</small></label>
          </div>
          {!finding && candidates.some(candidate => candidate.measure) && <MeasureSwitch count={selected.filter(candidate => candidate.measure).length} requests={candidates.find(candidate => candidate.measure)?.measure?.requests ?? 0} on={measureOn} onChange={setMeasureOn} disabled={busy} />}
          {!finding && candidates.some(candidate => candidate.cacheable) && <CacheSwitch count={selected.filter(candidate => candidate.cacheable).length} on={findCache} onChange={setFindCache} disabled={busy} />}
          {noneTestable && <p className="pd-hint">None of these models can be tested this way yet.</p>}
          {runs > 1 && <p className="pd-hint pd-later">One run takes at most {PROBE_RUN_LIMITS.groups} groups and {PROBE_RUN_LIMITS.requests} requests, sent up to {atOnce} at a time, so Send tests everything ticked in about {runs} runs, one after another. You can stop after any run.</p>}
          <div className="pd-probe-keys">
            <KeyRound size={15} />
            <span>A temporary key named <code>kr-pt-…</code> (with this test’s id) is created in each group tested, through the {platformLabels[upstream.platform]} panel’s own key settings, with a spending cap. Temporary keys are always deleted afterwards; one that cannot be deleted is listed as left over.</span>
          </div>
          {input && <TestPlanView plan={planShown} loading={plan.isFetching} error={plan.error} {...(runs > 1 ? { more: 'The runs after it are worked out and sent the same way.' } : {})} />}
        </>}
        <WritesOffNote reason={sendOff} />
        <TrialNote />
        {capProblem && (selected.length > 0 || finds.length > 0) && <p className="pd-form-error" role="alert">{capProblem}</p>}
      </>}
    </div>
  </Modal>;
}

/** What one choice of format covers: every group of a type the dashboard does not know, or one group the panel gives no type. */
type FormatScope = Pick<TestFormat, 'type' | 'group'>;
const sameScope = (left: FormatScope, right: FormatScope) => left.type !== undefined ? left.type === right.type : right.type === undefined && left.group === right.group;
const API_NAMES: Record<TestRequestApi, { short: string; long: string }> = {
  messages: { short: 'Claude', long: 'Claude’s format (/v1/messages)' },
  chat_completions: { short: 'OpenAI', long: 'OpenAI’s format (/v1/chat/completions)' },
};
/** How strongly a format was picked, strongest first: yours, the logs, the model’s name, none. */
const PICK_RANK: Record<string, number> = { yours: 0, logs: 1, name: 2, none: 3 };

/** The candidates of each FormatScope: its groups, its models, how many cannot be tested yet, and the strongest pick among them. */
function formatScopes(candidates: ProbeCandidate[]) {
  type Scope = FormatScope & { key: string; groups: Set<string>; models: number; untested: number; byName: number; format: TestFormat };
  const scopes = new Map<string, Scope>();
  for (const candidate of candidates) {
    const format = candidate.format;
    if (!format || candidate.notServed) continue;
    const key = format.type !== undefined ? `type\u0000${format.type}` : `group\u0000${format.group ?? ''}`;
    let scope = scopes.get(key);
    if (!scope) scopes.set(key, scope = { key, ...(format.type !== undefined ? { type: format.type } : { group: format.group ?? '' }), groups: new Set(), models: 0, untested: 0, byName: 0, format });
    scope.groups.add(candidate.group);
    scope.models += 1;
    if (!format.api) scope.untested += 1;
    if (format.picked === 'name') scope.byName += 1;
    if (PICK_RANK[format.picked ?? 'none']! < PICK_RANK[scope.format.picked ?? 'none']!) scope.format = format;
  }
  return [...scopes.values()].sort((left, right) => right.untested - left.untested || right.models - left.models);
}

/**
 * Sub2API groups whose type the dashboard does not know (a panel's own type, such as “raccoon”), or that
 * have none: one line per type (or per such group), with Claude · OpenAI for every group of it (the
 * owner's ask, 10 Dec 2026). Picked by itself from the provider's logs when they show requests through
 * either format, else by each model's name; your choice wins over both, and Automatic forgets it.
 */
function FormatPicker({ upstream, candidates, disabled, onPick, error }: { upstream: Upstream; candidates: ProbeCandidate[]; disabled: boolean; onPick(scope: FormatScope, api: TestRequestApi | null): void; error: Error | null }) {
  const scopes = useMemo(() => formatScopes(candidates), [candidates]);
  if (!scopes.length) return null;
  return <div className="pd-probe-formats" role="group" aria-label="Formats of group types the dashboard doesn’t know">
    <div className="pd-probe-head">
      <strong>Group types the dashboard doesn’t know</strong>
      <span className="pd-muted">Test requests go in Claude’s format (/v1/messages) or OpenAI’s (/v1/chat/completions). A choice covers every group of that type on {upstream.name}.</span>
    </div>
    {scopes.map(scope => {
      const { format } = scope;
      const chosen = format.picked === 'yours' || format.picked === 'logs' ? format.api : null;
      const name = scope.type !== undefined ? `“${scope.type}”` : `“${scope.group}” (no type given)`;
      const status = format.picked === 'yours' ? `Your choice: ${API_NAMES[format.api!].long}.`
        : format.picked === 'logs' ? `Picked from ${upstream.name}’s logs: requests in “${format.seenIn}” came in as ${API_NAMES[format.api!].long}.`
        : scope.untested ? `Not picked yet: ${scope.untested} model${scope.untested === 1 ? '' : 's'} can’t be tested until you choose.${scope.byName ? ' Claude and OpenAI models go by their name meanwhile.' : ''}`
        : 'Going by each model’s name: Claude models in Claude’s format, OpenAI models in OpenAI’s.';
      return <div key={scope.key} className="pd-probe-format">
        <span><strong className="mono">{name}</strong> <span className="pd-muted">{scope.groups.size} group{scope.groups.size === 1 ? '' : 's'} · {scope.models} model{scope.models === 1 ? '' : 's'}</span><small className="pd-muted pd-block">{status}</small></span>
        <span className="pd-probe-format-pick">
          <span className="pd-role" role="radiogroup" aria-label={`Format for ${name}`}>
            {(['messages', 'chat_completions'] as const).map(api => <button key={api} type="button" role="radio" aria-checked={chosen === api} className={`on${chosen === api ? ' active' : ''}`}
              disabled={disabled} title={API_NAMES[api].long} onClick={() => { if (format.picked !== 'yours' || format.api !== api) onPick(scope, api); }}>{API_NAMES[api].short}</button>)}
          </span>
          {format.picked === 'yours' && <Button type="button" variant="ghost" className="pd-button-sm" disabled={disabled} onClick={() => onPick(scope, null)} title="Forget your choice: the logs or each model’s name pick again">Automatic</Button>}
        </span>
      </div>;
    })}
    {error && <p className="pd-form-error" role="alert">{error.message}</p>}
  </div>;
}

/** A group whose models the panel lists nowhere: tick to ask it which models it serves. */
function FindRow({ group, ticked, disabled, later, onToggle }: { group: FindableGroup; ticked: boolean; disabled: boolean; later: boolean; onToggle(): void }) {
  const status = group.skip ?? (group.found ? `Found ${group.found.count} model${group.found.count === 1 ? '' : 's'} on ${dateTime(group.found.at)}: asking again refreshes them` : group.empty ? 'No models known yet' : 'Only models seen in its logs');
  return <label className={`pd-probe-row pd-find-row${group.skip ? ' disabled' : ''}`}>
    <input type="checkbox" checked={ticked} disabled={Boolean(group.skip) || disabled} onChange={onToggle} />
    <span><span className="pd-group">{group.group}</span><small className="pd-muted pd-block">{status}</small>{later && ticked && <small className="pd-muted pd-block">Later run</small>}</span>
    <span className="pd-muted pd-probe-cost">free</span>
  </label>;
}

/**
 * Model discovery: whether the daily discovery runs by itself (UpstreamsMeta.findModelsDaily),
 * and if not why, with its last result and when the next is due.
 */
function DailyFindLine({ upstream, daily }: { upstream: Upstream; daily: ProbePlan['daily'] }) {
  const meta = useUpstreamsMeta().data;
  if (!daily || !meta) return null;
  const trial = meta.trial;
  const offWhy = meta.mode !== 'live' ? 'in demo mode nothing runs by itself'
    : !meta.background ? 'background work is off (UPSTREAMS_BACKGROUND)'
    : !meta.writes ? 'changes are off (ENABLE_UPSTREAM_WRITES)'
    : !meta.findModelsDaily ? 'UPSTREAMS_FIND_MODELS_DAILY is off, or price tests or Sub2API panels are left out of the write lists'
    : trial && !trial.providers.includes(upstream.id) ? `${upstream.name} isn’t on the trial list (UPSTREAMS_WRITE_ALLOW)`
    : null;
  const last = daily.last;
  const lastText = last && (last.ok
    ? `Last daily discovery ${dateTime(last.at)}: ${last.groups ? `asked ${last.groups} group${last.groups === 1 ? '' : 's'}, models found in ${last.found}` : 'nothing to ask'}.`
    : `The last daily discovery, ${dateTime(last.at)}, stopped: ${last.message ?? 'it did not finish'}`);
  return <p className="pd-hint pd-daily-find">
    <ScanSearch size={14} />
    <span>{offWhy ? `Not asked by itself every day: ${offWhy}.` : `Asked by itself once a day${daily.nextAt ? `, next ${dateTime(daily.nextAt)}` : ''}.`}{lastText ? ` ${lastText}` : ''}</span>
  </p>;
}

/**
 * A tested model's requests that the panel billed far more tokens than they
 * had (its own log rows: input in all at twice the request's size and 1,000
 * more, or output past max_tokens), in the caution colour under its result.
 */
export function BilledNote({ billed }: { billed: Pick<BilledTokens, 'note'> }) {
  return <small className="pd-text-warning pd-block pd-billed-note">{billed.note}</small>;
}

/**
 * What the tests sent, were charged and found. The charge is only what the
 * panel shows (its log rows, or the temporary key's own counter); when a
 * reply never finished and neither shows it yet, it says "Not known yet"
 * and why, with the keys' spending caps as the limit it could not pass.
 * Each price is the one now used: what the logs charge when they disagree
 * with the price list (a warning, with the list on hover), else the list or
 * the price the logs work out to. Keys that could not be deleted and
 * marketplace notes are listed under it.
 */
export function ProbeResults({ result, unit, scale }: { result: ProbeResult; unit: 'USD' | 'CNY'; scale: number }) {
  const panel = (prices: PriceComponents) => prices.perRequest !== undefined ? `${amount(prices.perRequest * scale, unit)} / call` : `${amount(prices.input === undefined ? undefined : prices.input * scale, unit)} · ${amount(prices.output === undefined ? undefined : prices.output * scale, unit)}`;
  const left = result.leftover?.length ?? 0;
  const spend = result.spend;
  const pending = spend?.state === 'pending';
  // Looked for in the logs for 7 days without showing: closed as not known, with what the rows showed.
  const notKnown = spend?.state === 'unknown';
  const unsure = pending || notKnown;
  const source = spend?.from.includes('counter') ? 'from the key’s own counter' : spend?.from.includes('logs') ? 'from the panel’s logs' : undefined;
  return <>
    <div className="pd-probe-summary">
      <div><span className="pd-muted">Requests sent</span><strong>{result.requests}</strong></div>
      <div><span className="pd-muted">Panel charged</span>
        <strong>{pending ? 'Not known yet' : notKnown ? 'Not known' : amount(result.spentRaw * scale, unit)}</strong>
        {unsure ? result.spentRaw > 0 && <small className="pd-muted">{amount(result.spentRaw * scale, unit)} {pending ? 'so far' : 'shown'}</small> : source && <small className="pd-muted">{source}</small>}
      </div>
      <div><span className="pd-muted">Real cost</span>
        <strong>{pending ? 'Not known yet' : notKnown ? 'Not known' : smallUsd(result.spentUsd)}</strong>
        {pending && <small className="pd-muted">{spend.why}{spend.capUsd ? ` Up to ${smallUsd(spend.capUsd)}, the spending limit set on the panel.` : ''}</small>}
        {notKnown && <small className="pd-muted">{spend.why}</small>}
      </div>
      <div><span className="pd-muted">Temporary keys</span><strong>{result.keys.created.length}</strong><small className={left ? 'pd-text-warning' : 'pd-muted'}>{left ? `${left} left over` : result.keys.deleted || result.leftover ? 'deleted again' : 'kept'}</small></div>
    </div>
    {result.found && result.found.length > 0 && <table className="pd-mini-table pd-found-table">
      <thead><tr><th>Group</th><th>Models the panel named</th></tr></thead>
      <tbody>{result.found.map(item => <tr key={item.group}>
        <td><span className="pd-group">{item.group}</span></td>
        <td>{item.ok
          ? <><span className="pd-result ok"><CheckCircle2 size={14} /> {item.message}</span><small className="pd-muted pd-block mono">{item.models.slice(0, 12).join(', ')}{item.models.length > 12 ? ` and ${item.models.length - 12} more` : ''}</small></>
          : <span className="pd-result failed"><XCircle size={14} /> {item.message}</span>}</td>
      </tr>)}</tbody>
    </table>}
    {result.found?.some(item => item.ok) && <p className="pd-hint">Models found this way show on the Groups &amp; prices tab without a price, and in Test prices under Missing prices: test them to learn their prices.</p>}
    {result.items.length > 0 && <table className="pd-mini-table">
      <thead><tr><th>Model</th><th>Group</th><th>Result</th><th className="align-right">Price used (per 1M)</th><th className="align-right">Real cost (USD)</th></tr></thead>
      <tbody>{result.items.map(item => <tr key={`${item.group}/${item.model}`}>
        <td className="mono">{item.model}</td>
        <td><span className="pd-group">{item.group}</span></td>
        <td>{!item.ok ? <span className="pd-result failed"><XCircle size={14} /> {item.message}</span> : item.charged ? <span className="pd-result warning"><AlertTriangle size={14} /> {item.message}</span> : <span className="pd-result ok"><CheckCircle2 size={14} /> {item.message}</span>}{item.cache && <small className="pd-block pd-muted">{item.cache}</small>}{item.billed && <BilledNote billed={item.billed} />}</td>
        <td className="align-right mono" title={item.charged && item.listed ? `Listed at ${panel(item.listed)}` : undefined}>{item.charged ? panel(item.charged) : item.listed ? panel(item.listed) : '—'}</td>
        <td className="align-right mono">{item.real ? (item.real.perRequest !== undefined ? `${usd(item.real.perRequest)} / call` : `${usd(item.real.input)} · ${usd(item.real.output)}`) : '—'}</td>
      </tr>)}</tbody>
    </table>}
    {result.marketplace?.map(note => <p key={note} className="pd-plan-warning pd-marketplace-note"><Store size={14} /><span>{note}</span></p>)}
    <p className="pd-hint">Prices found this way are marked “From test requests” on this provider’s Groups &amp; prices tab, and listed prices a test agreed with “Listed · confirmed by test”. Both feed your margins straight away.</p>
  </>;
}
