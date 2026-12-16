import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Timer } from 'lucide-react';
import { CACHE_PROMPT_TOKENS, MAX_TEST_SPEND_USD, quickTestRequestsOf, type AppliedChange, type ModelTest, type ModelTestCache, type ModelTestResult, type Upstream } from '@kineticrouter/portal-contract/upstreams';
import { Modal } from '../../components/Modal';
import { Badge } from '../../components/Ui';
import { WritesOffNote } from './Layout';
import { TrialNote } from './ChangeSteps';
import { ChangeResult, TrackedStatus, type FollowUp } from './ChangeRun';
import { FollowUpModal } from './UndoModal';
import { ProbeResults, TestPlanView, budgetText, chargeSentence, smallUsd, spendLimitProblem, useDefaultLimit } from './ProbeModal';
import type { Notify } from './Toast';
import { useTrackedSend } from '../lib/changes';
import { changesApi, useChangeOff, useDashboardMode, useModelTestPlan, useSettings, useUpstreamsMeta } from '../lib/upstreams';
import { count, dateTime } from '../lib/format';
import { SendProgress } from './SendProgress';

/** "850 ms", "2.3 s", "14 s"; a dash when not measured. */
export const msText = (ms: number | null | undefined): string => ms === null || ms === undefined ? '—' : ms < 1_000 ? `${Math.round(ms)} ms` : `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)} s`;
/** "62 tok/s", "8.5 tok/s". */
export const speedText = (perSec: number | null | undefined): string => perSec === null || perSec === undefined ? '—' : `${perSec >= 100 ? Math.round(perSec) : perSec.toFixed(1)} tok/s`;

/** What a quick test's cache reading says, as a short label, its tone and a sentence for its hover. */
export function cacheLabel(cache: ModelTestCache): { text: string; tone: 'success' | 'warning' | 'danger' | 'neutral'; title: string } {
  const tokens = `${count(cache.readTokens)} cached tokens read, ${count(cache.writeTokens)} written.`;
  switch (cache.state) {
    case 'hit': return { text: `Hit ${Math.round(cache.hitPct ?? 0)}%`, tone: 'success', title: `The repeated prompt was served from the cache: ${cache.hitPct}% of it after the first request. ${tokens}` };
    case 'partial': return { text: `Partly ${Math.round(cache.hitPct ?? 0)}%`, tone: 'warning', title: `Only ${cache.hitPct}% of the repeated prompt came from the cache. ${tokens}` };
    case 'miss': return { text: 'Miss', tone: 'danger', title: `Nothing came from the cache: this provider did not cache the repeated prompt, so every request paid the full input price. ${tokens}` };
    case 'unknown': return { text: 'Not shown', tone: 'neutral', title: 'Neither the replies nor the panel’s logs said how much came from the cache.' };
    case 'not_tested': return { text: '—', tone: 'neutral', title: 'Not tested: fewer than two requests were answered (the second reads what the first wrote).' };
  }
}

/** The four figures of a quick test: time to the first token, to the end, the speed, and the cache. */
export function ModelTestFigures({ test }: { test: ModelTest }) {
  const cache = cacheLabel(test.cache);
  return <div className="pd-probe-summary pd-quick-figures">
    <div><span className="pd-muted">Time to first token</span><strong>{msText(test.ttftMs)}</strong><small className="pd-muted">middle of {test.answered}</small></div>
    <div><span className="pd-muted">Latency</span><strong>{msText(test.latencyMs)}</strong><small className="pd-muted">to the end of the reply</small></div>
    <div><span className="pd-muted">Speed</span><strong>{speedText(test.tokensPerSec)}</strong><small className="pd-muted">after the first token</small></div>
    <div title={cache.title}><span className="pd-muted">Cache</span><strong><Badge tone={cache.tone}>{cache.text}</Badge></strong><small className="pd-muted">{count(test.cache.readTokens)} tokens read</small></div>
  </div>;
}

