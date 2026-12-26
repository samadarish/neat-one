import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Gauge } from 'lucide-react';
import { MAX_TEST_SPEND_USD, type AppliedChange, type BilledTokens, type GroupModelPrice, type TestSpend, type Upstream } from '@kineticrouter/portal-contract/upstreams';
import { blended } from '@kineticrouter/upstream-client';
import { Modal } from '../../components/Modal';
import { LoadingState } from '../../components/Ui';
import { WritesOffNote } from './Layout';
import { TrialNote } from './ChangeSteps';
import { ChangeResult, TrackedStatus, type FollowUp } from './ChangeRun';
import { FollowUpModal } from './UndoModal';
import { TestPlanView, budgetText, chargeSentence, smallUsd, spendLimitProblem, useDefaultLimit } from './ProbeModal';
import type { Notify } from './Toast';
import { useTrackedSend } from '../lib/changes';
import { changesApi, useChangeOff, useDashboardMode, useSpeedTestPlan, useUpstream } from '../lib/upstreams';
import { hostLabel } from '../lib/addresses';
import { SendProgress } from './SendProgress';

/** Cheapest first, so the default model costs least. Unpriced models last. */
const costOf = (price: GroupModelPrice): number => (price.real ? price.real.perRequest ?? blended(price.real, { input: 3, output: 1 }) : null) ?? Infinity;

/**
 * The model speed test of a provider's API addresses (5.4): three one-token
 * streamed requests per address through a temporary key with a spending cap,
 * timed to the first byte. A change like a price test: previewed with its
 * requests, its cost and today's budget, and sent as shown. Done, it says
 * which address was fastest and what it cost in a notice; when the panel
 * billed far more tokens than the requests had, the dialog stays open to
 * say so first.
 */
