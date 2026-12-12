import { AlertTriangle, CircleHelp, LoaderCircle, RefreshCw, RotateCcw, SearchCheck, Undo2, Wrench } from 'lucide-react';
import type { AppliedChange, Platform } from '@kineticrouter/portal-contract/upstreams';
import { Button } from '../../components/Ui';
import { Actions, PlanPreview, StepsFold, stepsNeedALook, stepsOutcomeText } from './ChangeSteps';
import { actionsOf, outcomeText, problemOf, retryFrom, useTrackedSend, type ChangeFlow, type Tracked } from '../lib/changes';
import { changesApi, useDashboardMode, useUpstreams, writeKindOf } from '../lib/upstreams';

/** What a dialog opens next for a change that did not finish: its undo or clean-up, a retry of the rest, or a fresh preview. */
export type FollowUp = { mode: 'undo' | 'retry' | 'try_again'; change: AppliedChange };

/** A refusal above the preview (13.4): the preview changed, another change is running, the provider is syncing, or the server's own words. */
export function ProblemBanner({ error }: { error: Error }) {
  const problem = problemOf(error);
  return <div className={`pd-banner pd-banner-${problem.tone}`} role="alert" data-code={problem.code}>
    <AlertTriangle size={16} />
    <div><strong>{problem.title}</strong>{problem.text && <span>{problem.text}</span>}</div>
  </div>;
}

/**
 * What a send is doing when it is not plain sending: the reply never arrived
 * and the change is being looked up ("Result not known yet: checking…"), it
 * never started, or it was refused.
 */
export function TrackedStatus({ state, onBack }: { state: Tracked<unknown>; onBack?: () => void }) {
  if (state.phase === 'checking') return <div className="pd-banner pd-banner-brand" role="status">
    <LoaderCircle size={16} className="spin" />
    <div><strong>Result not known yet: checking…</strong><span>The reply did not arrive. The change log is asked every few seconds what happened to this click, so nothing is sent twice.</span></div>
  </div>;
  if (state.phase === 'not_started') return <div className="pd-banner pd-banner-warning" role="alert">
    <CircleHelp size={16} />
    <div><strong>It did not start. Nothing was sent.</strong><span>The server never recorded this click. Check the steps and press again.</span></div>
    {onBack && <Button variant="secondary" onClick={onBack}>Back to the preview</Button>}
  </div>;
  if (state.phase === 'refused') return <ProblemBanner error={state.error} />;
  return null;
}

/** The panel types a change touched, for the switches that turn them on. */
function usePlatformsOf(upstreamIds: string[]): Platform[] {
  const upstreams = useUpstreams();
  return upstreamIds.flatMap(id => upstreams.data?.find(upstream => upstream.id === id)?.platform ?? []);
}

/** Reads back the steps whose result is not known. It sends no change, so it works even where changes are off. */
export function CheckAgainButton({ change, onChecked, variant = 'secondary', label = 'Check again' }: { change: AppliedChange; onChecked(change: AppliedChange): void; variant?: 'primary' | 'secondary'; label?: string }) {
  const check = useTrackedSend<AppliedChange>(done => { const next = done.change ?? done.result; if (next) onChecked(next); });
  return <>
    <Button variant={variant} onClick={() => check.send(clientToken => changesApi.check(change.id, { clientToken }))} disabled={check.busy}>
      {check.busy ? <LoaderCircle size={14} className="spin" /> : <SearchCheck size={14} />} {check.state.phase === 'checking' ? 'Checking…' : check.busy ? 'Reading back…' : label}
    </Button>
    {check.state.phase === 'refused' && <span className="pd-form-error pd-inline-error" role="alert">{check.state.error.message}</span>}
  </>;
}

/**
 * A change that did not finish (13.4): what happened in a sentence, each step
 * with how far it got, and what can be done now: Try again (nothing was
 * changed), Retry from the step it stopped at, Clean up, Check again, Retry
 * undo. Buttons follow the server's `actions`.
 */
