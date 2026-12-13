import type { ChangeKind, ChangeState, Difference } from '@kineticrouter/portal-contract/upstreams';
import { Sub2ApiError } from '@kineticrouter/sub2api-client';
import { accountServes, canSchedule, ownAccountOf } from '@kineticrouter/upstream-client';
import { logger } from '../logger.js';
import { OwnSessionExpired, UpstreamsError, changeErrors } from './errors.js';
import {
  WireError, isRef, notNeededWhy, resolveRef, resolveSymbols, scrub, trialNamesOf, trialWhat,
  type AllowList, type CheckResult, type HandlerRegistry, type IdOrRef, type KeyBox, type Keeper, type Op, type OpHandler, type OpOutcome, type OwnWire, type PanelWire, type Ref, type RunContext, type StepRecord,
} from './ops.js';
import { targetsOf } from './plan.js';
import type { AccountKeyChoice, ChangeRecord, ChangeRun, MadeItem, MadeWrite, UpstreamStore, WriteLease } from './store.js';

/**
 * Sends a change's ops one by one (design 7; a step marked `together`, a
 * price test's sending step, runs on while the next steps start): each op is checked against a
 * fresh read just before it goes out ("already as planned" is done without a
 * request), recorded `sent` durably before its request, sent exactly once
 * (never retried), read back when its outcome is not known, and recorded
 * with what it made. A run stops at the first step that is not done, at the
 * 60-second window, when the write lock is lost, or when the server drains;
 * `always` steps (a test key's delete) still run after a stop unless the
 * server is draining. Before the first op that takes something away, the
 * accounts that must keep serving the model (`keepers`) are read again.
 *
 * Every write of a run is conditional on its run id (a finished change keeps
 * its last one, which the next run takes it over from): recovery (`recover`)
 * gives an interrupted change a new one, so a run that lost its lease can
 * never overwrite what was recovered. A 401 from your own Sub2API
 * (OwnSessionExpired) is recorded as "not sent", the change is finished, and
 * the original error is thrown on so the console signs in again.
 *
 * The executor holds no lock itself: the caller (changes.ts) takes the write
 * lock and hands its lease in. The changes this process is running are kept
 * here, so a second run of the same change is refused and recovery skips them.
 */

export type ExecutorOptions = {
  store: UpstreamStore;
  /** Every op kind's handler. A function is called once, on first use (the factories of own-writer.ts, panel-keys.ts and probe-live.ts). */
  handlers: HandlerRegistry | (() => HandlerRegistry);
  /** Seals and opens keys this dashboard makes. A function is called once, on first use. */
  keys: KeyBox | (() => KeyBox);
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  /** No new step starts this long after the run's first (default 60 s). */
  windowMs?: number;
  /** Writes one account's chosen key (default: the store's single-entry method). OwnService passes one that runs under its lock. */
  setKeyChoice?: (accountId: string, value: AccountKeyChoice | null) => Promise<void>;
};

/** The wires of one admin request: your Sub2API with that admin's session, and the panels. */
export type RunWires = { own: OwnWire; panel(upstreamId: string): PanelWire };

/**
 * One run of a change: applying it (attempt 1), a Retry (a later attempt of
 * `apply`), an undo or clean-up (`undo`; a Retry undo is a later attempt).
 * `change` is as stored and already held by `runId`.
 */
export type RunInput = {
  change: ChangeRecord;
  runId: string;
  run: ChangeRun;
  attempt: number;
  /** This run's ops with their positions, in order. */
  steps: Array<{ position: number; op: Op }>;
  allow: AllowList;
  lease: WriteLease;
  /** Positions of create steps sent more than 24 hours ago: read back by name before they may be sent again (Retry, C32). */
  readBackFirst?: number[];
  /**
   * Price and speed tests: the spend cap held for the run (USD). Handed to
   * the handlers on the run context as `capUsd` (test-key caps, the stop rule).
   */
  capUsd?: number;
  /** No new step starts this long after the run's first (default: the executor's window). Tests take longer: their requests are streamed and may wait. */
  windowMs?: number;
  /**
   * Price and speed tests: why no new step may start now, or null (75 s after
   * the run's first request: no key is made and nothing more is sent). Steps
   * flagged `always` (the log read, the deletes) still run.
   */
  stopWhen?: (now: number) => string | null;
};

/** Check again: the read-backs of a change's steps whose outcome is not known, under the write lock. */
export type CheckInput = { change: ChangeRecord; runId: string; lease: WriteLease; allow: AllowList };

export interface Executor {
  /** Runs the ops and returns the change as finished. Throws the original error of your own Sub2API's 401 after recording it. */
  run(input: RunInput, wires: RunWires): Promise<ChangeRecord>;
  /** Reads back the steps whose outcome is not known and records what it finds. Sends nothing. */
  check(input: CheckInput, wires: RunWires): Promise<ChangeRecord>;
  /** Marks changes left `applying` or `undoing` by a run that is not running in this process (design 7.6). Returns how many. */
  recover(): Promise<number>;
  /** A run context that only reads (previews of undo and clean-up): anything else sent through it is refused. */
  readContext(change: ChangeRecord, wires: RunWires, allow: AllowList): RunContext;
  /** An op's check against a fresh read, through a context that only reads (retry previews, Check again of made items). Errors: undefined. */
  probe(change: ChangeRecord, op: Op, wires: RunWires, allow: AllowList): Promise<CheckResult | undefined>;
  /** An op's read-back through a context that only reads (Clean up's search for what a create made). Errors: an unknown outcome. */
  readBack(change: ChangeRecord, position: number, op: Op, sentAt: number, wires: RunWires, allow: AllowList): Promise<OpOutcome>;
  /** Whether this process is running a change. */
  isRunning(changeId: string): boolean;
  /** Starts no new step; records in-flight steps as soon as they return. Called first by the BFF's shutdown. */
  drain(): Promise<void>;
  readonly draining: boolean;
}

