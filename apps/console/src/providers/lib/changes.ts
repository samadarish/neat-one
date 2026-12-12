import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { changeRequestSchema, type AppliedChange, type ChangeActions, type ChangeRequest, type ChangeState, type ChangeStep, type ConfirmKind, type NeedsConfirm } from '@kineticrouter/portal-contract/upstreams';
import { changesApi, errorCode, refreshReads, touchedBy, usePlan } from './upstreams';
import { relative } from './format';

/**
 * How the console makes a change and follows it to the end: a client token
 * per click (a click sent twice starts one change), and when the reply never
 * arrives, the change found again by that token (design 13.3).
 */

/** How often a change whose reply never arrived is looked up, and how long after that no entry means it never started. Tests shorten them. */
export const changeTiming = { pollMs: 3_000, giveUpMs: 30_000, liveMs: 1_500 };

const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
/** A client token: 22 random characters, made for each click. */
export function newClientToken(): string {
  const bytes = new Uint8Array(22);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return [...bytes].map(byte => TOKEN_ALPHABET[byte % 64]).join('');
}

const statusOf = (error: unknown) => error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : undefined;

/**
 * Whether the reply to a change never arrived: it timed out, the connection
 * dropped, or something between the console and the server answered instead
 * (a proxy's 502 or 524 without the server's own error). The change may still
 * have started, so it is looked up by its client token.
 */
export function replyLost(error: unknown): boolean {
  const code = errorCode(error);
  const status = statusOf(error);
  return code === 'TIMEOUT' || code === 'NETWORK_ERROR' || (status !== undefined && status >= 500 && Boolean(code?.startsWith('HTTP_')));
}

/** What the server sent besides the message (who holds the lock, the values Undo would overwrite), when the API client passes it on. */
export function errorDetails(error: unknown): Record<string, unknown> | undefined {
  const details = error && typeof error === 'object' && 'details' in error ? (error as { details?: unknown }).details : undefined;
  return details && typeof details === 'object' && !Array.isArray(details) ? details as Record<string, unknown> : undefined;
}

/** States in which a run still holds the write lock. */
export const runningStates: ReadonlySet<ChangeState> = new Set<ChangeState>(['applying', 'undoing']);

/** A refusal shown as a banner above the preview, in the dialog's words (13.4). */
export type ChangeProblem = { code: string | undefined; tone: 'warning' | 'danger'; title: string; text?: string };

/** A refused change in words: the three the dialogs name, and anything else as its own message. */
export function problemOf(error: Error): ChangeProblem {
  const code = errorCode(error);
  const details = errorDetails(error);
  if (code === 'PLAN_CHANGED') return { code, tone: 'warning', title: 'Something changed on your Sub2API since this preview. Check the new steps.', text: 'The new preview is below. Nothing was sent: press again to apply it.' };
  if (code === 'CHANGE_RUNNING') {
    const admin = typeof details?.admin === 'string' ? details.admin : undefined;
    const since = typeof details?.since === 'string' ? details.since : undefined;
    return { code, tone: 'warning', title: admin ? `Another change is being applied (by ${admin}${since ? `, started ${relative(since)}` : ''}). Try again when it finishes.` : error.message };
  }
  if (code === 'PROVIDER_BUSY') return { code, tone: 'warning', title: error.message };
  return { code, tone: 'danger', title: error.message };
}

/** The buttons a change offers now: the server's, else what its state allows. */
export function actionsOf(change: AppliedChange): ChangeActions {
  if (change.actions) return change.actions;
  const none: ChangeActions = { undo: false, tryAgain: false, retry: false, cleanUp: false, check: false, retryUndo: false };
  switch (change.state) {
    case 'applied': return { ...none, undo: change.undo.possible };
    case 'failed': return { ...none, tryAgain: true };
    case 'stopped': return { ...none, retry: true, cleanUp: true };
    case 'unknown': return { ...none, check: true };
    case 'undo_stopped': return { ...none, retryUndo: true, check: true };
    case 'final': return { ...none, cleanUp: Boolean(change.leftover?.length) };
    default: return none;
  }
}

/** Whether Undo is offered for a change. */
export const canUndo = (change: AppliedChange) => actionsOf(change).undo;

