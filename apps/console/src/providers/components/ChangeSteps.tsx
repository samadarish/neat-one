import type { ReactNode } from 'react';
import { AlertTriangle, ArrowRight, CheckCircle2, ChevronRight, Circle, CircleHelp, CircleMinus, LoaderCircle, Server, XCircle } from 'lucide-react';
import type { ChangeEffect, ChangePlan, ChangeStep, ConfirmKind, Difference, NeedsConfirm } from '@kineticrouter/portal-contract/upstreams';
import { LoadingState } from '../../components/Ui';
import { MarginBadge } from './ProviderUi';
import { UpstreamIconById } from './UpstreamIcon';
import { useDashboardMode } from '../lib/upstreams';
import { unknownCostText, usd } from '../lib/format';

/** How far a step got, as an icon and a word (13.4: ✓ done, ✗ failed, ○ not sent, ? not known). */
const stateLook = {
  done: { icon: CheckCircle2, tone: 'done', label: 'Done' },
  failed: { icon: XCircle, tone: 'failed', label: 'Failed' },
  planned: { icon: Circle, tone: 'planned', label: 'Not sent' },
  unknown: { icon: CircleHelp, tone: 'unknown', label: 'Result not known' },
  interrupted: { icon: CircleHelp, tone: 'unknown', label: 'Cut off by a restart: result not known' },
  sent: { icon: LoaderCircle, tone: 'sent', label: 'Sent, waiting for the reply' },
} as const;
/** A step that was not needed: the key or account it acts on was never made. Never a failure. */
const notNeededLook = { icon: CircleMinus, tone: 'planned', label: 'Not needed' } as const;
const lookOf = (step: ChangeStep) => step.notNeeded ? notNeededLook : step.state ? stateLook[step.state] : undefined;

/** What a step says under its request: why it failed, that it was never sent, or that its result is not known. */
function stepMessage(step: ChangeStep): string | undefined {
  const message = step.message?.trim().replace(/[.!?]+$/, '');
  if (step.notNeeded) return `${message || 'Not needed'}.`;
  if (step.state === 'failed') return step.notSent ? `Not sent${message ? `: ${message}` : ''}.` : `${message || 'Refused'}.`;
  if (step.state === 'unknown' || step.state === 'interrupted') return `Its result is not known${message ? ` (${message})` : ''}.`;
  if (step.state === 'planned') return step.always ? 'Not sent. It runs even after a stop, when there is time.' : 'Not sent.';
  return message ? `${message}.` : undefined;
}

/** Values a check found different from what the step relied on. */
export function DifferenceList({ items, expected = 'Expected' }: { items: Difference[]; expected?: string }) {
  return <ul className="pd-step-diff">{items.map(item => <li key={`${item.object}\u0000${item.field}`}>
    <span className="mono">{item.object} · {item.field}</span>
    <span>{expected} <code>{item.expected}</code>, now <code>{item.now}</code></span>
  </li>)}</ul>;
}

/**
 * The requests a change sends, in order: where each goes, what it does, and
 * the call itself. On a change being or already applied each step shows how
 * far it got; in an undo or retry preview, the value now and after.
 */
export function ChangeSteps({ steps }: { steps: ChangeStep[] }) {
  return <ol className="pd-steps">{steps.map((step, index) => {
    const look = lookOf(step);
    const Icon = look?.icon;
    const said = step.state ? stepMessage(step) : undefined;
    return <li key={index} className={look ? `pd-step-${look.tone}` : undefined}>
      {Icon ? <span className={`pd-step-state ${look.tone}`} title={look.label} aria-label={`Step ${index + 1}: ${look.label}`}><Icon size={15} className={step.state === 'sent' ? 'spin' : undefined} /></span>
        : <span className="pd-step-n" aria-hidden="true">{index + 1}</span>}
      <div>
        <span className={`pd-step-where ${step.on}`}>{step.on === 'provider' && step.upstreamId ? <UpstreamIconById id={step.upstreamId} name={step.where} size={13} /> : <Server size={12} />}{step.where}</span>
        <strong>{step.text}</strong>
        <code>{step.call}</code>
        {step.change && <span className="pd-step-change"><span className="pd-muted">now</span> <code>{step.change.now}</code> <ArrowRight size={12} className="pd-muted" /> <span className="pd-muted">after</span> <code>{step.change.after}</code></span>}
        {step.note && <small>{step.note}</small>}
        {said && <small className={`pd-step-said ${look?.tone ?? ''}`}>{said}</small>}
        {step.difference && step.difference.length > 0 && <DifferenceList items={step.difference} />}
      </div>
    </li>;
  })}</ol>;
}

