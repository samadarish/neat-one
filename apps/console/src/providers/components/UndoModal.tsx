import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, RefreshCw, Undo2, Wrench } from 'lucide-react';
import type { AppliedChange, ConfirmKind, NeedsConfirm, UndoPlan } from '@kineticrouter/portal-contract/upstreams';
import { Modal } from '../../components/Modal';
import { LoadingState } from '../../components/Ui';
import { WritesOffNote } from './Layout';
import { ConfirmChecks, StepsFold, EffectsTable, PlanPreview, TrialNote } from './ChangeSteps';
import { ChangeResult, FlowOutcome, FlowPreview, TrackedStatus, type FollowUp } from './ChangeRun';
import type { Notify } from './Toast';
import { canUndo, errorDetails, planStartsAt, requestOf, useChangeFlow, useTrackedSend } from '../lib/changes';
import { changesApi, errorCode, useDashboardMode, useRetryPlan, useUndoPlan, writeKindOf } from '../lib/upstreams';
import { SendProgress } from './SendProgress';

/** The message after a change applied, with Undo when it can be undone. */
export const appliedNotice = (change: AppliedChange, onNotice: Notify) => onNotice(`${change.title}. ${change.detail}`, canUndo(change) ? change.id : undefined);

/** "It was changed after this change": the values Undo would overwrite (13.5). */
export function RefusedTable({ refused }: { refused: UndoPlan['refused'] }) {
  if (!refused.length) return null;
  return <div className="pd-refused" role="alert">
    <p className="pd-form-error">It was changed after this change, so Undo would overwrite that. Change it in Sub2API, or undo the later change first.</p>
    <table className="pd-mini-table">
      <thead><tr><th>Field</th><th>Set by this change</th><th>Now</th></tr></thead>
      <tbody>{refused.map(item => <tr key={`${item.object}\u0000${item.field}`}>
        <td><span className="mono">{item.field}</span><small className="pd-muted pd-block">{item.object}</small></td>
        <td className="mono">{item.expected}</td>
        <td className="mono"><b>{item.now}</b></td>
      </tr>)}</tbody>
    </table>
  </div>;
}

/** A later change must be undone first: its title, linked to its entry in the change log. */
export function BlockedBanner({ blocked, onOpen }: { blocked: NonNullable<UndoPlan['blocked']>; onOpen?: () => void }) {
  return <div className="pd-banner pd-banner-danger" role="alert">
    <AlertTriangle size={16} />
    <div>
      <strong>{blocked.changeId ? <>Undo “{blocked.title ?? 'the later change'}” first</> : 'This cannot be undone here'}</strong>
      <span>{blocked.reason}</span>
    </div>
    {blocked.changeId && <Link className="pd-link" to={`/admin/providers/log?change=${encodeURIComponent(blocked.changeId)}`} onClick={onOpen}>Open that change</Link>}
  </div>;
}

/**
 * Undo, Clean up or Retry undo of one change (13.5), worked out fresh: each
 * step as "now X → after undo Y", each model's cost before and after, the
 * values that changed since (Undo refuses to overwrite them), a later change
 * to undo first, "Delete it anyway" for an account tuned in Sub2API since,
 * and "Undo anyway" when nothing would serve a model in a group after it.
 */