/** An undone change that never finished applying was cleaned up rather than undone. */
export const cleanedUp = (change: AppliedChange) => change.state === 'undone' && change.steps.some(step => step.state !== undefined && step.state !== 'done');

/**
 * The step a change stopped at (failed, not known, or cut off), from 1, and
 * how many steps it has. A stop with none of those (the time limit, a lost
 * lock, a restart between steps) stopped at the first step after the last
 * one made, which was never sent.
 */
export function stopOf(steps: ChangeStep[]): { at: number; step: ChangeStep } | undefined {
  let index = steps.findIndex(step => step.state === 'failed' || step.state === 'unknown' || step.state === 'interrupted');
  if (index < 0) {
    const lastDone = steps.map(step => step.state).lastIndexOf('done');
    index = steps.findIndex((step, at) => at > lastDone && step.state === 'planned');
  }
  return index < 0 ? undefined : { at: index + 1, step: steps[index]! };
}

/** The step a Retry starts from, from 1: the first one not done. */
export const retryFrom = (steps: ChangeStep[]) => {
  const index = steps.findIndex(step => step.state !== 'done');
  return (index < 0 ? steps.length : index) + 1;
};
/** In a retry preview, which step of the change its first request is, from 1. */
export const planStartsAt = (steps: ChangeStep[]) => (steps[0]?.position ?? 0) + 1;

/** "Steps 1-2 were made." for the steps done before a stop. */
export function madeText(steps: ChangeStep[]): string {
  const done = steps.map((step, index) => step.state === 'done' ? index + 1 : 0).filter(Boolean);
  if (!done.length) return 'Nothing was made.';
  if (done.length === 1) return `Step ${done[0]} was made.`;
  const run = done.every((value, index) => index === 0 || value === done[index - 1]! + 1);
  return run ? `Steps ${done[0]}-${done.at(-1)} were made.` : `Steps ${done.slice(0, -1).join(', ')} and ${done.at(-1)} were made.`;
}

const sentence = (text: string | null | undefined) => (text ?? '').trim().replace(/[.!?]+$/, '');

/** Where a change stands, in a sentence (13.4). */
export function outcomeText(change: AppliedChange): string {
  const message = sentence(change.message);
  switch (change.state) {
    case 'failed': return `Nothing was changed${message ? `: ${message}` : ''}.`;
    case 'stopped': {
      const stop = stopOf(change.steps);
      const why = message || sentence(stop?.step.message);
      return `Stopped at step ${stop?.at ?? '?'} of ${change.steps.length}${why ? `: ${why}` : ''}. ${madeText(change.steps)}`;
    }
    case 'unknown': {
      const stop = stopOf(change.steps);
      const why = sentence(stop?.step.message) || message;
      return `Step ${stop?.at ?? '?'} of ${change.steps.length}: its result is not known${why ? ` (${why})` : ''}. Check again reads it back; then retry the rest or clean up.`;
    }
    case 'undo_stopped': {
      const run = change.undoRun ?? [];
      const stop = stopOf(run);
      const why = message || sentence(stop?.step.message);
      return `The undo stopped${stop ? ` at step ${stop.at} of ${run.length}` : ''}${why ? `: ${why}` : ''}. Retry the undo, or check again if a step’s result is not known.`;
    }
    case 'applying': return 'It is being applied now.';
    case 'undoing': return 'It is being undone now.';
    case 'final': return change.leftover?.length ? `Finished. A temporary key could not be deleted: ${change.leftover.map(item => item.name).join(', ')}. Clean up deletes it.` : 'Finished. Tests are paid for, so there is nothing to undo.';
    // A change whose every object was deleted by hand is finished with its reason ("Nothing was left to undo: …").
    case 'undone': return message ? `${message}.` : cleanedUp(change) ? 'Cleaned up.' : 'Undone.';
    default: return message ? `${message}.` : 'Applied.';
  }
}

/** What a tracked send is doing. `checking`: the reply never arrived, so the change is being looked up by its client token. */
export type Tracked<T> =
  | { phase: 'idle' }
  | { phase: 'sending' }
  | { phase: 'checking' }
  | { phase: 'done'; result?: T; change?: AppliedChange }
  | { phase: 'not_started' }
  | { phase: 'refused'; error: Error };

