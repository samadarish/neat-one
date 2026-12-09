import { useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, FlaskConical, KeyRound, Store, Wrench, XCircle } from 'lucide-react';
import { DEFAULT_SPEND_LIMITS, MAX_TEST_SPEND_USD, PROBE_RUN_LIMITS, platformLabels, spendLimitsOf, type AppliedChange, type BilledTokens, type PriceComponents, type ProbeCandidate, type ProbeResult, type ProbeRunPlan, type TestSpend, type Upstream } from '@kineticrouter/portal-contract/upstreams';
import { Modal } from '../../components/Modal';
import { Button, ErrorState, LoadingState } from '../../components/Ui';
import { WritesOffNote } from './Layout';
import { ChangeSteps, TrialNote } from './ChangeSteps';
import { ChangeResult, TrackedStatus, type FollowUp } from './ChangeRun';
import { FollowUpModal, UndoModal } from './UndoModal';
import type { Notify } from './Toast';
import { useTrackedSend } from '../lib/changes';
import { changesApi, useChangeOff, useDashboardMode, useProbePlan, useProbeRunPlan, useSettings } from '../lib/upstreams';
import { amount, balance, usd } from '../lib/format';

const pairKey = (group: string, model: string) => `${group}\u0000${model}`;

/**
 * The most models one price-test plan or Send may carry. The server refuses more
 * (probeItemsSchema in packages/portal-contract/src/upstreams.ts, `.max(50)`), so
 * the dialog sends the first 50 ticked and leaves the rest for a later run.
 */
export const MAX_PROBE_ITEMS = 50;

/**
 * Until the server answers: the ticked models one run would take, in order,
 * within PROBE_RUN_LIMITS' provider groups and requests. The server also keeps
 * a run to about 60 s, so its answer, which replaces this, may take fewer.
 */