export function ChangeResult({ change, onChange, onTryAgain, onFollowUp }: { change: AppliedChange; onChange(change: AppliedChange): void; onTryAgain?: () => void; onFollowUp(next: FollowUp): void }) {
  const mode = useDashboardMode();
  const platforms = usePlatformsOf(change.upstreamIds);
  const actions = actionsOf(change);
  const sendOff = mode.offFor(writeKindOf(change.kind), platforms);
  const undoOff = mode.offFor();
  const tone = change.state === 'failed' || change.state === 'final' || change.state === 'undone' || change.state === 'applied' ? 'pd-banner-brand' : change.state === 'unknown' ? 'pd-banner-warning' : 'pd-banner-danger';
  return <div className="pd-change-result" data-state={change.state}>
    <div className={`pd-banner ${tone}`} role={change.state === 'failed' || change.state === 'final' ? 'status' : 'alert'}>
      {change.state === 'unknown' ? <CircleHelp size={16} /> : <AlertTriangle size={16} />}
      <div><strong>{outcomeText(change)}</strong>{change.state === 'stopped' && <span>Retry sends the remaining requests exactly as you approved them. Clean up undoes what was made.</span>}</div>
    </div>
    {change.steps.length > 0 && <StepsFold title="The requests" summary={stepsOutcomeText(change.steps)} steps={change.steps} open={stepsNeedALook(change.steps)} />}
    {change.undoRun && change.undoRun.length > 0 && <StepsFold title={change.state === 'undone' || change.state === 'undo_stopped' ? 'The undo' : 'The last undo'} summary={stepsOutcomeText(change.undoRun)} steps={change.undoRun} open={stepsNeedALook(change.undoRun)} />}
    {(actions.tryAgain || actions.retry || actions.cleanUp || actions.check || actions.retryUndo || actions.undo) && <Actions>
      {actions.tryAgain && <Button onClick={() => onTryAgain ? onTryAgain() : onFollowUp({ mode: 'try_again', change })} disabled={Boolean(sendOff)} title={sendOff}><RotateCcw size={14} /> Try again</Button>}
      {actions.check && <CheckAgainButton change={change} onChecked={onChange} variant={actions.retry || actions.cleanUp ? 'secondary' : 'primary'} />}
      {actions.retry && <Button onClick={() => onFollowUp({ mode: 'retry', change })} disabled={Boolean(sendOff)} title={sendOff}><RefreshCw size={14} /> Retry from step {retryFrom(change.steps)}</Button>}
      {actions.cleanUp && <Button variant="secondary" onClick={() => onFollowUp({ mode: 'undo', change })} disabled={Boolean(undoOff)} title={undoOff}><Wrench size={14} /> Clean up</Button>}
      {actions.retryUndo && <Button onClick={() => onFollowUp({ mode: 'undo', change })} disabled={Boolean(undoOff)} title={undoOff}><Undo2 size={14} /> Retry undo</Button>}
      {actions.undo && <Button variant="secondary" onClick={() => onFollowUp({ mode: 'undo', change })} disabled={Boolean(undoOff)} title={undoOff}><Undo2 size={14} /> Undo</Button>}
    </Actions>}
  </div>;
}

/** A change dialog's preview: a refusal or a lost reply above it, the ticks it asks for, then the requests. */
export function FlowPreview({ flow, verb, summary = false, effects = false }: { flow: ChangeFlow; verb: string; summary?: boolean; effects?: boolean }) {
  const { plan, tracked } = flow;
  return <>
    <TrackedStatus state={tracked.state} onBack={flow.tryAgain} />
    <PlanPreview plan={plan.data} error={plan.error} loading={plan.isFetching} verb={verb} summary={summary} effects={effects}
      confirm={{ items: flow.confirms, ticked: flow.ticks, onTick: flow.tick, disabled: tracked.busy }} />
  </>;
}

/** A change dialog's result when the change did not finish: what happened and what can be done now. */
export function FlowOutcome({ flow, onFollowUp }: { flow: ChangeFlow; onFollowUp(next: FollowUp): void }) {
  if (!flow.outcome) return null;
  return <ChangeResult change={flow.outcome} onChange={flow.setOutcome} onTryAgain={flow.tryAgain} onFollowUp={onFollowUp} />;
}