export function SpeedTestModal({ upstream, open, onClose, onNotice }: { upstream: Upstream; open: boolean; onClose(): void; onNotice: Notify }) {
  const detail = useUpstream(upstream.id);
  const changesOff = useChangeOff('price_test', [upstream.platform]);
  const { trialOff } = useDashboardMode();
  // Off for trial mode too when this provider is not on its list: every request of the test goes to its panel.
  const off = changesOff ?? trialOff('price_test', { providers: [{ id: upstream.id, name: upstream.name }] });
  const defaultLimit = useDefaultLimit();
  const [group, setGroup] = useState('');
  const [model, setModel] = useState('');
  const [cap, setCap] = useState(defaultLimit);
  const [outcome, setOutcome] = useState<AppliedChange>();
  const [followUp, setFollowUp] = useState<FollowUp>();
  const [finished, setFinished] = useState<{ text: string; billed: BilledTokens }>();
  const tracked = useTrackedSend<Upstream & { changeId?: string; spentUsd?: number; spend?: TestSpend; billed?: BilledTokens }>(done => {
    if (done.result) {
      const fastest = done.result.route.fastest;
      // What the panel charged for it, or that it is not known yet (never the key's cap).
      const charge = done.result.spend || done.result.spentUsd !== undefined ? ` ${chargeSentence(done.result.spend, done.result.spentUsd ?? 0, upstream.name)}` : '';
      const text = `${fastest ? `Fastest to the first token: ${hostLabel(fastest)}.` : 'No address answered every request.'}${charge}`;
      // Billed far more tokens than the requests had: said in the dialog, where it stays until read.
      if (done.result.billed) { setFinished({ text, billed: done.result.billed }); return; }
      onNotice(text, undefined, fastest ? 'info' : 'warning');
      onClose();
    } else if (done.change) setOutcome(done.change);
  });
  const busy = tracked.busy;

  // Models with a known price that the panel has not said it does not serve there.
  const prices = useMemo(() => (detail.data?.prices ?? []).filter(price => (price.source !== 'missing' || price.real) && !price.notServed), [detail.data]);
  const groups = useMemo(() => [...new Set(prices.map(price => price.group))], [prices]);
  const models = useMemo(() => prices.filter(price => price.group === group).sort((left, right) => costOf(left) - costOf(right)), [prices, group]);

  useEffect(() => {
    if (!open) return;
    setOutcome(undefined); setFollowUp(undefined); setFinished(undefined); tracked.reset(); setCap(defaultLimit);
    const cheapest = [...prices].sort((left, right) => costOf(left) - costOf(right))[0];
    setGroup(cheapest?.group ?? ''); setModel(cheapest?.model ?? '');
  }, [open, prices.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps

  const capProblem = spendLimitProblem(cap);
  const input = useMemo(() => open && !outcome && !finished && group && model && !capProblem ? { group, model, maxSpendUsd: Number(cap) } : null, [open, outcome, finished, group, model, capProblem, cap]);
  const plan = useSpeedTestPlan(upstream.id, input);
  const shown = input ? plan.data : undefined;
  const current = shown && !plan.isFetching && !plan.isPlaceholderData && !plan.isError ? shown : undefined;
  const ready = Boolean(input && current?.hash && !current.blocked) && !busy && !off;
  const run = () => {
    if (!input || !current?.hash || !ready) return;
    const body = { ...input, planHash: current.hash };
    tracked.send(clientToken => changesApi.speedTest(upstream.id, { ...body, clientToken }));
  };

  if (open && followUp) return <FollowUpModal followUp={followUp} onClose={onClose} onNotice={onNotice} />;
  return <Modal open={open} wide title={`Test the speed of ${upstream.name} with a model`} description={`Three one-token requests to each of its ${upstream.routes.length} API address${upstream.routes.length === 1 ? '' : 'es'}, timed to the first token, through a temporary key with a spending cap.`} onClose={onClose} dismissDisabled={busy}
    footer={outcome || finished ? <button className="button button-primary" onClick={onClose}>Done</button> : <>
      <SendProgress tracking={tracked} {...(shown ? { aboutSeconds: shown.aboutSeconds } : {})} />
      <button className="button button-secondary" onClick={onClose} disabled={busy}>Cancel</button>
      <button className="button button-primary" onClick={run} disabled={!ready || Boolean(off)} title={off}><Gauge size={15} /> {busy ? 'Testing…' : 'Send'}</button>
    </>}>
    <div className="pd-form pd-probe">
      <TrackedStatus state={tracked.state} onBack={tracked.reset} />
      {outcome ? <ChangeResult change={outcome} onChange={setOutcome} onFollowUp={setFollowUp} />
      : finished ? <>
        <p>{finished.text}</p>
        <p className="pd-plan-warning"><AlertTriangle size={14} /><span><span className="mono">{finished.billed.model}</span> in {finished.billed.group}: {finished.billed.note}</span></p>
      </>
      : detail.isLoading ? <LoadingState shape="form" />
      : !groups.length ? <p className="pd-muted">No model with a known price yet: sync the provider first.</p>
      : <>
        <div className="pd-setup-pick">
          <label className="pd-field"><span>Provider group</span>
            <select className="compact-select" value={group} disabled={busy} onChange={event => { setGroup(event.target.value); setModel(prices.filter(price => price.group === event.target.value).sort((left, right) => costOf(left) - costOf(right))[0]?.model ?? ''); }}>
              {groups.map(name => <option key={name} value={name}>{name}</option>)}
            </select></label>
          <label className="pd-field"><span>Model</span>
            <select className="compact-select" value={model} disabled={busy} onChange={event => setModel(event.target.value)}>
              {models.map(price => <option key={price.model} value={price.model}>{price.model}</option>)}
            </select></label>
          <label className="pd-field"><span>Stop if it would cost over</span>
            <span className="pd-amount"><span className="pd-amount-unit">$</span><input className="field-input" value={cap} disabled={busy} onChange={event => setCap(event.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" aria-label="Spend limit for this test" /></span></label>
        </div>
        <div className="pd-probe-summary">
          <div><span className="pd-muted">Requests</span><strong>{upstream.routes.length * 3}</strong><small className="pd-muted">{shown ? `about ${Math.max(1, Math.round(shown.aboutSeconds))} s` : '3 per address'}</small></div>
          <div><span className="pd-muted">Estimated cost</span><strong>{shown ? smallUsd(shown.estimateUsd) : '…'}</strong><small className="pd-muted">at most ${MAX_TEST_SPEND_USD} a test</small></div>
          <div><span className="pd-muted">Budget left today</span><strong className="pd-budget">{shown ? budgetText(shown) : '…'}</strong></div>
          <div><span className="pd-muted">Temporary key</span><strong>1</strong><small className="pd-muted">always deleted afterwards</small></div>
        </div>
        {input && <TestPlanView plan={shown} loading={plan.isFetching} error={plan.error} />}
        {capProblem && <p className="pd-form-error" role="alert">{capProblem}</p>}
      </>}
      <WritesOffNote reason={off} />
      <TrialNote />
    </div>
  </Modal>;
}