/** How far a step got, in a few words, for a folded list's summary. */
const shortState = (step: ChangeStep) => step.notNeeded ? 'not needed' : step.state === 'done' ? 'done' : step.state === 'failed' ? 'failed'
  : step.state === 'planned' ? 'not sent' : step.state === 'sent' ? 'waiting for a reply' : 'result not known';

/** "5 requests: 4 done, 1 failed." for a change being or already applied. */
export function stepsOutcomeText(steps: ChangeStep[]): string {
  const counts = new Map<string, number>();
  for (const step of steps) counts.set(shortState(step), (counts.get(shortState(step)) ?? 0) + 1);
  return `${steps.length} request${steps.length === 1 ? '' : 's'}: ${[...counts].map(([state, count]) => `${count} ${state}`).join(', ')}.`;
}

/** Whether a list of requests should start unfolded: one failed, has no known result, or is still waiting for its reply. */
export const stepsNeedALook = (steps: ChangeStep[]) => steps.some(step => !step.notNeeded && (step.state === 'failed' || step.state === 'unknown' || step.state === 'interrupted' || step.state === 'sent'));

/**
 * A list of requests folded under its heading (the owner's ask, 12 Dec 2026):
 * the heading and its one-line summary stay in view, and a click on them
 * shows every request. `open` starts it unfolded. `children` (notes about
 * the list) fold with it.
 */
export function StepsFold({ title, summary, steps, open = false, children }: { title: string; summary?: string; steps: ChangeStep[]; open?: boolean; children?: ReactNode }) {
  return <details className="pd-steps-fold" open={open}>
    <summary>
      <ChevronRight size={14} className="pd-steps-fold-chev" aria-hidden="true" />
      <h3>{title}</h3>
      {summary && <span className="pd-muted pd-steps-fold-summary">{summary}</span>}
      <span className="pd-steps-fold-toggle" aria-hidden="true"><span className="pd-fold-show">Show the request{steps.length === 1 ? '' : 's'}</span><span className="pd-fold-hide">Hide</span></span>
    </summary>
    <div className="pd-steps-fold-body">
      <ChangeSteps steps={steps} />
      {children}
    </div>
  </details>;
}

/** A side of a change (or what serves a model now): its cost and margin, and what that cost would leave out. */
type EffectSide = { cost: number | null; marginPct: number | null; unknownCost?: string[]; unknownShare?: number };
const partial = (side: EffectSide) => Boolean(side.unknownCost?.length || side.unknownShare);

/** One side's margin, or whose cost is not known yet: never a margin that leaves a provider (or accounts with none) out. */
export function EffectMargin({ side }: { side: EffectSide }) {
  return partial(side) ? <span className="pd-text-warning">{unknownCostText(side.unknownCost ?? [], Boolean(side.unknownShare))}</span> : <MarginBadge value={side.marginPct} />;
}

/** One side's blended cost, or "Not known yet" while part of it is not known. */
function effectCost(side: EffectSide): string {
  return partial(side) ? 'Not known yet' : usd(side.cost);
}

/** What a change or an undo does to each model: cost, margin and who serves it, before and after. */
export function EffectsTable({ effects }: { effects: ChangeEffect[] }) {
  if (!effects.length) return null;
  return <div className="pd-effects"><table className="pd-mini-table">
    <thead><tr><th>Model</th><th className="align-right">Cost per 1M</th><th>Margin</th><th>Served by after</th></tr></thead>
    <tbody>{effects.map(effect => <tr key={`${effect.groupId}/${effect.model}`}>
      <td><span className="mono">{effect.model}</span> <span className="pd-group">{effect.groupName}</span></td>
      <td className="align-right mono"><span className="pd-muted">{effectCost(effect.before)}</span> → <b>{effectCost(effect.after)}</b></td>
      <td><EffectMargin side={effect.before} /> → <EffectMargin side={effect.after} /></td>
      <td>{effect.after.servedBy.join(', ') || <span className="pd-text-warning">nothing known</span>}{effect.after.backup.length > 0 && <span className="pd-muted">, backup {effect.after.backup.join(', ')}</span>}</td>
    </tr>)}</tbody>
  </table></div>;
}