/**
 * Sends one change request with a fresh client token and follows it to its
 * end. A reply that never arrived (a timeout, a dropped connection) turns into
 * "Result not known yet: checking…": the change log is asked for the entry
 * that token started every 3 s until it leaves applying or undoing. No entry
 * 30 s after the reply was lost means it never started. `onDone` gets the
 * reply (`result`) or, after a lost reply, the change found (`change`).
 */
export function useTrackedSend<T>(onDone: (done: { result?: T; change?: AppliedChange }) => void) {
  const client = useQueryClient();
  const [state, setState] = useState<Tracked<T>>({ phase: 'idle' });
  // The change as it is sent (its steps' states, a test step's requests): looked up by the click's token, for the progress bar.
  const [live, setLive] = useState<AppliedChange>();
  const [sends, setSends] = useState(0);
  const startedAt = useRef(0);
  const token = useRef<string | undefined>(undefined);
  const lostAt = useRef(0);
  const done = useRef(onDone);
  done.current = onDone;

  const finish = useCallback((value: { result?: T; change?: AppliedChange }) => {
    setState({ phase: 'done', ...value });
    // Everything: a change on your Sub2API or a panel (a set-up, who serves a model, an address switch, a test, an undo) can alter any report.
    void refreshReads(client, touchedBy.everything);
    done.current(value);
  }, [client]);

  const send = useCallback((call: (clientToken: string) => Promise<T>) => {
    const clientToken = newClientToken();
    token.current = clientToken;
    startedAt.current = Date.now();
    setLive(undefined);
    setSends(count => count + 1);
    setState({ phase: 'sending' });
    call(clientToken).then(result => {
      if (token.current === clientToken) finish({ result });
    }, (error: unknown) => {
      if (token.current !== clientToken) return;
      if (replyLost(error)) { lostAt.current = Date.now(); setState({ phase: 'checking' }); return; }
      setState({ phase: 'refused', error: error instanceof Error ? error : new Error('The request could not be completed.') });
    });
  }, [finish]);

  const reset = useCallback(() => { token.current = undefined; setLive(undefined); setState({ phase: 'idle' }); }, []);
  // A late reply after the dialog is gone changes nothing.
  useEffect(() => () => { token.current = undefined; }, []);

  useEffect(() => {
    const clientToken = token.current;
    if (state.phase !== 'checking' || !clientToken) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const tick = async () => {
      // undefined: the server could not be asked; null: it has no such entry yet.
      let found: AppliedChange | null | undefined;
      try { found = await changesApi.byClient(clientToken); } catch { found = undefined; }
      if (stopped || token.current !== clientToken) return;
      if (found) setLive(found);
      if (found && !runningStates.has(found.state)) { finish({ change: found }); return; }
      if (found === null && Date.now() - lostAt.current >= changeTiming.giveUpMs) { setState({ phase: 'not_started' }); return; }
      timer = setTimeout(() => void tick(), changeTiming.pollMs);
    };
    timer = setTimeout(() => void tick(), changeTiming.pollMs);
    return () => { stopped = true; clearTimeout(timer); };
  }, [state.phase, finish]);

  // While the reply is awaited, the change is looked up every changeTiming.liveMs so the dialog can show how far it got.
  // Not there yet (the server has not saved it) or not answering: looked up again; the reply ends it either way.
  useEffect(() => {
    const clientToken = token.current;
    if (state.phase !== 'sending' || !clientToken) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const tick = async () => {
      let found: AppliedChange | null | undefined;
      try { found = await changesApi.byClient(clientToken); } catch { found = undefined; }
      if (stopped || token.current !== clientToken) return;
      if (found) setLive(found);
      timer = setTimeout(() => void tick(), changeTiming.liveMs);
    };
    timer = setTimeout(() => void tick(), Math.min(600, changeTiming.liveMs));
    return () => { stopped = true; clearTimeout(timer); };
  }, [state.phase, sends]);

  return { state, send, reset, live, startedAt: startedAt.current, busy: state.phase === 'sending' || state.phase === 'checking' };
}

/** What a dialog's progress bar reads from a send it follows (useTrackedSend). */
export type SendTracking = { state: Tracked<unknown>; busy: boolean; live?: AppliedChange; startedAt: number };

/** Which request field a confirm tick sets. tuned_account is the undo's `confirm` instead. */
const tickFields: Partial<Record<ConfirmKind, 'allowExplicitList' | 'allowAddModels'>> = { explicit_list: 'allowExplicitList', add_models: 'allowAddModels' };