export function UndoModal({ change, onClose, onNotice }: { change: Pick<AppliedChange, 'id' | 'title'>; onClose(): void; onNotice: Notify }) {
  const plan = useUndoPlan(change.id);
  const { live, offFor } = useDashboardMode();
  const off = offFor();
  const [ticked, setTicked] = useState<ReadonlySet<ConfirmKind>>(new Set());
  const [outcome, setOutcome] = useState<AppliedChange>();
  const [followUp, setFollowUp] = useState<FollowUp>();
  const label = plan.data?.label ?? 'Undo';
  const tracked = useTrackedSend<AppliedChange>(done => {
    const next = done.change ?? done.result;
    if (!next) return;
    if (next.state === 'undone') { onNotice(`${label === 'Clean up' ? 'Cleaned up' : 'Undone'}: ${next.title}.`); onClose(); }
    else setOutcome(next);
  });
  const { state } = tracked;
  // A refusal says the plan shown is out of date: work it out again, which shows what changed.
  useEffect(() => {
    if (state.phase === 'refused' && ['UNDO_REFUSED', 'UNDO_BLOCKED', 'PLAN_CHANGED', 'CHANGE_BLOCKED'].includes(errorCode(state.error) ?? '')) void plan.refetch();
  }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  if (followUp) return <FollowUpModal followUp={followUp} onClose={onClose} onNotice={onNotice} />;

  const data = plan.data && !plan.isFetching ? plan.data : undefined;
  // Its ticks: "Delete it anyway" for an account tuned in Sub2API since, "Undo anyway" when nothing would serve a model after it.
  const asks: NeedsConfirm[] = (data?.needsConfirm ?? []).map(item => item.kind === 'tuned_account' ? { ...item, text: `${item.text.replace(/[.:]+$/, '')}. Delete it anyway` } : item);
  // The server's refusal can carry what it found when the plan was read before it (UNDO_REFUSED details).
  const refusedNow = state.phase === 'refused' && errorCode(state.error) === 'UNDO_REFUSED' && Array.isArray(errorDetails(state.error)?.refused) ? errorDetails(state.error)!.refused as UndoPlan['refused'] : [];
  const refused = data?.refused.length ? data.refused : refusedNow;
  const ready = Boolean(data?.hash && data.steps.length && !data.blocked && !data.refused.length && asks.every(item => ticked.has(item.kind))) && !tracked.busy && !off;
  const send = () => {
    if (!data || !ready) return;
    const planHash = data.hash;
    tracked.send(clientToken => changesApi.undo(change.id, { planHash, clientToken, ...(asks.length ? { confirm: true } : {}) }));
  };
  const again = () => { setOutcome(undefined); tracked.reset(); setTicked(new Set()); void plan.refetch(); };
  const Icon = label === 'Clean up' ? Wrench : Undo2;

  return <Modal open wide title={`${label} “${plan.data?.title ?? change.title}”?`} description={label === 'Clean up' ? 'Removes what this change made before it stopped. Each request is checked against a fresh read first.' : 'Puts back what this change set, and only that. Each request is checked against a fresh read first.'}
    onClose={onClose} dismissDisabled={tracked.busy}
    footer={outcome ? <button className="button button-secondary" onClick={onClose}>Close</button> : <>
      <SendProgress tracking={tracked} />
      <button className="button button-secondary" onClick={onClose} disabled={tracked.busy}>Cancel</button>
      <button className="button button-primary" onClick={send} disabled={!ready} title={off}><Icon size={14} /> {tracked.busy ? (label === 'Clean up' ? 'Cleaning up…' : 'Undoing…') : label}</button>
    </>}>
    <div className="pd-form pd-undo">
      <TrackedStatus state={state} onBack={again} />
      {outcome ? <ChangeResult change={outcome} onChange={setOutcome} onFollowUp={next => next.mode === 'undo' ? again() : setFollowUp(next)} />
      : plan.isLoading ? <LoadingState shape="list" label="Working out the undo" />
      : plan.isError ? <p className="pd-form-error" role="alert">{plan.error.message}</p>
      : plan.data && <section className={`pd-plan${plan.isFetching ? ' loading' : ''}`} aria-busy={plan.isFetching}>
        {plan.data.blocked && <BlockedBanner blocked={plan.data.blocked} onOpen={onClose} />}
        <RefusedTable refused={refused} />
        <ConfirmChecks items={asks} ticked={ticked} onTick={(kind, on) => setTicked(current => { const next = new Set(current); if (on) next.add(kind); else next.delete(kind); return next; })} disabled={tracked.busy} />
        <EffectsTable effects={plan.data.effects} />
        {plan.data.steps.length > 0
          ? <StepsFold title={`What ${label} will do`} summary={`${plan.data.steps.length} request${plan.data.steps.length === 1 ? '' : 's'}, newest first: each shows the value now and after.`} steps={plan.data.steps} />
          : <div className="pd-plan-head"><h3>What {label} will do</h3><span className="pd-muted">Nothing to send.</span></div>}
        {plan.data.warnings.map(warning => <p key={warning} className="pd-plan-warning"><AlertTriangle size={14} /><span>{warning}</span></p>)}
        {plan.data.steps.length > 0 && !live && <p className="pd-hint">In this demo nothing is sent: the undo is simulated, as the change was.</p>}
      </section>}
      <WritesOffNote reason={off} />
      <TrialNote />
    </div>
  </Modal>;
}

/** Retry from the step a change stopped at (7.5): the stored requests, each checked against a fresh read, sent as approved. */
export function RetryModal({ change, onClose, onNotice }: { change: AppliedChange; onClose(): void; onNotice: Notify }) {
  const plan = useRetryPlan(change.id);
  const { offFor } = useDashboardMode();
  const off = offFor(writeKindOf(change.kind));
  const [outcome, setOutcome] = useState<AppliedChange>();
  const [followUp, setFollowUp] = useState<FollowUp>();
  const tracked = useTrackedSend<AppliedChange>(done => {
    const next = done.change ?? done.result;
    if (!next) return;
    if (next.state === 'applied') { appliedNotice(next, onNotice); onClose(); }
    else setOutcome(next);
  });
  const { state } = tracked;
  useEffect(() => { if (state.phase === 'refused' && ['PLAN_CHANGED', 'CHANGE_BLOCKED'].includes(errorCode(state.error) ?? '')) void plan.refetch(); }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  if (followUp) return <FollowUpModal followUp={followUp} onClose={onClose} onNotice={onNotice} />;
  const data = plan.data && !plan.isFetching ? plan.data : undefined;
  const ready = Boolean(data?.hash && data.steps.length && !data.blocked) && !tracked.busy && !off;
  const from = plan.data ? planStartsAt(plan.data.steps) : undefined;
  const send = () => {
    if (!data?.hash || !ready) return;
    const planHash = data.hash;
    tracked.send(clientToken => changesApi.retry(change.id, { planHash, clientToken }));
  };
  const again = () => { setOutcome(undefined); tracked.reset(); void plan.refetch(); };
  return <Modal open wide title={`Retry “${change.title}”?`} description="Sends the requests that were not made, exactly as you approved them. Each is checked against a fresh read first; one already done counts as done." onClose={onClose} dismissDisabled={tracked.busy}
    footer={outcome ? <button className="button button-secondary" onClick={onClose}>Close</button> : <>
      <SendProgress tracking={tracked} />
      <button className="button button-secondary" onClick={onClose} disabled={tracked.busy}>Cancel</button>
      <button className="button button-primary" onClick={send} disabled={!ready} title={off}><RefreshCw size={14} /> {tracked.busy ? 'Retrying…' : from ? `Retry from step ${from}` : 'Retry'}</button>
    </>}>
    <div className="pd-form">
      <TrackedStatus state={state} onBack={again} />
      {outcome ? <ChangeResult change={outcome} onChange={setOutcome} onFollowUp={next => next.mode === 'retry' ? again() : setFollowUp(next)} />
      : plan.isLoading ? <LoadingState shape="list" label="Working out the rest" />
      : <PlanPreview plan={plan.data} error={plan.error} loading={plan.isFetching} verb="Retry" />}
      <WritesOffNote reason={off} />
      <TrialNote />
    </div>
  </Modal>;
}

/** Try again (a change that changed nothing): the same request, previewed afresh, made as a new change. */
export function TryAgainModal({ change, onClose, onNotice }: { change: AppliedChange; onClose(): void; onNotice: Notify }) {
  const request = requestOf(change);
  const { offFor } = useDashboardMode();
  const off = offFor(writeKindOf(change.kind));
  const [followUp, setFollowUp] = useState<FollowUp>();
  const flow = useChangeFlow(request ?? null, applied => { appliedNotice(applied, onNotice); onClose(); });
  if (followUp) return <FollowUpModal followUp={followUp} onClose={onClose} onNotice={onNotice} />;
  const where = change.upstreamIds[0] ? `/admin/providers/${encodeURIComponent(change.upstreamIds[0])}` : '/admin/providers/margins';
  return <Modal open wide title={`Try “${change.title}” again?`} description="Nothing was changed the first time. This is a fresh preview of the same change." onClose={onClose} dismissDisabled={flow.tracked.busy}
    footer={flow.outcome || !request ? <button className="button button-secondary" onClick={onClose}>Close</button> : <>
      <SendProgress tracking={flow.tracked} />
      <button className="button button-secondary" onClick={onClose} disabled={flow.tracked.busy}>Cancel</button>
      <button className="button button-primary" onClick={flow.apply} disabled={!flow.ready || Boolean(off)} title={off}>{flow.tracked.busy ? 'Applying…' : 'Apply'}</button>
    </>}>
    <div className="pd-form">
      {!request ? <p className="pd-hint">This server does not keep the request with the change, so make it again from <Link className="pd-link" to={where} onClick={onClose}>where you made it</Link>. Nothing was changed the first time.</p>
      : flow.outcome ? <FlowOutcome flow={flow} onFollowUp={setFollowUp} />
      : <FlowPreview flow={flow} verb="Apply" effects />}
      <WritesOffNote reason={off} />
      <TrialNote />
    </div>
  </Modal>;
}

/** The dialog a follow-up opens: Undo, Clean up and Retry undo share one; Retry and Try again have their own. */
export function FollowUpModal({ followUp, onClose, onNotice }: { followUp?: FollowUp; onClose(): void; onNotice: Notify }) {
  if (!followUp) return null;
  if (followUp.mode === 'retry') return <RetryModal change={followUp.change} onClose={onClose} onNotice={onNotice} />;
  if (followUp.mode === 'try_again') return <TryAgainModal change={followUp.change} onClose={onClose} onNotice={onNotice} />;
  return <UndoModal change={followUp.change} onClose={onClose} onNotice={onNotice} />;
}