/** The ticks a preview asks for before it can be applied. Ticking works the preview out again. */
export function ConfirmChecks({ items, ticked, onTick, disabled = false }: { items: NeedsConfirm[]; ticked: ReadonlySet<ConfirmKind>; onTick(kind: ConfirmKind, on: boolean): void; disabled?: boolean }) {
  if (!items.length) return null;
  return <div className="pd-confirms">{items.map(item => <label key={item.kind} className="pd-confirm">
    <input type="checkbox" checked={ticked.has(item.kind)} disabled={disabled} onChange={event => onTick(item.kind, event.target.checked)} />
    <span><strong>{item.text}</strong>
      {item.items.length > 0 && <ul>{item.items.map(line => <li key={line}>{line}</li>)}</ul>}
      {item.differences && item.differences.length > 0 && <DifferenceList items={item.differences} expected="As made" />}
    </span>
  </label>)}</div>;
}

/** Why a change is limited or off here, under its dialog: trial mode, or the reason its button is off. */
export function TrialNote() {
  const { trial } = useDashboardMode();
  return trial ? <p className="pd-hint pd-trial" role="note">{trial}</p> : null;
}

/** Names that end in … are completed when the change is applied (the change's own id). */
const symbolic = (steps: ChangeStep[]) => steps.some(step => step.text.includes('…') || step.call.includes('…'));

/**
 * The preview of a change, kept under the choices that shape it: what each
 * model will cost, every request that will be sent, and what to watch for.
 * `verb` is the name of the button that makes the change. `confirm` holds the
 * ticks the preview asks for.
 */
export function PlanPreview({ plan, error, loading, verb, summary = false, confirm, effects = false }: {
  plan?: ChangePlan; error?: Error | null; loading: boolean; verb: string; summary?: boolean; effects?: boolean;
  confirm?: { items: NeedsConfirm[]; ticked: ReadonlySet<ConfirmKind>; onTick(kind: ConfirmKind, on: boolean): void; disabled?: boolean };
}) {
  // Live mode says why nothing is sent beside the button it switches off.
  const { live } = useDashboardMode();
  if (error) return <p className="pd-form-error" role="alert">{error.message}</p>;
  if (!plan) return loading ? <LoadingState shape="list" label="Working out the steps" /> : null;
  // For a change to one model: what it does to that model, in a line.
  const effect = summary && plan.steps.length ? plan.effects[0] : undefined;
  return <section className={`pd-plan${loading ? ' loading' : ''}`} aria-busy={loading}>
    {plan.blocked && <div className="pd-banner pd-banner-danger" role="alert"><AlertTriangle size={16} /><div><strong>This cannot be applied yet</strong><span>{plan.blocked}</span></div></div>}
    {confirm && <ConfirmChecks {...confirm} />}
    {effect && <p className="pd-effect">
      <span>Cost <span className="mono pd-muted">{effectCost(effect.before)}</span> <ArrowRight size={12} className="pd-muted" /> <b className="mono">{effectCost(effect.after)}</b></span>
      <span>Margin <EffectMargin side={effect.before} /> <ArrowRight size={12} className="pd-muted" /> <EffectMargin side={effect.after} /></span>
      <span>Served by <b>{effect.after.servedBy.join(', ') || 'no known provider'}</b>{effect.after.backup.length > 0 && <>, backup {effect.after.backup.join(', ')}</>}</span>
    </p>}
    {effects && <EffectsTable effects={plan.effects} />}
    {plan.steps.length > 0
      ? <StepsFold title={`What ${verb} will do`} summary={`${plan.steps.length} request${plan.steps.length === 1 ? '' : 's'}, sent in this order. It stops at the first one that fails.`} steps={plan.steps}>
        {symbolic(plan.steps) && <p className="pd-hint">Names ending in … are completed when it is applied: the end is this change’s own id.</p>}
      </StepsFold>
      : <>
        <div className="pd-plan-head"><h3>What {verb} will do</h3><span className="pd-muted">Nothing to send.</span></div>
        {!plan.blocked && !plan.warnings.length && <p className="pd-muted pd-plan-empty">It is already set this way.</p>}
      </>}
    {plan.warnings.map(warning => <p key={warning} className="pd-plan-warning"><AlertTriangle size={14} /><span>{warning}</span></p>)}
    {plan.steps.length > 0 && !live && <p className="pd-hint">In this demo nothing is sent. In the real dashboard these requests go out as listed, the change is added to the change log, and one click there undoes it.</p>}
  </section>;
}

/** A card-less row of buttons under a result. */
export function Actions({ children }: { children: ReactNode }) {
  return <div className="pd-result-actions">{children}</div>;
}