/** The hover of a model's figures in the price table: when it was tested, and how many requests answered. */
export const testedTitle = (test: ModelTest): string => `Quick test ${dateTime(test.at)}: ${test.answered} of ${test.requests} request${test.requests === 1 ? '' : 's'} answered.${test.message ? ` ${test.message}` : ''}${test.note ? ` ${test.note}` : ''}`;

/**
 * The Test button at the right of a price row: Test prices for that one
 * model (14 Dec 2026, the owner: the button and the dialog do the same, the
 * button is only quicker to reach). Its price requests, its cache pair where
 * its cache price can be found, and its speed-and-cache requests (the number
 * Settings gives, each the same streamed prompt of about CACHE_PROMPT_TOKENS
 * tokens: the first alone, writing the provider's cache, the rest together,
 * reading it), through one temporary key with a spending cap. Previewed and
 * sent as shown; the price it found and its figures show here when done, and
 * in the price table.
 */
export function QuickTestModal({ upstream, item, onClose, onNotice }: { upstream: Upstream; item: { group: string; model: string; billing?: 'token' | 'per_request' } | undefined; onClose(): void; onNotice: Notify }) {
  const open = Boolean(item);
  const settings = useSettings();
  const meta = useUpstreamsMeta();
  const requests = settings.data ? quickTestRequestsOf(settings.data) : null;
  const changesOff = useChangeOff('price_test', [upstream.platform]);
  const { trialOff } = useDashboardMode();
  // Off for trial mode too when this provider is not on its list: every request goes to its panel.
  const off = changesOff ?? trialOff('price_test', { providers: [{ id: upstream.id, name: upstream.name }] });
  const defaultLimit = useDefaultLimit();
  const [cap, setCap] = useState(defaultLimit);
  const [outcome, setOutcome] = useState<AppliedChange>();
  const [followUp, setFollowUp] = useState<FollowUp>();
  const [finished, setFinished] = useState<ModelTestResult>();
  const tracked = useTrackedSend<ModelTestResult>(done => {
    if (done.result) setFinished(done.result);
    else if (done.change) setOutcome(done.change);
  });
  const busy = tracked.busy;

  useEffect(() => {
    if (!open) return;
    setOutcome(undefined); setFollowUp(undefined); setFinished(undefined); tracked.reset(); setCap(defaultLimit);
  }, [open, item?.group, item?.model]); // eslint-disable-line react-hooks/exhaustive-deps

  const capProblem = spendLimitProblem(cap);
  const input = useMemo(() => item && !outcome && !finished && !capProblem ? { group: item.group, model: item.model, maxSpendUsd: Number(cap) } : null, [item, outcome, finished, capProblem, cap]);
  const plan = useModelTestPlan(upstream.id, input);
  const shown = input ? plan.data : undefined;
  const current = shown && !plan.isFetching && !plan.isPlaceholderData && !plan.isError ? shown : undefined;
  const ready = Boolean(input && current?.hash && !current.blocked) && !busy && !off;
  const run = () => {
    if (!input || !current?.hash || !ready) return;
    const body = { ...input, planHash: current.hash };
    tracked.send(clientToken => changesApi.modelTest(upstream.id, { ...body, clientToken }));
  };

  if (open && followUp) return <FollowUpModal followUp={followUp} onClose={onClose} onNotice={onNotice} />;
  const perCall = item?.billing === 'per_request';
  const prompt = CACHE_PROMPT_TOKENS.toLocaleString('en-US');
  const preview = perCall ? 'Billed per call. The price requests are timed; cache testing is unavailable.'
    : `${requests ?? '…'} streamed request${requests === 1 ? '' : 's'} use${requests === 1 ? 's' : ''} a shared ~${prompt}-token prompt to measure speed${requests === 1 ? '' : ' and cache hits'}.`;
  return <Modal open={open} wide title={item ? `Quick test of ${item.model}` : 'Quick test'}
    description={item ? `${upstream.name} · ${item.group}. Runs Test prices for this model using a capped temporary key. ${preview}` : undefined}
    onClose={onClose} dismissDisabled={busy}
    footer={outcome || finished ? <button className="button button-primary" onClick={onClose}>Done</button> : <>
      <SendProgress tracking={tracked} {...(shown ? { aboutSeconds: shown.aboutSeconds } : {})} />
      <button className="button button-secondary" onClick={onClose} disabled={busy}>Cancel</button>
      <button className="button button-primary" onClick={run} disabled={!ready || Boolean(off)} title={off}><Timer size={15} /> {busy ? 'Testing…' : 'Send'}</button>
    </>}>
    <div className="pd-form pd-probe">
      <TrackedStatus state={tracked.state} onBack={tracked.reset} />
      {outcome ? <ChangeResult change={outcome} onChange={setOutcome} onFollowUp={setFollowUp} />
      : finished && !finished.test ? <p className="pd-muted">The server restarted while this test ran, so its figures were not worked out. {chargeSentence(finished.spend, finished.spentUsd, upstream.name)} The change log has the run; test again for the figures.</p>
      : finished ? <>
        {finished.test.answered ? <ModelTestFigures test={finished.test} /> : <p className="pd-plan-warning"><AlertTriangle size={14} /><span>{finished.test.message ?? 'No request was answered.'}</span></p>}
        {finished.test.note && <p className="pd-plan-warning"><AlertTriangle size={14} /><span>{finished.test.note}</span></p>}
        <p className="pd-muted">{finished.test.answered} of {finished.test.requests} {perCall ? 'price' : 'speed-and-cache'} request{finished.test.requests === 1 ? '' : 's'} answered.{finished.price ? '' : ` ${chargeSentence(finished.spend, finished.spentUsd, upstream.name)}`} The price table shows these figures until the next test of this model.</p>
        {finished.billed && <p className="pd-plan-warning"><AlertTriangle size={14} /><span><span className="mono">{finished.billed.model}</span> in {finished.billed.group}: {finished.billed.note}</span></p>}
        {finished.price && <ProbeResults result={finished.price} unit={upstream.funding.unit} scale={upstream.funding.unitsPerRawUnit} />}
        {finished.spend.state === 'pending' && meta.data?.background && <p className="pd-hint">{upstream.name} is synced again in about 2 minutes to look for its log rows; the price and the charge show once they are listed.</p>}
      </>
      : <>
        <div className="pd-setup-pick">
          <label className="pd-field"><span>Spending limit</span>
            <span className="pd-amount"><span className="pd-amount-unit">$</span><input className="field-input" value={cap} disabled={busy} onChange={event => setCap(event.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" aria-label="Spend limit for this test" /></span></label>
        </div>
        <div className="pd-probe-summary">
          <div><span className="pd-muted">Requests</span><strong>{shown?.requests ?? '…'}</strong><small className="pd-muted">{perCall ? 'timed price requests' : `includes ${requests ?? '…'} for speed and cache`}</small></div>
          <div><span className="pd-muted">Estimated cost</span><strong>{shown ? smallUsd(shown.estimateUsd) : '…'}</strong><small className="pd-muted">at most ${MAX_TEST_SPEND_USD} a test</small></div>
          <div><span className="pd-muted">Budget left today</span><strong className="pd-budget">{shown ? budgetText(shown) : '…'}</strong></div>
          <div><span className="pd-muted">Temporary key</span><strong>1</strong><small className="pd-muted">automatic cleanup</small></div>
        </div>
        {input && <TestPlanView plan={shown} loading={plan.isFetching} error={plan.error} />}
        {capProblem && <p className="pd-form-error" role="alert">{capProblem}</p>}
      </>}
      <WritesOffNote reason={off} />
      <TrialNote />
    </div>
  </Modal>;
}