/** How long drain() waits for running changes to record their last step (the BFF exits 15 s after a signal). */
const DRAIN_WAIT_MS = 12_000;
/** A create sent this long ago is past Sub2API's Idempotency-Key window, so a Retry reads it back by name first (C32). */
export const IDEMPOTENCY_TTL_MS = 24 * 3_600_000;

const iso = (time: number) => new Date(time).toISOString();
export const STOP = {
  window: 'Stopped to stay within the time limit. Press Retry for the rest.',
  draining: 'The server was restarting. Nothing more was sent.',
  lease: 'The lock was lost. Nothing more was sent.',
  interrupted: 'The server stopped while this was being sent: its result is not known. Press Check again.',
  session: 'Your session on your Sub2API ended, so nothing was sent. Sign in again, then press Retry.',
  restartWrite: 'Written, but not read back: the server was restarting. Press Check again.',
  skipped: 'Not sent: the server was restarting. The key is listed as left over.',
  moved: 'It is not as this change expects any more, so nothing was sent.',
} as const;
const isTest = (kind: ChangeKind) => kind === 'price_test' || kind === 'speed_test';

/**
 * How long a step waits before asking a panel again after it answered 429
 * (its limiter: the request was not handled), 35 s in all. Asked for by the
 * owner on 9 Dec 2026, after dafeiai refused three key deletes a minute into
 * a Model discovery run. Reads and key deletes only: a create or an edit is never
 * sent twice. Only while a change runs, never for a preview or Check again,
 * and a step that is not `always` waits only within the run's time limit.
 */
export const PANEL_LIMIT_WAITS_MS = [5_000, 10_000, 20_000] as const;

/** A panel's limiter refused the request (not a key's spending cap running out). */
const limitedByPanel = (error: unknown): error is WireError => error instanceof WireError && error.kind === 'http' && error.status === 429 && !/QUOTA/i.test(error.reason ?? '');

/** What a step says when a panel limits requests: plainly, with the panel's own words after. */
export function panelLimitedText(waitedMs: number, said: string): string {
  const words = scrub(said).trim();
  const what = waitedMs ? `The panel kept answering “too many requests” for ${Math.round(waitedMs / 1000)} s` : 'The panel answered “too many requests”';
  return `${what}, so nothing was sent. Try again in a minute.${words ? ` (The panel said: ${words})` : ''}`;
}

/**
 * Why a change recovered after a restart stopped: a step cut off while it
 * was sent is not known (Check again reads it back); a step that had already
 * failed or was not known keeps its own words; otherwise nothing was being
 * sent, and the next step (or every step) was simply never sent.
 */
function restartMessage(steps: StepRecord[]): string {
  if (steps.some(step => step.state === 'interrupted')) return STOP.interrupted;
  const problem = steps.find(step => step.state !== 'done' && step.state !== 'planned' && step.message);
  if (problem?.message) return problem.message;
  const next = steps.find(step => step.state !== 'done');
  if (!steps.some(step => step.state === 'done')) return 'The server restarted before anything was sent.';
  return next ? `The server restarted before step ${next.position + 1} was sent. Nothing more was sent.` : 'The server restarted. Nothing more was sent.';
}

/** The newest record of each position of one run (later attempts win), in position order. */
export function latestSteps(change: Pick<ChangeRecord, 'steps'>, run: ChangeRun): Map<number, StepRecord & { attempt: number }> {
  const latest = new Map<number, StepRecord & { attempt: number }>();
  for (const step of change.steps) {
    if (step.run !== run) continue;
    const kept = latest.get(step.position);
    if (!kept || step.attempt >= kept.attempt) {
      const { run: _run, ...record } = step;
      latest.set(step.position, record);
    }
  }
  return new Map([...latest.entries()].sort(([left], [right]) => left - right));
}

/** The run a change belongs to now (undo once an undo started), and its latest attempt (0: none yet). */
export function activeRun(change: Pick<ChangeRecord, 'state' | 'steps'>): { run: ChangeRun; attempt: number } {
  const run: ChangeRun = change.state === 'undoing' || change.state === 'undone' || change.state === 'undo_stopped' ? 'undo' : 'apply';
  const attempt = Math.max(0, ...change.steps.filter(step => step.run === run).map(step => step.attempt));
  return { run, attempt };
}

/**
 * How a change stands once a run ended, from the newest record of each step:
 * - apply: every step done → applied (a test: final); a step not known →
 *   unknown; nothing done and every failure certain or not sent → failed;
 *   else stopped (a test that made something: final);
 * - undo: every step done → undone; else undo_stopped.
 */
export function stateAfter(kind: ChangeKind, run: ChangeRun, steps: StepRecord[]): ChangeState {
  if (run === 'undo') return steps.every(step => step.state === 'done') ? 'undone' : 'undo_stopped';
  if (steps.length && steps.every(step => step.state === 'done')) return isTest(kind) ? 'final' : 'applied';
  if (steps.some(step => step.state === 'unknown' || step.state === 'interrupted' || step.state === 'sent')) return 'unknown';
  const madeSomething = steps.some(step => step.state === 'done');
  const certain = steps.every(step => step.state !== 'failed' || step.definite === true || step.notSent === true);
  if (!madeSomething && certain) return 'failed';
  return isTest(kind) ? 'final' : 'stopped';
}

