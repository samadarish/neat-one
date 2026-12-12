import { useEffect, useReducer } from 'react';
import type { ChangeStep } from '@kineticrouter/portal-contract/upstreams';
import type { SendTracking } from '../lib/changes';

/** A step that is over: done, failed, not needed, or sent with a result not known. */
const over = (step: ChangeStep) => Boolean(step.notNeeded) || step.state === 'done' || step.state === 'failed' || step.state === 'unknown' || step.state === 'interrupted';

/**
 * How far a change or test being sent got, from its steps as the server has
 * them now: the share done (null while none is known yet), a short line
 * ("Step 3 of 5 · request 2 of 4") and the step's own words. A step sending
 * test requests counts the requests before the one in flight.
 */
export function progressOf(steps: ChangeStep[] | undefined): { fraction: number | null; head: string; detail?: string } {
  if (!steps?.length) return { fraction: null, head: 'Starting…' };
  const total = steps.length;
  const finished = steps.filter(over).length;
  const index = steps.findIndex(step => step.state === 'sent');
  const running = index >= 0 ? steps[index] : undefined;
  const within = running?.progress && running.progress.total > 0 ? Math.max(0, running.progress.sent - 1) / running.progress.total : 0;
  const fraction = Math.min(1, (finished + within) / total);
  if (running) {
    const requests = running.progress ? ` · request ${running.progress.sent} of ${running.progress.total}` : '';
    return { fraction, head: `Step ${index + 1} of ${total}${requests}`, detail: running.text };
  }
  if (finished >= total) return { fraction: 1, head: 'Working out the result…' };
  // Between two steps: the next one is about to start.
  const next = steps.findIndex(step => !over(step));
  return { fraction, head: `Step ${next + 1} of ${total}`, detail: steps[next]!.text };
}

/** "12 s of about 18 s", or "25 s (about 18 s was expected)" once past it. */
export function elapsedText(seconds: number, aboutSeconds?: number): string {
  if (!aboutSeconds) return `${seconds} s`;
  const about = Math.max(1, Math.round(aboutSeconds));
  return seconds <= about ? `${seconds} s of about ${about} s` : `${seconds} s (about ${about} s was expected)`;
}

/**
 * The progress of a change or test being sent, for a dialog's footer (the
 * owner's ask, 12 Dec 2026): a bar of the steps done, the step running now in
 * a line, and the time since Send. Shown while the reply is awaited, or while
 * `waiting` says what happens between two runs; nothing otherwise.
 */
export function SendProgress({ tracking, aboutSeconds, prefix, waiting }: { tracking: SendTracking; aboutSeconds?: number; prefix?: string; waiting?: string }) {
  const shown = tracking.busy || Boolean(waiting);
  const [, tick] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!shown) return;
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [shown]);
  if (!shown) return null;
  const checking = tracking.state.phase === 'checking';
  const view = tracking.busy && !checking ? progressOf(tracking.live?.steps) : { fraction: null, head: checking ? 'The reply did not arrive: checking how far it got' : waiting! };
  const pct = view.fraction === null ? null : Math.round(view.fraction * 100);
  const seconds = tracking.startedAt ? Math.max(0, Math.round((Date.now() - tracking.startedAt) / 1_000)) : 0;
  return <div className="pd-send-progress" role="status">
    <div className="pd-send-progress-head">
      <strong>{prefix ? `${prefix} · ` : ''}{view.head}</strong>
      {tracking.busy && <span className="pd-muted" aria-hidden="true">{elapsedText(seconds, aboutSeconds)}</span>}
    </div>
    <div className={`pd-send-bar${pct === null ? ' indeterminate' : ''}`} role="progressbar" aria-label="Progress" aria-valuemin={0} aria-valuemax={100} {...(pct === null ? {} : { 'aria-valuenow': pct })}>
      <span style={pct === null ? undefined : { width: `${Math.max(3, pct)}%` }} />
    </div>
    {view.detail && <span className="pd-send-progress-step" title={view.detail}>{view.detail}</span>}
  </div>;
}

/**
 * A bar and a line for work a page waits on outside a dialog (Sync all, an
 * address test): filled to `done` of `total` when both are known, else moving.
 */
export function ProgressLine({ label, done, total }: { label: string; done?: number; total?: number }) {
  const pct = done !== undefined && total ? Math.round(Math.min(1, Math.max(0, done / total)) * 100) : null;
  return <div className="pd-progress-line" role="status">
    <span>{label}</span>
    <div className={`pd-send-bar${pct === null ? ' indeterminate' : ''}`} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} {...(pct === null ? {} : { 'aria-valuenow': pct })}>
      <span style={pct === null ? undefined : { width: `${Math.max(3, pct)}%` }} />
    </div>
  </div>;
}