function firstRunGuess(items: ProbeCandidate[]): ProbeCandidate[] {
  const groups = new Set<string>();
  const run: ProbeCandidate[] = [];
  let requests = 0;
  for (const item of items) {
    const fits = !item.skip && (groups.has(item.group) || groups.size < PROBE_RUN_LIMITS.groups) && requests + item.requests <= PROBE_RUN_LIMITS.requests;
    if (!fits) continue;
    run.push(item);
    groups.add(item.group);
    requests += item.requests;
  }
  return run;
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
export function TestPlanView({ plan, loading, error }: { plan?: ProbeRunPlan; loading: boolean; error?: Error | null }) {
  const { live } = useDashboardMode();
  if (error) return <p className="pd-form-error" role="alert">{error.message}</p>;
  if (!plan) return loading ? <LoadingState shape="list" label="Working out the requests" /> : null;
  return <section className={`pd-plan${loading ? ' loading' : ''}`} aria-busy={loading}>
    {plan.blocked && <div className="pd-banner pd-banner-danger" role="alert"><AlertTriangle size={16} /><div><strong>This cannot run yet</strong><span>{plan.blocked}</span></div></div>}
    <div className="pd-plan-head"><h3>What Send will do</h3><span className="pd-muted">{plan.steps.length} request{plan.steps.length === 1 ? '' : 's'} in this order, about {Math.max(1, Math.round(plan.aboutSeconds))} s. Reading what the panel charged and deleting the temporary keys run even if a test fails.</span></div>
    {plan.steps.length > 0 && <ChangeSteps steps={plan.steps} />}
    {plan.warnings.map(warning => <p key={warning} className="pd-plan-warning"><AlertTriangle size={14} /><span>{warning}</span></p>)}
    {plan.steps.length > 0 && !live && <p className="pd-hint">In this demo nothing is sent: the panel’s answers and logs are simulated.</p>}
  </section>;
}

/**
 * Price tests: a few tiny paid requests through a temporary key in each group,
 * then the panel's own logs are read straight back. Fills prices the panel does
 * not list, and checks that listed prices are what is really charged. The run
 * is worked out again on every tick, and Send sends the run shown. At most
 * MAX_PROBE_ITEMS ticked models go to the server, in the order listed; the
 * server tests the first few that fit one run, and the rest wait for the next.
 * Models the server says it cannot test are unticked for the rest of the
 * dialog, so their places go to models it can.
 */
export function ProbeModal({ upstream, open, onClose, onDone, onNotice }: { upstream: Upstream; open: boolean; onClose(): void; onDone(message: string): void; onNotice?: Notify }) {
  const candidatesQuery = useProbePlan(upstream.id, open);
  const off = useChangeOff('price_test', [upstream.platform]);
  // Send also stops for trial mode; Clean up never does (the server decides it).
  const { trialOff } = useDashboardMode();
  const sendOff = off ?? trialOff('price_test', { providers: [{ id: upstream.id, name: upstream.name }] });
  const defaultLimit = useDefaultLimit();
  const sectionId = useId();
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  // Models a plan came back with in `skipped` (the server cannot test them this way), with its reason.
  const [untestable, setUntestable] = useState<Map<string, string>>(() => new Map());
  const [cap, setCap] = useState(defaultLimit);
  const [result, setResult] = useState<ProbeResult>();
  const [outcome, setOutcome] = useState<AppliedChange>();
  const [followUp, setFollowUp] = useState<FollowUp>();
  const [cleaning, setCleaning] = useState<string>();
  const tracked = useTrackedSend<ProbeResult>(done => {
    if (done.result) {
      setResult(done.result);
      const found = done.result.items.filter(item => item.ok).length;
      const left = done.result.leftover?.length ?? 0;
      onDone(`${found} of ${done.result.items.length} test${done.result.items.length === 1 ? '' : 's'} on ${upstream.name} worked. ${chargeSentence(done.result.spend, done.result.spentUsd, upstream.name)}${left ? ` ${left} temporary key${left === 1 ? ' was' : 's were'} not deleted: the change log offers Clean up.` : ''}`);
    } else if (done.change) setOutcome(done.change);
  });

  useEffect(() => {
    if (!open) return;
    setResult(undefined); setOutcome(undefined); setFollowUp(undefined); setCleaning(undefined); tracked.reset(); setCap(defaultLimit); setUntestable(new Map());
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (open && candidatesQuery.data) setChosen(new Set(candidatesQuery.data.candidates.filter(candidate => candidate.reason === 'missing' && !candidate.skip).map(candidate => pairKey(candidate.group, candidate.model))));
  }, [open, candidatesQuery.data]);

  /** Why a model cannot be tested this way: from the list, or from a plan's `skipped`. */
  const cannotTest = (candidate: ProbeCandidate) => candidate.skip ?? untestable.get(pairKey(candidate.group, candidate.model));
  const candidates = candidatesQuery.data?.candidates ?? [];
  // Ticked models that can be tested, in the order the dialog lists them: missing prices, then spot checks.
  const selected = useMemo(() => {
    const all = candidatesQuery.data?.candidates ?? [];
    return [...all.filter(candidate => candidate.reason === 'missing'), ...all.filter(candidate => candidate.reason === 'spot_check')]
      .filter(candidate => chosen.has(pairKey(candidate.group, candidate.model)) && !candidate.skip && !untestable.has(pairKey(candidate.group, candidate.model)));
  }, [candidatesQuery.data, chosen, untestable]);
  // The server takes at most MAX_PROBE_ITEMS; the ones after them wait for a later run.
  const sent = useMemo(() => selected.slice(0, MAX_PROBE_ITEMS), [selected]);
  const beyond = useMemo(() => new Set(selected.slice(MAX_PROBE_ITEMS).map(candidate => pairKey(candidate.group, candidate.model))), [selected]);
  const capProblem = spendLimitProblem(cap);
  const input = useMemo(() => open && !result && sent.length && !capProblem ? { items: sent.map(candidate => ({ group: candidate.group, model: candidate.model })), maxSpendUsd: Number(cap) } : null, [open, result, sent, capProblem, cap]);
  const plan = useProbeRunPlan(upstream.id, input);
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
  const inRun = (candidate: { group: string; model: string }) => !shown || shown.items.some(item => item.group === candidate.group && item.model === candidate.model);
  // What this run really sends: the server's run once it answers, else a guess within the same limits.
  const thisRun = shown ? sent.filter(inRun) : firstRunGuess(sent);
  const requests = thisRun.reduce((sum, candidate) => sum + candidate.requests, 0);
  const waiting = (shown?.later.length ?? 0) + beyond.size;
  // The hint under the summary says how many wait for a later run, so the server's own "first N of M" is left out.
  const planShown = shown && { ...shown, warnings: shown.warnings.filter(warning => !warning.startsWith('Testing the first ')) };
  const ready = Boolean(current?.hash && !current.blocked && current.items.length) && !tracked.busy && !sendOff;
  const toggle = (key: string) => setChosen(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  /** Ticks or unticks every model in one section. Models that cannot be tested this way stay unticked. */
  const tickAll = (items: ProbeCandidate[], on: boolean) => setChosen(current => {
    const next = new Set(current);
    for (const candidate of items) {
      const key = pairKey(candidate.group, candidate.model);
      if (!on) next.delete(key);
      else if (!cannotTest(candidate)) next.add(key);
    }
    return next;
  });
  const noneTestable = candidates.length > 0 && candidates.every(candidate => cannotTest(candidate));
  const unit = upstream.funding.unit;
  const busy = tracked.busy;

  const run = () => {
    if (!input || !current?.hash || !ready) return;
    const body = { ...input, planHash: current.hash };
    tracked.send(clientToken => changesApi.probe(upstream.id, { ...body, clientToken }));
  };

  if (open && followUp && onNotice) return <FollowUpModal followUp={followUp} onClose={onClose} onNotice={onNotice} />;
  if (open && cleaning) return <UndoModal change={{ id: cleaning, title: `Price tests on ${upstream.name}` }} onClose={onClose} onNotice={onNotice ?? (message => onDone(message))} />;

  const section = (reason: 'missing' | 'spot_check', title: string, hint: string) => {
    const items = candidates.filter(candidate => candidate.reason === reason);
    if (!items.length) return null;
    return <div className="pd-probe-section" role="group" aria-labelledby={`${sectionId}-${reason}`}>
      <div className="pd-probe-head">
        <strong id={`${sectionId}-${reason}`}>{title}</strong><span className="pd-muted">{hint}</span>
        <span className="pd-probe-ticks">
          <Button type="button" variant="ghost" className="pd-button-sm" onClick={() => tickAll(items, true)} disabled={busy}>Tick all</Button>
          <Button type="button" variant="ghost" className="pd-button-sm" onClick={() => tickAll(items, false)} disabled={busy}>Untick all</Button>
        </span>
      </div>
      {items.map(candidate => {
        const key = pairKey(candidate.group, candidate.model);
        // A plan's skipped models count here at once; they join `untestable` straight after.
        const why = cannotTest(candidate) ?? shown?.skipped.find(item => item.group === candidate.group && item.model === candidate.model)?.reason;
        const ticked = chosen.has(key) && !why;
        const later = ticked && (beyond.has(key) || !inRun(candidate));
        return <label key={key} className={`pd-probe-row${why ? ' disabled' : ''}`}>
          <input type="checkbox" checked={ticked} disabled={Boolean(why) || busy} onChange={() => toggle(key)} />
          <span className="mono">{candidate.model}{why && <small className="pd-muted pd-block">{why}</small>}{later && <small className="pd-muted pd-block">Next run</small>}</span>
          <span className="pd-group">{candidate.group}</span>
          <span className="pd-muted">{candidate.requests} request{candidate.requests === 1 ? '' : 's'}</span>
          <span className="pd-muted pd-probe-cost">≈ {smallUsd(candidate.estimateUsd)}</span>
        </label>;
      })}
    </div>;
  };

  return <Modal open={open} wide title={`Test prices on ${upstream.name}`} description="Sends a few tiny paid requests, then reads what the panel charged for them from its own logs. Prices appear within seconds instead of waiting for traffic." onClose={onClose} dismissDisabled={busy}
    footer={result || outcome
      ? <button className="button button-primary" onClick={onClose}>Done</button>
      : <>
        <button className="button button-secondary" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="button button-primary" onClick={run} disabled={!ready || !selected.length || Boolean(sendOff)} title={sendOff}><FlaskConical size={15} /> {busy ? 'Sending test requests…' : `Send ${requests} test request${requests === 1 ? '' : 's'}`}</button>
      </>}>
    <div className="pd-form pd-probe">
      <TrackedStatus state={tracked.state} onBack={tracked.reset} />
      {candidatesQuery.isLoading ? <LoadingState shape="list" />
      : candidatesQuery.isError ? <ErrorState error={candidatesQuery.error} retry={() => void candidatesQuery.refetch()} />
      : result ? <>
        <ProbeResults result={result} unit={unit} scale={upstream.funding.unitsPerRawUnit} />
        {result.changeId && result.leftover && result.leftover.length > 0 && <div className="pd-banner pd-banner-warning" role="alert">
          <KeyRound size={16} />
          <div><strong>Temporary key{result.leftover.length === 1 ? '' : 's'} left on {upstream.name}: {result.leftover.map(item => item.name).join(', ')}</strong><span>It could not be deleted. Clean up deletes it and nothing else.</span></div>
          <Button variant="secondary" onClick={() => setCleaning(result.changeId)} disabled={Boolean(off)} title={off}><Wrench size={14} /> Clean up</Button>
        </div>}
      </>
      : outcome ? <ChangeResult change={outcome} onChange={setOutcome} onFollowUp={next => next.mode === 'undo' ? setCleaning(next.change.id) : setFollowUp(next)} />
      : <>
        {candidates.length === 0 && <p className="pd-muted">Every price on this panel is already known and checked. Nothing to test.</p>}
        {section('missing', 'Missing prices', 'Not listed by the panel and no usable logs yet')}
        {section('spot_check', 'Check a listed price', 'One per group: is the panel charging what it lists?')}
        {candidates.length > 0 && <>
          <div className="pd-probe-summary">
            <div><span className="pd-muted">Requests</span><strong>{requests}</strong>{shown && <small className="pd-muted">about {Math.max(1, Math.round(shown.aboutSeconds))} s</small>}</div>
            <div><span className="pd-muted">Estimated cost</span><strong>{smallUsd(shown?.estimateUsd ?? thisRun.reduce((sum, candidate) => sum + candidate.estimateUsd, 0))}</strong><small className="pd-muted">a ceiling, from official prices</small></div>
            <div><span className="pd-muted">Budget left today</span><strong className="pd-budget">{shown ? budgetText(shown) : '…'}</strong><small className="pd-muted">Panel balance {balance(candidatesQuery.data?.balanceUsd)}</small></div>
            <label><span className="pd-muted">Stop if it would cost over</span><span className="pd-amount"><span className="pd-amount-unit">$</span><input className="field-input" value={cap} disabled={busy} onChange={event => setCap(event.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" aria-label="Spend limit for this test" /></span><small className="pd-muted">at most ${MAX_TEST_SPEND_USD} a test</small></label>
          </div>
          {noneTestable && <p className="pd-hint">None of these models can be tested this way yet.</p>}
          {shown && shown.items.length > 0 && waiting > 0 && <p className="pd-hint pd-later">Testing the first {shown.items.length}; run again for the rest ({waiting} more).</p>}
          <div className="pd-probe-keys">
            <KeyRound size={15} />
            <span>A temporary key named <code>kr-pt-…</code> (with this test’s id) is created in each group tested, through the {platformLabels[upstream.platform]} panel’s own key settings, with a spending cap. Temporary keys are always deleted afterwards; one that cannot be deleted is listed as left over.</span>
          </div>
          {input && <TestPlanView plan={planShown} loading={plan.isFetching} error={plan.error} />}
        </>}
        <WritesOffNote reason={sendOff} />
        <TrialNote />
        {capProblem && selected.length > 0 && <p className="pd-form-error" role="alert">{capProblem}</p>}
      </>}
    </div>
  </Modal>;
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
    <table className="pd-mini-table">
      <thead><tr><th>Model</th><th>Group</th><th>Result</th><th className="align-right">Price used (per 1M)</th><th className="align-right">Real cost (USD)</th></tr></thead>
      <tbody>{result.items.map(item => <tr key={`${item.group}/${item.model}`}>
        <td className="mono">{item.model}</td>
        <td><span className="pd-group">{item.group}</span></td>
        <td>{!item.ok ? <span className="pd-result failed"><XCircle size={14} /> {item.message}</span> : item.charged ? <span className="pd-result warning"><AlertTriangle size={14} /> {item.message}</span> : <span className="pd-result ok"><CheckCircle2 size={14} /> {item.message}</span>}{item.billed && <BilledNote billed={item.billed} />}</td>
        <td className="align-right mono" title={item.charged && item.listed ? `Listed at ${panel(item.listed)}` : undefined}>{item.charged ? panel(item.charged) : item.listed ? panel(item.listed) : '—'}</td>
        <td className="align-right mono">{item.real ? (item.real.perRequest !== undefined ? `${usd(item.real.perRequest)} / call` : `${usd(item.real.input)} · ${usd(item.real.output)}`) : '—'}</td>
      </tr>)}</tbody>
    </table>
    {result.marketplace?.map(note => <p key={note} className="pd-plan-warning pd-marketplace-note"><Store size={14} /><span>{note}</span></p>)}
    <p className="pd-hint">Prices found this way are marked “From test requests” on this provider’s Groups &amp; prices tab, and listed prices a test agreed with “Listed · confirmed by test”. Both feed your margins straight away.</p>
  </>;
}