/** What an error thrown by a handler means for its step. `notSent`: the request never ran (or never went out). */
export function failureOf(error: unknown): { notSent: boolean; message: string; status: number | null } {
  if (error instanceof UpstreamsError) return { notSent: true, message: error.message, status: error.status };
  if (error instanceof Sub2ApiError) {
    if (error.status === 423) return { notSent: true, message: changeErrors.complianceRequired().message, status: 423 };
    if (error.status === 401) return { notSent: true, message: STOP.session, status: 401 };
    // Refused by middleware before the handler ran (C24), such as RATE_LIMITED.
    if (error.status === 429) return { notSent: true, message: scrub(error.message), status: error.status };
    return { notSent: false, message: scrub(error.message || `Your Sub2API answered ${error.status}.`), status: error.status };
  }
  if (error instanceof WireError) {
    const refused = error.kind === 'http' && (error.status === 401 || error.status === 403 || error.status === 429);
    return { notSent: refused, message: scrub(error.message), status: error.status };
  }
  return { notSent: false, message: scrub(error instanceof Error ? error.message : String(error)) || 'The request failed.', status: null };
}

/** One step's log line, from an allowlist of fields: never a reply, a body or a key. */
function logStep(change: ChangeRecord, step: StepRecord, status: number | null) {
  const op = step.op as Op & { upstreamId?: unknown };
  logger.info({
    scope: 'upstreams-change', changeId: change.id, kind: change.kind, position: step.position, op: op.kind, state: step.state,
    ...(typeof op.upstreamId === 'string' ? { upstreamId: op.upstreamId } : {}), ...(status !== null ? { status } : {}),
  }, 'Change step');
}

/**
 * A provider.createKey outcome hands over the key it made, sealed, with the
 * origins it was sealed for (ops.ts OpOutcome `sealedKey`, `origins`; panel-keys.ts
 * also sends them as `created`, with the key's hint). The executor keeps it
 * in the made item, in the same write as the step, and never in the step.
 */
type SealedOutcome = OpOutcome & { created?: { sealed?: string; origins?: string[]; keyHint?: string } };
const sealedOf = (outcome: SealedOutcome | undefined) => (outcome?.state === 'done' ? outcome.sealedKey : undefined) ?? outcome?.created?.sealed;
const originsOf = (outcome: SealedOutcome | undefined) => (outcome?.state === 'done' ? outcome.origins : undefined) ?? outcome?.created?.origins;
/** The account as read right after its create (own-writer.ts CreatedAccountRead): what the made item keeps as its values as created. */
type AsCreatedRead = { modelMapping: Record<string, string>; priority: number; concurrency: number; loadFactor: number | null };
const asCreatedRead = (after: unknown): AsCreatedRead | undefined => {
  if (!after || typeof after !== 'object') return undefined;
  const read = after as Partial<AsCreatedRead>;
  return read.modelMapping && typeof read.modelMapping === 'object' && typeof read.priority === 'number' && typeof read.concurrency === 'number'
    ? { modelMapping: { ...read.modelMapping }, priority: read.priority, concurrency: read.concurrency, loadFactor: typeof read.loadFactor === 'number' ? read.loadFactor : null }
    : undefined;
};
type Choice = { accountId: string; value: AccountKeyChoice | null };

/** The step record an outcome gives, starting from the step as it was sent (or checked). Only `{id, name, hint}` of a result is kept. */
function recordOf(step: StepRecord, outcome: OpOutcome): StepRecord {
  if (outcome.state === 'done') {
    const result = outcome.result;
    return {
      ...step, state: 'done', message: null,
      ...(result ? { result: { ...(result.id !== undefined ? { id: result.id } : {}), ...(result.name !== undefined ? { name: result.name } : {}), ...(result.hint !== undefined ? { hint: result.hint } : {}) } } : {}),
      ...(outcome.before !== undefined ? { before: outcome.before } : {}), ...(outcome.after !== undefined ? { after: outcome.after } : {}),
      ...(outcome.note ? { note: outcome.note } : {}), ...(outcome.warning ? { warning: outcome.warning } : {}),
    };
  }
  if (outcome.state === 'failed') {
    return { ...step, state: 'failed', message: scrub(outcome.message), notSent: outcome.notSent ?? false, definite: outcome.definite, ...(outcome.difference ? { difference: outcome.difference } : {}) };
  }
  return { ...step, state: 'unknown', message: scrub(outcome.message), ...(outcome.foundId ? { foundId: outcome.foundId } : {}) };
}

class TakenOver extends Error {}