/** A request with the preview's ticks set where its kind takes them. */
export function withTicks(request: ChangeRequest, ticks: ReadonlySet<ConfirmKind>): ChangeRequest {
  const next: Record<string, unknown> = { ...request };
  for (const kind of ticks) {
    const field = tickFields[kind];
    if (!field) continue;
    if (field === 'allowExplicitList' && request.kind !== 'model_routing') continue;
    if (request.kind === 'accounts_route' || request.kind === 'remove_accounts') continue;
    next[field] = true;
  }
  return next as ChangeRequest;
}

/** The request a change was made from, when the server sends it, so Try again can preview it afresh. */
export function requestOf(change: AppliedChange): ChangeRequest | undefined {
  const parsed = changeRequestSchema.safeParse((change as { request?: unknown }).request);
  return parsed.success ? parsed.data : undefined;
}

/**
 * One change from preview to result, as every change dialog runs it: the plan
 * follows the request and the ticks, Apply sends the plan shown (its hash and a
 * new client token), a refusal shows as a banner (PLAN_CHANGED loads the new
 * preview), and a change that did not finish shows what happened with what can
 * be done next. `onApplied` runs when every step is done.
 */
export function useChangeFlow(base: ChangeRequest | null, onApplied: (change: AppliedChange) => void) {
  const [ticks, setTicks] = useState<ReadonlySet<ConfirmKind>>(new Set());
  const [outcome, setOutcome] = useState<AppliedChange>();
  const baseKey = JSON.stringify(base);
  // Ticks, and the questions they answered, belong to one request.
  const asked = useRef(new Map<ConfirmKind, NeedsConfirm>());
  useEffect(() => { setTicks(new Set()); asked.current = new Map(); }, [baseKey]);
  const request = useMemo(() => base && withTicks(base, ticks), [baseKey, ticks]); // eslint-disable-line react-hooks/exhaustive-deps
  const plan = usePlan(request);
  const tracked = useTrackedSend<AppliedChange>(done => {
    const change = done.change ?? done.result;
    if (!change) return;
    if (change.state === 'applied') onApplied(change);
    else setOutcome(change);
  });
  const { state, reset } = tracked;
  // Another choice clears what a refusal said about the last one.
  useEffect(() => { if (state.phase === 'refused' || state.phase === 'not_started') reset(); }, [JSON.stringify(request)]); // eslint-disable-line react-hooks/exhaustive-deps
  // A refusal that means the preview is out of date loads the new one.
  useEffect(() => {
    if (state.phase === 'refused' && ['PLAN_CHANGED', 'CHANGE_BLOCKED', 'NOTHING_TO_CHANGE'].includes(errorCode(state.error) ?? '')) void plan.refetch();
  }, [state]); // eslint-disable-line react-hooks/exhaustive-deps

  for (const item of plan.data?.needsConfirm ?? []) asked.current.set(item.kind, item);
  /** The ticks to show: those the preview asks for, and those already ticked (a re-plan may no longer ask). */
  const confirms = [...asked.current.values()].filter(item => tickFields[item.kind] && ((plan.data?.needsConfirm ?? []).some(other => other.kind === item.kind) || ticks.has(item.kind)));
  const tick = (kind: ConfirmKind, on: boolean) => setTicks(current => { const next = new Set(current); if (on) next.add(kind); else next.delete(kind); return next; });
  const current = plan.data && !plan.isPlaceholderData && !plan.isFetching && !plan.isError ? plan.data : undefined;
  const ready = Boolean(request && current?.hash && !current.blocked && current.steps.length > 0) && !tracked.busy;
  const apply = () => {
    if (!request || !current?.hash || tracked.busy) return;
    const planHash = current.hash;
    tracked.send(clientToken => changesApi.apply({ request, planHash, clientToken }));
  };
  const tryAgain = () => { setOutcome(undefined); reset(); void plan.refetch(); };
  const restart = () => { setOutcome(undefined); reset(); setTicks(new Set()); asked.current = new Map(); };
  return { request, plan, tracked, outcome, setOutcome, confirms, ticks, tick, ready, apply, tryAgain, restart };
}

export type ChangeFlow = ReturnType<typeof useChangeFlow>;