export function createExecutor(options: ExecutorOptions): Executor {
  const { store } = options;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const windowMs = options.windowMs ?? 60_000;
  const setKeyChoice = options.setKeyChoice ?? ((accountId: string, value: AccountKeyChoice | null) => store.setAccountKeyChoice(accountId, value));
  let handlers: HandlerRegistry | undefined;
  let keys: KeyBox | undefined;
  const registry = () => handlers ??= typeof options.handlers === 'function' ? options.handlers() : options.handlers;
  const keyBox = () => keys ??= typeof options.keys === 'function' ? options.keys() : options.keys;
  const handlerOf = (op: Op) => registry()[op.kind] as unknown as OpHandler<Op>;
  const running = new Map<string, Promise<unknown>>();
  let draining = false;

  /** Holds a change as running in this process while `task` runs. */
  async function hold<T>(changeId: string, task: () => Promise<T>): Promise<T> {
    if (running.has(changeId)) throw changeErrors.changeRunning(null);
    const promise = task();
    running.set(changeId, promise.catch(() => undefined));
    try { return await promise; } finally { running.delete(changeId); }
  }

  const refused = () => Promise.reject(new UpstreamsError(403, 'READ_ONLY', 'A preview sends nothing.'));

  /** A panel's wire that asks again after a 429 (PANEL_LIMIT_WAITS_MS), for reads and deletes, while `until` (ms) allows. */
  function patient(panel: PanelWire, until: number): PanelWire {
    return {
      upstreamId: panel.upstreamId, platform: panel.platform,
      withKey: input => panel.withKey(input),
      request: async (method, path, body, headers) => {
        let waited = 0;
        for (let attempt = 0; ; attempt++) {
          try { return await panel.request(method, path, body, headers); } catch (error) {
            if (!limitedByPanel(error)) throw error;
            const pause = method === 'GET' || method === 'DELETE' ? PANEL_LIMIT_WAITS_MS[attempt] : undefined;
            if (pause === undefined || draining || now() + pause > until) throw new WireError(error.kind, error.status, error.reason, panelLimitedText(waited, error.message));
            await wait(pause);
            waited += pause;
          }
        }
      },
    };
  }

  /** `patientUntil`: a running step's panel requests ask again after a 429 until then (ms); without it (previews, Check again), never. */
  function contextOf(change: ChangeRecord, runId: string, latest: Map<number, StepRecord>, wires: RunWires, allow: AllowList, deadline: number, position: number, readOnly = false, patientUntil?: number): RunContext {
    const known = () => [...latest.values()].map(step => ({ position: step.position, result: step.result?.id ? step.result : step.foundId ? { id: step.foundId } : undefined }));
    const own: OwnWire = readOnly ? { request: (method, path, body, headers) => method === 'GET' ? wires.own.request(method, path, body, headers) : refused() } : wires.own;
    return {
      changeId: change.id, runId, position,
      resolve: (id: IdOrRef) => {
        const value = resolveRef(id, known());
        if (!value) throw new UpstreamsError(409, 'STEP_NOT_MADE', 'An earlier step of this change did not make what this one needs. Press Check again, or Clean up.');
        return value;
      },
      own,
      panel: (upstreamId: string) => {
        const panel = patientUntil === undefined ? wires.panel(upstreamId) : patient(wires.panel(upstreamId), patientUntil);
        if (!readOnly) return panel;
        return { upstreamId: panel.upstreamId, platform: panel.platform, request: (method, path, body, headers) => method === 'GET' ? panel.request(method, path, body, headers) : refused(), withKey: () => refused() };
      },
      get keys() { return keyBox(); },
      sealedKey: (ref: Ref) => store.readMadeKey(`${change.id}:${ref.step}`),
      allow,
      draining: () => draining,
      deadline,
      now,
      wait,
    };
  }

  /** What a step's outcome made or removed (design 7.7): the made item written with the step, and a key choice to set or clear after. */
  function madeOf(change: ChangeRecord, latest: Map<number, StepRecord>, items: Map<string, MadeItem>, position: number, op: Op, outcome: SealedOutcome | { state: 'skipped' }, at: string): { made?: MadeWrite; choice?: Choice } {
    const resolved = (id: IdOrRef) => isRef(id) ? resolveRef(id, [...latest.values()]) : id;
    const live = (item: MadeItem) => item.state !== 'removed';
    const byKey = (upstreamId: string, keyId: string | undefined) => [...items.values()].find(item => live(item) && item.upstreamId === upstreamId && item.keyId === keyId);
    const byAccount = (accountId: string | undefined) => [...items.values()].find(item => live(item) && item.accountId === accountId);
    const write = (item: MadeItem, keySealed?: string | null): MadeWrite => {
      items.set(item.id, item);
      return { item, ...(keySealed !== undefined ? { keySealed } : {}) };
    };
    switch (op.kind) {
      case 'provider.createKey': {
        if (outcome.state !== 'done' && outcome.state !== 'unknown') return {};
        const id = outcome.state === 'done' ? outcome.result?.id : outcome.foundId;
        if (!id) return {};
        const kept = items.get(`${change.id}:${position}`);
        const done = outcome.state === 'done' ? outcome : undefined;
        const item: MadeItem = {
          id: `${change.id}:${position}`, changeId: change.id, upstreamId: op.upstreamId, purpose: op.purpose, accountId: null, keyId: id, state: 'key',
          data: {
            ...kept?.data, keyName: done?.result?.name ?? resolveSymbols(op.name, { changeId: change.id }),
            ...(done?.result?.hint ?? done?.created?.keyHint ? { keyHint: done?.result?.hint ?? done?.created?.keyHint } : {}), providerGroup: op.providerGroup,
            ...(originsOf(done) ? { origins: [...originsOf(done)!] } : {}),
            createdAt: kept?.data.createdAt ?? at, updatedAt: at,
          },
        };
        return { made: write(item, sealedOf(done) || undefined) };
      }
      case 'own.createAccount': {
        if (outcome.state !== 'done' && outcome.state !== 'unknown') return {};
        const accountId = outcome.state === 'done' ? outcome.result?.id : outcome.foundId;
        const kept = items.get(`${change.id}:${op.key.step}`);
        if (!accountId || !kept) return {};
        const item: MadeItem = {
          ...kept, accountId, state: 'account',
          data: {
            ...kept.data, groupId: op.groupId, accountName: (outcome.state === 'done' ? outcome.result?.name : undefined) ?? resolveSymbols(op.name, { changeId: change.id }),
            baseUrl: op.baseUrl, platform: op.platform,
            // As Sub2API read it back right after the create; as sent when that read is not kept.
            asCreated: (outcome.state === 'done' ? asCreatedRead(outcome.after) : undefined)
              ?? { modelMapping: { ...op.modelMapping }, priority: op.priority, concurrency: op.concurrency, loadFactor: op.loadFactor },
            updatedAt: at,
          },
        };
        if (outcome.state !== 'done') return { made: write(item) };
        // Verified (the read after it shows the account has its key): the sealed key is no longer needed.
        const keyOp = latest.get(op.key.step)?.op;
        const keyId = kept.keyId ?? '';
        const key = keyOp?.kind === 'provider.createKey' && keyOp.platform === 'oneapi' ? kept.data.keyName ?? keyId : keyId;
        return { made: write(item, null), choice: { accountId, value: { upstreamId: op.upstreamId, key, name: kept.data.keyName ?? null, at } } };
      }
      case 'own.setSchedulable': {
        if (outcome.state !== 'done' || !isRef(op.accountId)) return {};
        const kept = byAccount(resolved(op.accountId));
        if (!kept?.data.asCreated) return {};
        return { made: write({ ...kept, data: { ...kept.data, asCreated: { ...kept.data.asCreated, schedulable: op.after }, updatedAt: at } }) };
      }
      case 'provider.sendTests': {
        // Its key's last request was sent: the sealed key is no longer needed.
        const kept = items.get(`${change.id}:${op.key.step}`);
        return kept ? { made: write({ ...kept, data: { ...kept.data, updatedAt: at } }, null) } : {};
      }
      case 'provider.deleteKey': {
        const kept = byKey(op.upstreamId, resolved(op.keyId));
        if (!kept) return {};
        if (outcome.state === 'done') return { made: write({ ...kept, state: 'removed', data: { ...kept.data, removedAt: at, updatedAt: at } }, null) };
        // A test key's delete that failed or was skipped leaves the key over; an undo's failed delete keeps it as it was (Retry undo).
        if (op.always) return { made: write({ ...kept, state: 'leftover', data: { ...kept.data, updatedAt: at } }, null) };
        return {};
      }
      case 'own.deleteAccount': {
        if (outcome.state !== 'done') return {};
        const accountId = resolved(op.accountId);
        const kept = byAccount(accountId);
        if (!kept || !accountId) return {};
        const keyLeft = Boolean(kept.keyId);
        return { made: write({ ...kept, state: keyLeft ? 'key' : 'removed', data: { ...kept.data, updatedAt: at, ...(keyLeft ? {} : { removedAt: at }) } }), choice: { accountId, value: null } };
      }
      default:
        return {};
    }
  }

  /** Reads the keepers again: null when one of each is schedulable and serves its model now, else why nothing is taken away. */
  async function keepersHold(keepers: Keeper[], ctx: RunContext): Promise<string | null> {
    for (const keeper of keepers) {
      let serving = false;
      for (const id of keeper.accountIds) {
        let accountId: string;
        try { accountId = ctx.resolve(id); } catch { continue; }
        try {
          const raw = await ctx.own.request('GET', `admin/accounts/${encodeURIComponent(accountId)}`);
          const account = ownAccountOf(raw && typeof raw === 'object' ? raw as Record<string, unknown> : {});
          if (account.groupIds.includes(keeper.groupId) && canSchedule(account, ctx.now()) && accountServes({ models: Object.keys(account.modelMapping ?? {}), ignoresModelList: account.ignoresModelList }, keeper.model)) { serving = true; break; }
        } catch (error) {
          if (error instanceof OwnSessionExpired) throw error;
        }
      }
      if (!serving) return `Nothing else serves ${keeper.model} in group ${keeper.groupId} right now, so nothing was taken away. Check that group in Sub2API, then press Retry.`;
    }
    return null;
  }

  /** Trial mode: the groups an account op's account is in now (a fresh read), for the allow-list check just before it is sent. */
  async function groupsNow(ctx: RunContext, op: Op): Promise<Map<string, string[]>> {
    const found = new Map<string, string[]>();
    if (op.kind !== 'own.setSchedulable' && op.kind !== 'own.updateAccount' && op.kind !== 'own.deleteAccount') return found;
    let accountId: string;
    try { accountId = ctx.resolve(op.accountId); } catch { return found; }
    const raw = await ctx.own.request('GET', `admin/accounts/${encodeURIComponent(accountId)}`);
    found.set(accountId, ownAccountOf(raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}).groupIds);
    return found;
  }

  /** Records a finished run: its state, why it stopped, its targets with real ids; terminal states keep no sealed key. */
  async function finish(change: ChangeRecord, run: ChangeRun, runId: string, latest: Map<number, StepRecord>, stopMessage: string | null): Promise<ChangeRecord> {
    const steps = [...latest.values()];
    const state = stateAfter(change.kind, run, steps);
    const at = iso(now());
    const problem = steps.find(step => step.state !== 'done' && step.message);
    const done = state === 'applied' || state === 'undone' || state === 'final';
    const finished: ChangeRecord = {
      // The run id stays: the next run (retry, undo, check) takes the change over from it.
      ...change, runId, state, updatedAt: at,
      // A test stopped early (its time was up, say) is final but keeps why it stopped: its result gives it for each request not sent.
      message: done && !(isTest(change.kind) && stopMessage) ? null : stopMessage ?? problem?.message ?? null,
      ...(state === 'undone' && !change.undoneAt ? { undoneAt: at } : {}),
      targets: run === 'apply' ? [...new Set([...change.targets, ...targetsOf(steps.map(step => step.op), id => isRef(id) ? resolveRef(id, steps) : id)])] : change.targets,
    };
    if (!await store.saveChange(finished, runId)) return (await store.getChange(change.id)) ?? finished;
    // A test's key still there once it is final (its delete never ran, or Check again found it only later) is left over:
    // the result, the log and Needs attention list it, and Clean up offers its delete (5.4).
    if (state === 'final' && isTest(change.kind)) {
      const keys = (await store.listMadeItems()).filter(item => item.changeId === change.id && item.state === 'key');
      const stored = keys.length ? await store.getChange(change.id) : undefined;
      const newest = stored ? [...latestSteps(stored, run).values()].at(-1) : undefined;
      if (newest) {
        const { attempt, ...record } = newest;
        for (const item of keys) await store.saveStep(change.id, runId, run, attempt, newest.position, record, { item: { ...item, state: 'leftover', data: { ...item.data, updatedAt: at } }, keySealed: null });
      }
    }
    if (state === 'failed' || state === 'undone' || state === 'final') {
      for (const item of await store.listMadeItems()) if (item.changeId === change.id && item.hasSealedKey) await store.clearMadeKey(item.id);
    }
    return (await store.getChange(change.id)) ?? finished;
  }

  async function keepChoices(change: ChangeRecord, choices: Choice[]) {
    for (const choice of choices) {
      await setKeyChoice(choice.accountId, choice.value).catch((error: unknown) => {
        logger.warn({ scope: 'upstreams-change', changeId: change.id, failure: { name: error instanceof Error ? error.name : 'Error' } }, 'Could not keep the key choice of an account this change made');
      });
    }
  }

  async function runSteps(input: RunInput, wires: RunWires): Promise<ChangeRecord> {
    const { runId, run, attempt, allow, lease } = input;
    const change: ChangeRecord = structuredClone(input.change);
    const latest = new Map<number, StepRecord>([...latestSteps(change, run).entries()].map(([position, { attempt: _attempt, ...step }]) => [position, step]));
    const items = new Map((await store.listMadeItems()).map(item => [item.id, item]));
    const deadline = now() + (input.windowMs ?? windowMs);
    const choices: Choice[] = [];
    let sessionEnded: unknown;
    let stopMessage: string | null = null;
    let keepersChecked = false;

    /** A name in a message is the real one: `{changeId6}` and `{changeId}` are put in (an account a set-up makes, say). */
    const named = (text: string | null | undefined) => typeof text === 'string' ? resolveSymbols(text, { changeId: change.id }) : text;
    const save = async (position: number, record: StepRecord, made?: MadeWrite, status: number | null = null) => {
      const step: StepRecord = {
        ...record, position, updatedAt: iso(now()),
        ...(record.message ? { message: named(record.message) } : {}), ...(record.note ? { note: named(record.note) } : {}), ...(record.warning ? { warning: named(record.warning) } : {}),
      };
      if (!await store.saveStep(change.id, runId, run, attempt, position, step, made)) throw new TakenOver();
      latest.set(position, step);
      logStep(change, step, status);
    };

    try {
      // This attempt's steps start `planned` (a first apply was created with them). A retried step keeps when it was last sent.
      for (const { position, op } of input.steps) {
        if (change.steps.some(step => step.run === run && step.attempt === attempt && step.position === position)) continue;
        const kept = latest.get(position);
        await save(position, { position, op, state: 'planned', updatedAt: '', ...(kept?.sentAt ? { sentAt: kept.sentAt } : {}) });
      }
    } catch (error) {
      if (error instanceof TakenOver) return (await store.getChange(change.id)) ?? change;
      throw error;
    }

    /** Runs one step: true when done, false when it stopped the run, 'halt' when it was not sent (left planned) because the server began draining or the lock was lost meanwhile. */
    const runOne = async (position: number, op: Op, always = false): Promise<boolean | 'halt'> => {
      // An `always` step (a test key's delete) may wait out a panel's limiter past the run's time limit; others stop at it.
      const patientUntil = always || op.always ? Number.POSITIVE_INFINITY : deadline;
      const ctx: RunContext & { capUsd?: number } = Object.assign(contextOf(change, runId, latest, wires, allow, deadline, position, false, patientUntil), input.capUsd !== undefined ? { capUsd: input.capUsd } : {});
      const base: StepRecord = latest.get(position) ?? { position, op, state: 'planned', updatedAt: '' };
      const handler = handlerOf(op);
      const fail = async (failure: { message: string; difference?: Difference[]; status?: number | null }) => {
        const { made } = madeOf(change, latest, items, position, op, { state: 'failed', message: failure.message, definite: true }, iso(now()));
        await save(position, { ...base, state: 'failed', message: failure.message, notSent: true, definite: true, ...(failure.difference ? { difference: failure.difference } : {}) }, made, failure.status ?? null);
        return false;
      };
      try {
        // Before the first op that takes something away: something else must still serve each model.
        if (!always && op.subtractive && op.keepers?.length && !keepersChecked) {
          keepersChecked = true;
          const why = await keepersHold(op.keepers, ctx);
          if (why) return await fail({ message: why });
        }
        let outcome: SealedOutcome | undefined;
        const sentBefore = base.sentAt ? Date.parse(base.sentAt) : NaN;
        if (input.readBackFirst?.includes(position) && Number.isFinite(sentBefore)) {
          const found = await handler.readBack(op, ctx, sentBefore);
          if (found.state === 'done') outcome = { ...found, note: found.note ?? 'Found by its name: the earlier attempt made it.' };
        }
        if (!outcome) {
          const check = await handler.check(op, ctx);
          if (Array.isArray(check)) return await fail({ message: STOP.moved, difference: check });
          if (check === 'already') {
            outcome = { state: 'done', note: 'Already so: nothing was sent.' };
          } else {
            if (!allow.open) {
              const groups = await groupsNow(ctx, op);
              const refused = allow.refused(op, { groupsOf: id => groups.get(id), resolve: id => { try { return ctx.resolve(id); } catch { return undefined; } }, names: trialNamesOf([...change.steps.map(step => step.op), ...input.steps.map(step => step.op)]) });
              if (refused) return await fail({ message: changeErrors.notAllowed(trialWhat(refused)).message, status: 403 });
            }
            // The reads above take seconds: no new write starts once draining began or the lock is gone (7.6). The step stays planned.
            if (draining) { stopMessage = STOP.draining; return 'halt'; }
            if (!await lease.alive()) { stopMessage = STOP.lease; return 'halt'; }
            const sentAt = now();
            await save(position, { ...base, state: 'sent', sentAt: iso(sentAt), message: null });
            let status: number | null = null;
            try {
              outcome = await handler.send(op, ctx);
            } catch (error) {
              if (error instanceof OwnSessionExpired) throw error;
              const failure = failureOf(error);
              status = failure.status;
              outcome = failure.notSent ? { state: 'failed', message: failure.message, notSent: true, definite: true } : { state: 'unknown', message: failure.message };
            }
            if (draining && outcome.state !== 'failed') {
              // Recorded as soon as the write returns, without its read-back.
              const { made } = madeOf(change, latest, items, position, op, outcome, iso(now()));
              await save(position, { ...recordOf(latest.get(position)!, outcome), state: 'unknown', message: STOP.restartWrite }, made, status);
              stopMessage = STOP.draining;
              return false;
            }
            if (outcome.state === 'unknown') {
              try { outcome = await handler.readBack(op, ctx, sentAt); } catch (error) {
                if (error instanceof OwnSessionExpired) throw error;
                outcome = { state: 'unknown', message: failureOf(error).message };
              }
            }
          }
        }
        const { made, choice } = madeOf(change, latest, items, position, op, outcome, iso(now()));
        await save(position, recordOf(latest.get(position) ?? base, outcome), made);
        if (choice) choices.push(choice);
        return outcome.state === 'done';
      } catch (error) {
        if (error instanceof TakenOver) throw error;
        const current = latest.get(position) ?? base;
        if (error instanceof OwnSessionExpired) {
          sessionEnded = error.original;
          stopMessage = STOP.session;
          // Refused by your Sub2API's session check: the handler never ran (C24).
          await save(position, { ...current, state: 'failed', message: STOP.session, notSent: true, definite: true }, undefined, 401);
          return false;
        }
        const failure = failureOf(error);
        if (current.state === 'sent') {
          await save(position, { ...current, state: 'unknown', message: failure.message }, undefined, failure.status);
          return false;
        }
        return await fail({ message: failure.message, status: failure.status });
      }
    };

    /** Steps marked `together` still running, the first of them that did not end done, and an error one threw. */
    const running: Array<Promise<unknown>> = [];
    let unwell = false;
    let thrown: { error: unknown } | null = null;
    const settle = async () => {
      while (running.length) await Promise.all(running.splice(0));
      if (thrown) throw thrown.error;
    };
    try {
      let stoppedAt = -1;
      for (let index = 0; index < input.steps.length; index++) {
        const { position, op } = input.steps[index]!;
        // An `always` step (a test's log read, a key's delete) waits for the steps still running.
        if (op.always) await settle();
        if (unwell) { stoppedAt = index; break; }
        if (draining) { stopMessage = STOP.draining; stoppedAt = index; break; }
        if (now() > deadline) { stopMessage = STOP.window; stoppedAt = index; break; }
        const stopWhy = op.always ? null : input.stopWhen?.(now()) ?? null;
        if (stopWhy) { stopMessage = stopWhy; stoppedAt = index; break; }
        if (!await lease.alive()) { stopMessage = STOP.lease; stoppedAt = index; break; }
        if (op.together) {
          // It runs on while the next steps start (the next provider group's key); a failure stops the run before its next step.
          running.push(runOne(position, op).then(result => { if (result !== true) unwell = true; }, (error: unknown) => { unwell = true; thrown ??= { error }; }));
          continue;
        }
        const result = await runOne(position, op);
        if (result === 'halt') { stoppedAt = index; break; }
        if (!result) { stoppedAt = index + 1; break; }
      }
      await settle();
      // `always` steps not reached (a test key's delete) still run, unless the server is draining or the lock is gone.
      const skip = async (position: number, op: Op) => {
        const { made } = madeOf(change, latest, items, position, op, { state: 'skipped' }, iso(now()));
        await save(position, { ...latest.get(position)!, state: 'planned', message: STOP.skipped, notSent: true }, made);
      };
      if (stoppedAt >= 0 && sessionEnded === undefined) {
        for (const { position, op } of input.steps.slice(stoppedAt)) {
          if (!op.always) continue;
          // The key it acts on was never made (the run stopped before its create, or the create failed): nothing to send, and no failure.
          const notNeeded = notNeededWhy(op, latest);
          if (notNeeded) { await save(position, { ...latest.get(position)!, state: 'planned', message: notNeeded, notSent: true, notNeeded: true }); continue; }
          if (draining || lease.lost) { await skip(position, op); continue; }
          if (await runOne(position, op, true) === 'halt') await skip(position, op);
        }
      }
    } catch (error) {
      // Nothing is left running when the run gives up.
      await Promise.allSettled(running);
      if (error instanceof TakenOver) return (await store.getChange(change.id)) ?? change;
      throw error;
    }

    await keepChoices(change, choices);
    const finished = await finish(change, run, runId, latest, stopMessage);
    if (sessionEnded !== undefined) throw sessionEnded;
    return finished;
  }

  async function checkSteps(input: CheckInput, wires: RunWires): Promise<ChangeRecord> {
    const { runId, allow } = input;
    const change: ChangeRecord = structuredClone(input.change);
    const { run } = activeRun(change);
    const latest = latestSteps(change, run);
    const plain = new Map<number, StepRecord>([...latest.entries()].map(([position, { attempt: _attempt, ...step }]) => [position, step]));
    const items = new Map((await store.listMadeItems()).map(item => [item.id, item]));
    const choices: Choice[] = [];
    let sessionEnded: unknown;
    try {
      for (const [position, step] of latest) {
        if (step.state !== 'unknown' && step.state !== 'interrupted' && step.state !== 'sent') continue;
        if (!await input.lease.alive()) break;
        const ctx = contextOf(change, runId, plain, wires, allow, now() + windowMs, position, true);
        let outcome: SealedOutcome;
        try {
          outcome = await handlerOf(step.op).readBack(step.op, ctx, step.sentAt ? Date.parse(step.sentAt) : now());
        } catch (error) {
          if (error instanceof OwnSessionExpired) { sessionEnded = error.original; break; }
          outcome = { state: 'unknown', message: failureOf(error).message };
        }
        const at = iso(now());
        const { attempt, ...current } = step;
        const { made, choice } = madeOf(change, plain, items, position, step.op, outcome, at);
        const record: StepRecord = { ...recordOf(current, outcome), position, updatedAt: at };
        if (!await store.saveStep(change.id, runId, run, attempt, position, record, made)) throw new TakenOver();
        plain.set(position, record);
        logStep(change, record, null);
        if (choice) choices.push(choice);
      }
    } catch (error) {
      if (error instanceof TakenOver) return (await store.getChange(change.id)) ?? change;
      throw error;
    }
    await keepChoices(change, choices);
    const finished = await finish(change, run, runId, plain, null);
    if (sessionEnded !== undefined) throw sessionEnded;
    return finished;
  }

  function readContextOf(change: ChangeRecord, wires: RunWires, allow: AllowList): RunContext {
    const latest = new Map<number, StepRecord>([...latestSteps(change, 'apply').entries()].map(([position, { attempt: _attempt, ...step }]) => [position, step]));
    return contextOf(change, change.runId ?? '', latest, wires, allow, now() + windowMs, 0, true);
  }

  return {
    get draining() { return draining; },
    isRunning: changeId => running.has(changeId),

    run(input, wires) {
      return hold(input.change.id, () => runSteps(input, wires));
    },

    check(input, wires) {
      return hold(input.change.id, () => checkSteps(input, wires));
    },

    readContext: readContextOf,

    async probe(change, op, wires, allow) {
      try {
        return await handlerOf(op).check(op, readContextOf(change, wires, allow));
      } catch (error) {
        if (error instanceof OwnSessionExpired) throw error.original;
        return undefined;
      }
    },

    async readBack(change, position, op, sentAt, wires, allow) {
      const latest = new Map<number, StepRecord>([...latestSteps(change, 'apply').entries()].map(([at, { attempt: _attempt, ...step }]) => [at, step]));
      try {
        return await handlerOf(op).readBack(op, contextOf(change, change.runId ?? '', latest, wires, allow, now() + windowMs, position, true), sentAt);
      } catch (error) {
        if (error instanceof OwnSessionExpired) throw error.original;
        return { state: 'unknown', message: failureOf(error).message };
      }
    },

    async recover() {
      let recovered = 0;
      for (const open of await store.listOpenChanges()) {
        if (running.has(open.id) || !open.runId) continue;
        const runId = `recover${now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
        const { run } = activeRun(open);
        // Taken over first: the run that left it can no longer write to it.
        if (!await store.saveChange({ ...open, runId }, open.runId)) continue;
        const latest = latestSteps(open, run);
        const at = iso(now());
        // A test's keys that still exist are left over: Clean up offers their delete.
        const leftovers: MadeWrite[] = isTest(open.kind)
          ? (await store.listMadeItems()).filter(item => item.changeId === open.id && item.state === 'key').map(item => ({ item: { ...item, state: 'leftover' as const, data: { ...item.data, updatedAt: at } }, keySealed: null }))
          : [];
        for (const [position, step] of latest) {
          if (step.state !== 'sent') continue;
          const { attempt, ...record } = step;
          const interrupted: StepRecord = { ...record, state: 'interrupted', message: STOP.interrupted, updatedAt: at };
          await store.saveStep(open.id, runId, run, attempt, position, interrupted, leftovers.shift());
          latest.set(position, { ...interrupted, attempt });
        }
        // Leftover keys with no interrupted step to go with are written with the newest step, as it now is.
        const newest = [...latest.values()].at(-1);
        if (newest) {
          const { attempt, ...record } = newest;
          for (const made of leftovers) await store.saveStep(open.id, runId, run, attempt, newest.position, record, made);
        }
        const after = (await store.getChange(open.id)) ?? open;
        const steps = [...latestSteps(after, run).values()];
        const state = stateAfter(open.kind, run, steps);
        await store.saveChange({ ...after, runId, state, updatedAt: at, message: state === 'applied' || state === 'undone' || state === 'final' ? null : restartMessage(steps) }, runId);
        recovered++;
      }
      return recovered;
    },

    async drain() {
      draining = true;
      const active = [...running.values()];
      if (!active.length) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(active),
        new Promise<void>(resolve => { timer = setTimeout(resolve, DRAIN_WAIT_MS); timer.unref?.(); }),
      ]);
      if (timer) clearTimeout(timer);
    },
  };
}
