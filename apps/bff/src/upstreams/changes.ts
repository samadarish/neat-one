import {
  changeRequestSchema, spendLimitsOf,
  type AppliedChange, type OverviewChange, type ApplyChangeInput, type ChangeActions, type ChangeKind, type ChangePlan, type ChangeRequest, type ChangeStep, type CheckChangeInput, type Difference,
  type NeedsConfirm, type Platform, type ProbePlanInput, type RetryChangeInput, type SpeedTestPlanInput, type TestSpend, type UndoChangeInput, type UndoPlan, type WriteKind,
} from '@kineticrouter/portal-contract/upstreams';
import { Sub2ApiError } from '@kineticrouter/sub2api-client';
import { accountServes, hostOf, type OwnAccountRaw, type OwnSnapshot } from '@kineticrouter/upstream-client';
import { kindAllowed, platformAllowed, writePlatformsOf, type UpstreamsSettings } from './config.js';
import { OwnSessionExpired, UpstreamsError, changeErrors, trialRefusedText } from './errors.js';
import { IDEMPOTENCY_TTL_MS, activeRun, latestSteps, type Executor, type RunWires } from './executor.js';
import { AllowList, isRef, newChangeId, newRunId, notNeededWhy, opShape, planHash, resolveRef, resolveSymbols, shownName, trialNamesOf, trialWhat, type Keeper, type Op, type StepRecord, type TrialRefusal } from './ops.js';
import { buildPlan, foreignRoutingRefs, inverseOps, modelsRemovedHere, servingAfter, tunedSince, type BuiltPlan } from './plan.js';
import type { ChangeWorld, OwnService } from './own.js';
import { FIND_KEY_USD, testWindowOf, type BuiltTestRun, type ModelTestRunInput, type TestRunContext } from './probe-live.js';

/** What a test plan is built from: a price test, a model speed test, or a quick test of one model. */
export type TestPlanInputs = ProbePlanInput | SpeedTestPlanInput | ModelTestRunInput;
import type { ChangeRecord, LockHolder, MadeItem, PendingSpend, UpstreamRecord, UpstreamStore, WriteLease } from './store.js';
import { releaseReservation, testDetail } from './test-spend.js';

/**
 * The change log of Stage 3 (design 7, 3c, 3d): a preview with its hash,
 * apply (one change at a time under the write lock, from a fresh read of
 * your Sub2API whose plan must hash as the preview did), the log with each
 * entry's steps and the buttons it offers, Check again, Retry, Undo and
 * Clean up with their own previews and hashes, what a provider still has
 * before it may be deleted, and price and speed tests as changes.
 *
 * Everything runs inside the requesting administrator's HTTP request, with
 * their session (`ChangeScope.wires`), and the executor (executor.ts) sends
 * the requests. Nothing here sends a request itself; previews only read.
 */

/** Who asks, and the wires and reader of their request. */
export type ChangeScope = {
  adminId: string;
  adminName: string;
  /** OwnService with this request's reader (withReader). */
  own: OwnService;
  /** Your Sub2API with this admin's session, and the panels. */
  wires(): RunWires;
};

/**
 * Price and speed tests (T4, probe-live.ts and service.ts): what planning a
 * run needs about a provider, the plan (with its hash), and what a finished
 * run spent and answers.
 */
export type TestHooks = {
  context(upstreamId: string, now: number): Promise<TestRunContext>;
  plan(kind: 'price_test' | 'speed_test', context: TestRunContext, input: TestPlanInputs): BuiltTestRun;
  /** Right before the run is sent: the run with the cap held for it, so the handlers make each test key's spending cap from it. */
  begin?(input: { kind: 'price_test' | 'speed_test'; upstreamId: string; changeId: string; built: BuiltTestRun; capUsd: number }): void | Promise<void>;
  /** While the run is sent: why no new step may start (its time is up), or null. */
  timeUp?(changeId: string, now: number): string | null;
  /** While the run is sent: how many requests the key made at step `keyStep` has started, or undefined when the run is not in this server's memory. */
  sentSoFar?(changeId: string, keyStep: number): number | undefined;
  /**
   * After the run: what the panel shows it charged (its log rows, else the
   * keys' own counters; never an estimate or a cap), whether part of it is
   * not known yet (and what a later read of the logs looks for), and the reply.
   */
  finish(input: { kind: 'price_test' | 'speed_test'; upstreamId: string; change: ChangeRecord; built: BuiltTestRun; capUsd: number }): Promise<{ spentUsd: number; spend: TestSpend; pending?: PendingSpend; result: Record<string, unknown> }>;
};

export type ChangeServiceOptions = {
  store: UpstreamStore;
  executor: Executor;
  settings: Pick<UpstreamsSettings, 'mode' | 'writes' | 'writeAllow' | 'writeKinds' | 'writePlatforms'>;
  /** The providers as kept (name and panel type). */
  providers(): Promise<UpstreamRecord[]>;
  now?: () => number;
  /**
   * Takes the provider locks a run needs (a sync holds them while it reads,
   * since refresh tokens are single-use), waiting at most 5 s each, else 409
   * PROVIDER_BUSY. Returns their release. Left out: none is taken.
   */
  holdProviders?(upstreamIds: string[]): Promise<() => void>;
  tests?: TestHooks;
};

/** Something a provider still has, which keeps it from being deleted (section 8). */
export type UsageItem = { kind: 'key' | 'account' | 'leftover' | 'change'; id: string; name: string };

export interface ChangeService {
  plan(scope: ChangeScope, request: ChangeRequest): Promise<ChangePlan>;
  apply(scope: ChangeScope, input: ApplyChangeInput): Promise<AppliedChange>;
  /** Every Stage 3 change, newest first. `client`: only the change that click started (none: an empty list). */
  log(filter?: { provider?: string; client?: string; adminId?: string }): Promise<AppliedChange[]>;
  /** Just the changes that need attention or polling on Overview. */
  overviewLog(): Promise<OverviewChange[]>;
  /** The change log's size, and the changes that need you (stopped part-way, result not known, undo stopped), for the section tabs (summary.ts). */
  logSummary(): Promise<{ total: number; unfinished: string[] }>;
  check(scope: ChangeScope, changeId: string, input: CheckChangeInput): Promise<AppliedChange>;
  retryPlan(scope: ChangeScope, changeId: string): Promise<ChangePlan>;
  retry(scope: ChangeScope, changeId: string, input: RetryChangeInput): Promise<AppliedChange>;
  undoPlan(scope: ChangeScope, changeId: string): Promise<UndoPlan>;
  undo(scope: ChangeScope, changeId: string, input: UndoChangeInput): Promise<AppliedChange>;
  /** Made items and undoable entries naming a provider: any → 409 PROVIDER_IN_USE on its delete. */
  usage(upstreamId: string): Promise<UsageItem[]>;
  /** Check again (section 8): reads each item a provider still has and forgets the ones that are gone. Returns what is left. */
  checkMade(scope: ChangeScope, upstreamId: string): Promise<UsageItem[]>;
  /** A price test's or model speed test's preview. */
  testPlan(scope: ChangeScope, kind: 'price_test' | 'speed_test', upstreamId: string, input: TestPlanInputs): Promise<BuiltTestRun['plan']>;
  /** Runs a price test or model speed test as a change, within today's budgets. */
  test(scope: ChangeScope, kind: 'price_test' | 'speed_test', upstreamId: string, input: TestPlanInputs & { planHash: string; clientToken: string }): Promise<Record<string, unknown>>;
  /** The kind gate (UPSTREAMS_WRITE_KINDS): 403 before anything is read. Undo, clean-up and check never call it. */
  gateKind(kind: ChangeKind): void;
  /** The panel-type gate (UPSTREAMS_WRITE_PLATFORMS) for these providers: 403 before anything is read from Sub2API. */
  gateProviders(upstreamIds: string[]): Promise<void>;
}

/** A change as kept (store.ts ChangeRecord: with the preview's step texts, the last undo's, and a test's reply). */
type Kept = ChangeRecord;

const iso = (time: number) => new Date(time).toISOString();
const list = (names: string[]) => names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
const isTest = (kind: ChangeKind): kind is 'price_test' | 'speed_test' => kind === 'price_test' || kind === 'speed_test';
/** The write kind a change needs: a model speed test is a price test; deleting paused accounts is a change of who serves a model. */
const writeKindOf = (kind: ChangeKind): WriteKind => kind === 'speed_test' ? 'price_test' : kind === 'remove_accounts' ? 'model_routing' : kind;
/** Why a change that deleted accounts cannot be undone (ChangeRecord.final). */
const DELETED_FINAL = 'Deleted accounts and keys cannot be brought back. To use a provider group again, switch it on in the chooser or use Use in my groups: that makes a new key and account.';
/** Why an earlier change cannot be undone while a later one changed the same thing. */
const blockedBy = (blocker: Kept) => blocker.final ? `“${blocker.title}” changed the same thing later, and cannot be undone.` : `Undo “${blocker.title}” first: it changed the same thing later.`;
const sameList = (left: string[] | null | undefined, right: string[] | null | undefined) => JSON.stringify([...left ?? []].sort()) === JSON.stringify([...right ?? []].sort());
const mappingText = (mapping: Record<string, string> | undefined) => Object.keys(mapping ?? {}).length ? Object.keys(mapping ?? {}).join(', ') : 'every model';
const sameMapping = (left: Record<string, string> | undefined, right: Record<string, string> | undefined) => JSON.stringify(Object.entries(left ?? {}).sort()) === JSON.stringify(Object.entries(right ?? {}).sort());
const changeNotFound = () => new UpstreamsError(404, 'CHANGE_NOT_FOUND', 'This change is no longer in the log.');
/** Ops that make a key and an account for your Sub2API: a set-up, whatever kind of change carries them (UPSTREAMS_WRITE_KINDS `setup`). */
const setsUp = (op: Op) => op.kind === 'own.createAccount' || (op.kind === 'provider.createKey' && op.purpose === 'setup');
/** Who the write lock names while a read of the log recovers interrupted changes (it lets go at once). */
const RECOVERING = 'Recovering';
const NOTHING_LEFT = 'Nothing is left to undo.';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** A step's preview line for an op (undo and clean-up steps, and steps whose preview text was not kept). */
export function describeOp(op: Op): ChangeStep {
  const { method, path } = opShape(op);
  const call = `${method} ${path.replace(/\{step (\d+)\}/g, '{the new one}')}`;
  const own = (text: string): ChangeStep => ({ on: 'own', where: 'Your Sub2API', text, call });
  const at = (upstreamId: string, where: string, text: string): ChangeStep => ({ on: 'provider', where, upstreamId, text, call });
  switch (op.kind) {
    case 'own.setGroupRouting': {
      const keys = Object.keys(op.keys);
      const flag = op.enabled.before === op.enabled.after ? '' : op.enabled.after ? ', with Model Routing on' : ', and switch Model Routing off';
      return own(`In ${op.groupName}, set the Model Routing rule${keys.length > 1 ? 's' : ''} for ${list(keys)}${flag}`);
    }
    // An account a set-up makes is named with its change's id (`{changeId6}`): shown as "…" until the real name is put in.
    case 'own.updateAccount':
      if (op.field === 'base_url') return own(`Point ${shownName(op.accountName)} at ${hostOf(op.after) ?? op.after}`);
      if (op.field === 'expires_at') return own(`Clear ${shownName(op.accountName)}’s expiry`);
      return own(op.change === 'add' ? `Put ${list(op.models)} back in ${shownName(op.accountName)}’s model list` : `Take ${list(op.models)} out of ${shownName(op.accountName)}’s model list`);
    case 'own.setSchedulable': return own(op.after ? `Switch ${shownName(op.accountName)} on` : `Pause ${shownName(op.accountName)}`);
    case 'own.deleteAccount': return own(`Delete the account ${shownName(op.accountName)}`);
    case 'own.createAccount': return own(`Create the account ${shownName(op.name)}`);
    case 'provider.createKey': return at(op.upstreamId, op.upstreamName, `Create a key named ${shownName(op.name)}`);
    case 'provider.checkKey': return at(op.upstreamId, op.upstreamName, 'Check the new key');
    case 'provider.deleteKey': return at(op.upstreamId, op.upstreamName, `Delete the key ${shownName(op.name)}`);
    case 'provider.sendTests': return at(op.upstreamId, op.upstreamName, `Send ${op.requests.length} test request${op.requests.length === 1 ? '' : 's'} with ${shownName(op.name)}`);
    case 'provider.readTestLogs': return at(op.upstreamId, op.upstreamName, 'Read what the test requests were charged');
  }
}

/** The Model Routing map a routing step read back right after its write, in whatever shape the handler kept it (null: not kept). */
function routingMapOf(after: unknown): Record<string, string[]> | null {
  if (!after || typeof after !== 'object' || Array.isArray(after)) return null;
  const value = after as Record<string, unknown>;
  const map = value.modelRouting ?? value.model_routing ?? value;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  const entries = Object.entries(map as Record<string, unknown>);
  if (!entries.every(([, ids]) => Array.isArray(ids))) return null;
  return Object.fromEntries(entries.map(([key, ids]) => [key, (ids as unknown[]).map(String)]));
}

export function createChangeService(options: ChangeServiceOptions): ChangeService {
  const { store, executor, settings } = options;
  const now = options.now ?? Date.now;
  const holdProviders = options.holdProviders ?? (async () => () => undefined);
  const allow = () => AllowList.parse(settings.writeAllow);
  /** This process runs one write at a time, before PostgreSQL is even asked (design 7.6). */
  let busy: LockHolder | null = null;
  /** A read of the log recovering interrupted changes in this process: a run waits for it instead of being refused. */
  let recovering: Promise<void> | null = null;

  const providerMap = async () => new Map((await options.providers()).map(provider => [provider.id, provider]));
  const removedHere = async () => modelsRemovedHere((await store.listChanges()).map(change => ({ state: change.state, steps: change.steps.filter(step => step.run === 'apply') })));
  const gateKind = (kind: ChangeKind) => { if (!kindAllowed(settings, writeKindOf(kind))) throw changeErrors.kindOff(writeKindOf(kind)); };
  const gatePlatforms = (platforms: Platform[]) => { for (const platform of platforms) if (!platformAllowed(settings, platform)) throw changeErrors.platformOff(platform); };
  const gateProviders = async (upstreamIds: string[]) => {
    if (!upstreamIds.length) return;
    const providers = await providerMap();
    gatePlatforms(upstreamIds.map(id => providers.get(id)?.platform).filter((platform): platform is Platform => Boolean(platform)));
  };
  /** The providers a request names, whose locks a run takes. */
  const providersOf = (request: ChangeRequest): string[] => request.kind === 'setup' ? [request.upstreamId] : request.kind === 'model_routing' ? [...new Set((request.sources ?? []).map(source => source.upstreamId))] : [];
  const opPlatforms = (ops: Op[]) => [...new Set(ops.flatMap(op => 'platform' in op && op.kind.startsWith('provider.') ? [op.platform as Platform] : []))];
  /**
   * The providers whose locks a later run of a change takes (retry, undo,
   * clean-up, Check again; design 4.2: a Sub2API panel's refresh token is
   * single-use): every provider its ops reach on a panel, and those a set-up,
   * on/backup/off or test names, as apply and tests take them.
   */
  const panelsOf = (change: Kept, ops: Op[]) => [...new Set([
    ...(change.kind === 'setup' || change.kind === 'model_routing' || isTest(change.kind) ? change.upstreamIds : []),
    ...ops.flatMap(op => op.kind.startsWith('provider.') ? [(op as Extract<Op, { kind: `provider.${string}` }>).upstreamId] : []),
  ])];
  const appliedOps = (change: Kept) => [...latestSteps(change, 'apply').values()].map(step => step.op);

  /** Holds the one write lock of the feature while `task` runs: 409 CHANGE_RUNNING with who holds it. Interrupted changes are recovered first. */
  async function locked<T>(scope: ChangeScope, title: string, task: (lease: WriteLease) => Promise<T>): Promise<T> {
    // A read of the log recovering interrupted changes lets go at once: wait for it rather than refuse.
    while (recovering) await recovering.catch(() => undefined);
    if (busy) throw changeErrors.changeRunning(busy);
    const holder: LockHolder = { adminId: scope.adminId, adminName: scope.adminName, title, since: iso(now()) };
    busy = holder;
    try {
      let lease = await store.tryWriteLock(holder);
      // Another server's read of the log may hold it for its recovery this moment: it lets go at once (about a second at most).
      for (let tries = 0; !lease && tries < 10; tries++) {
        if ((await store.writeLockHolder().catch(() => undefined))?.title !== RECOVERING) break;
        await sleep(100);
        lease = await store.tryWriteLock(holder);
      }
      if (!lease) throw changeErrors.changeRunning((await store.writeLockHolder().catch(() => undefined)) ?? null);
      try {
        await executor.recover();
        await releaseReservations();
        return await task(lease);
      } finally { await lease.release(); }
    } finally { busy = null; }
  }

  /**
   * Test spend still held by a run that is not running (cut off by a
   * restart), released under the write lock (no other run can hold one
   * then): it no longer holds today's budget, and what the panel shows it
   * charged is booked as later reads of its logs find it (test-spend.ts).
   */
  async function releaseReservations(): Promise<void> {
    for (const row of await store.openReservations().catch(() => [])) {
      if (executor.isRunning(row.changeId)) continue;
      await releaseReservation(store, row).catch(() => undefined);
    }
  }

  /** A new change, kept before anything is sent. A clash of random ids takes another id. */
  async function create(record: Kept): Promise<Kept> {
    for (let tries = 0; ; tries++) {
      try {
        await store.createChange(record);
        return record;
      } catch (error) {
        if (!(error instanceof UpstreamsError) || error.code !== 'CHANGE_EXISTS' || tries >= 3) throw error;
        record = { ...record, id: newChangeId() };
      }
    }
  }

  /** Takes a finished change over for a new run (retry, undo, check): false when another run holds it. */
  async function takeOver(change: Kept, patch: Partial<Kept>): Promise<Kept | undefined> {
    const runId = newRunId();
    const next: Kept = { ...change, ...patch, runId, updatedAt: iso(now()) };
    return await store.saveChange(next, change.runId ?? '') ? next : undefined;
  }

  // ------------------------------------------------ The log

  /** A later change that is not undone and touched the same thing (per routing key, per account): it must be undone first (7.8). */
  function blockerOf(change: Kept, all: Kept[]): Kept | undefined {
    if (!change.targets.length) return undefined;
    // The store lists changes in the order they were made.
    const index = all.findIndex(item => item.id === change.id);
    return all.slice(index + 1).find(later => !isTest(later.kind)
      && later.state !== 'undone' && later.state !== 'failed' && later.targets.some(target => change.targets.includes(target)));
  }

  function actionsOf(change: Kept, items: MadeItem[], blocked: boolean, gone: boolean): ChangeActions {
    const leftover = items.some(item => item.changeId === change.id && item.state === 'leftover');
    return {
      undo: change.state === 'applied' && !blocked && !gone && !change.final,
      tryAgain: change.state === 'failed',
      retry: change.state === 'stopped',
      cleanUp: (change.state === 'stopped' || change.state === 'unknown') && !gone || (change.state === 'final' && leftover),
      check: change.state === 'unknown' || change.state === 'undo_stopped',
      retryUndo: change.state === 'undo_stopped',
    };
  }

  /**
   * A run's steps as the log shows them. `changeId` puts real names in
   * (`{changeId6}` in a text kept before names were filled in). A step whose
   * key or account was never made (ops.ts notNeededWhy) shows as not needed,
   * never as a failure: one that failed for that reason, once the run is
   * over, and (`settled`, a test that is over) one never sent.
   */
  function stepsView(shown: ChangeStep[] | undefined, records: Map<number, StepRecord>, finished: boolean, changeId?: string, settled = false): ChangeStep[] {
    // Keys and accounts that read their names back show them in place of the "…" the preview had (the longest first, so "kr-x-…-2" is not taken for "kr-x-…").
    const made = [...records.values()].flatMap(record => record.result?.name && (record.op.kind === 'own.createAccount' || record.op.kind === 'provider.createKey') && shownName(record.op.name) !== record.op.name
      ? [{ shown: shownName(record.op.name), real: record.result.name }] : []).sort((left, right) => right.shown.length - left.shown.length);
    const named = (text: string) => made.reduce((current, item) => current.split(item.shown).join(item.real), changeId ? resolveSymbols(text, { changeId }) : text);
    const positions = [...new Set([...records.keys(), ...(shown ?? []).map((step, index) => step.position ?? index)])].sort((left, right) => left - right);
    return positions.map(position => {
      const record = records.get(position);
      const kept = shown?.find((step, index) => (step.position ?? index) === position) ?? (record ? describeOp(record.op) : { on: 'own' as const, where: 'Your Sub2API', text: '', call: '' });
      const base = { ...kept, text: named(kept.text) };
      if (!record) return { ...base, position };
      const notNeeded = record.notNeeded ? record.message ?? notNeededWhy(record.op, records)
        : finished && (record.state === 'failed' || (settled && record.state === 'planned')) ? notNeededWhy(record.op, records) : null;
      if (notNeeded) return { ...base, position, state: 'planned', message: notNeeded, notSent: true, notNeeded: true, ...(record.op.always ? { always: true } : {}) };
      const message = record.message ?? (record.state === 'done' ? record.note ?? null : null);
      return {
        ...base, position, state: record.state,
        ...(message ? { message: named(message) } : {}),
        ...(record.notSent || (finished && record.state === 'planned') ? { notSent: true } : {}),
        ...(record.sentAt ? { sentAt: record.sentAt } : {}),
        ...(record.difference?.length ? { difference: record.difference } : {}),
        ...(record.op.always ? { always: true } : {}),
        ...(!finished && changeId ? liveProgress(changeId, record) : {}),
      };
    });
  }

  /** A test step sending its requests now: how many it has started of how many, so the page can show a bar. */
  function liveProgress(changeId: string, record: StepRecord): { progress?: { sent: number; total: number } } {
    const op = record.op;
    if (record.state !== 'sent' || op.kind !== 'provider.sendTests' || op.mode === 'models' || !op.requests.length) return {};
    const sent = options.tests?.sentSoFar?.(changeId, op.key.step);
    return sent === undefined ? {} : { progress: { sent: Math.min(sent, op.requests.length), total: op.requests.length } };
  }

  function viewOf(change: Kept, all: Kept[], items: MadeItem[], providers: Map<string, UpstreamRecord>): AppliedChange {
    const finished = change.state !== 'applying' && change.state !== 'undoing';
    const blocker = change.state === 'applied' ? blockerOf(change, all) : undefined;
    const gone = change.upstreamIds.some(id => !providers.has(id)) && !isTest(change.kind);
    const apply = new Map<number, StepRecord>([...latestSteps(change, 'apply').entries()].map(([position, { attempt: _attempt, ...step }]) => [position, step]));
    const undo = new Map<number, StepRecord>([...latestSteps(change, 'undo').entries()].map(([position, { attempt: _attempt, ...step }]) => [position, step]));
    const reason = change.state === 'undone' ? 'Already undone.'
      : change.final ?? (isTest(change.kind) ? 'The requests are already paid for.' : null)
      ?? (gone ? 'The provider was removed from the dashboard, so this cannot be undone here.' : null)
      ?? (blocker ? blockedBy(blocker) : null)
      ?? (change.state === 'applied' ? null : change.state === 'stopped' || change.state === 'unknown' ? 'It stopped part-way: use Clean up.' : 'This change cannot be undone now.');
    const inverse = change.state === 'applied' ? inverseOps([...apply.values()], change.id).ops : [];
    // What it was planned from, so the change log's Try again can preview it afresh (tests keep their own input).
    const request = isTest(change.kind) ? undefined : changeRequestSchema.safeParse(change.request);
    return {
      id: change.id, at: change.at, kind: change.kind, title: change.title, detail: change.detail,
      steps: stepsView(change.shown, apply, finished, change.id, isTest(change.kind) && finished),
      state: change.state, undoneAt: change.undoneAt,
      undo: { possible: reason === null, reason, steps: inverse.map(describeOp) },
      upstreamIds: change.upstreamIds, groupIds: change.groupIds,
      message: change.message ?? null,
      actions: actionsOf(change, items, Boolean(blocker), gone),
      ...(undo.size ? { undoRun: stepsView(change.undoShown, undo, finished, change.id) } : {}),
      leftover: items.filter(item => item.changeId === change.id && item.state === 'leftover').map(item => ({ upstreamId: item.upstreamId, name: item.data.keyName ?? item.keyId ?? item.id })),
      adminName: change.adminName ?? null,
      ...(request?.success ? { request: request.data } : {}),
      ...(isTest(change.kind) && change.testResult?.spend ? { spend: change.testResult.spend as TestSpend } : {}),
      ...(isTest(change.kind) && billedNotes(change.testResult).length ? { billed: billedNotes(change.testResult) } : {}),
    };
  }

  async function view(change: Kept): Promise<AppliedChange> {
    const [all, items, providers] = await Promise.all([store.listChanges(), store.listMadeItems(), providerMap()]);
    return viewOf(all.find(item => item.id === change.id) as Kept ?? change, all as Kept[], items, providers);
  }

  /**
   * On a read of the log: recovers interrupted changes when no run holds the
   * lock, and lets go at once. The lock is taken only when a change is left
   * applying or undoing by a run this process is not running, so reading the
   * log the moment Apply is pressed does not refuse the apply; a run started
   * meanwhile in this process waits for it (`recovering`).
   */
  async function recoverIdle(): Promise<void> {
    if (busy) return;
    if (recovering) return recovering;
    const task = (async () => {
      const open = (await store.listOpenChanges().catch(() => [])).filter(change => !executor.isRunning(change.id));
      if (!open.length || busy) return;
      const lease = await store.tryWriteLock({ adminId: '', adminName: 'the dashboard', title: RECOVERING, since: iso(now()) }).catch(() => null);
      if (!lease) return;
      try { await executor.recover(); await releaseReservations(); } catch { /* The next change recovers them. */ } finally { await lease.release(); }
    })();
    recovering = task;
    try { await task; } finally { if (recovering === task) recovering = null; }
  }

  // ------------------------------------------------ Retry

  type RetryPlan = { plan: ChangePlan; from: number; steps: Array<{ position: number; op: Op }>; readBackFirst: number[] };

  async function retryPlanOf(scope: ChangeScope, change: Kept): Promise<RetryPlan> {
    const latest = latestSteps(change, 'apply');
    const from = [...latest.values()].find(step => step.state !== 'done')?.position ?? latest.size;
    const steps = [...latest.values()].filter(step => step.position >= from).map(step => ({ position: step.position, op: step.op }));
    let blocked: string | null = change.state === 'stopped' ? null : change.state === 'unknown' ? 'Its result is not known yet: press Check again first.' : 'Only a change that stopped part-way can be retried.';
    const differences = new Map<number, Difference[]>();
    if (!blocked) {
      for (const { position, op } of steps) {
        const result = await executor.probe(change, op, scope.wires(), allow());
        if (Array.isArray(result) && result.length) {
          differences.set(position, result);
          blocked ??= 'Something this change relies on was changed since. Clean up and start again.';
        }
      }
    }
    const shown = stepsView(change.shown, new Map([...latest.entries()].map(([position, { attempt: _attempt, ...step }]) => [position, step])), true)
      .filter(step => (step.position ?? 0) >= from)
      .map(step => ({ ...step, state: undefined, ...(differences.has(step.position ?? -1) ? { difference: differences.get(step.position ?? -1) } : {}) }));
    const readBackFirst = steps.filter(({ position, op }) => (op.kind === 'own.createAccount' || op.kind === 'provider.createKey') && latest.get(position)?.sentAt && now() - Date.parse(latest.get(position)!.sentAt!) > IDEMPOTENCY_TTL_MS).map(({ position }) => position);
    const ops = steps.map(step => step.op);
    return {
      from, steps, readBackFirst,
      plan: {
        title: change.title, detail: `Retry from step ${from + 1} of ${latest.size}. The same requests are sent as before.`,
        steps: shown.map(({ state: _state, ...step }) => step), warnings: readBackFirst.length ? ['A step was first sent more than a day ago: it is looked for by its name before it is sent again.'] : [],
        effects: [], blocked, hash: planHash({ kind: change.kind, request: { retry: change.id, from }, ops }),
      },
    };
  }

  // ------------------------------------------------ Undo and clean-up

  /**
   * An undo or clean-up worked out. `confirm`: the ticks it needs before it
   * may be sent (tuned_account, unserved; the request's `confirm` covers
   * them). `nothingLeft`: everything it changed or made is gone already
   * (deleted by hand), so nothing is left to send and nothing could still
   * be undone: the provider's Check again records it as finished.
   */
  type UndoBuilt = { plan: UndoPlan; ops: Op[]; confirm: NeedsConfirm[]; label: 'Undo' | 'Clean up'; shown: ChangeStep[]; nothingLeft?: boolean };
  type AccountOp = Extract<Op, { kind: 'own.updateAccount' | 'own.setSchedulable' | 'own.deleteAccount' }>;
  /** An op that takes a model away from an account: a model out of its list, a pause, a delete. */
  const takesAway = (op: Op): op is AccountOp => (op.kind === 'own.updateAccount' && op.field === 'model_mapping' && op.change === 'remove') || (op.kind === 'own.setSchedulable' && !op.after) || op.kind === 'own.deleteAccount';
  /** Why an undo waits for its ticks, in words. */
  const confirmMessage = (built: UndoBuilt) => built.confirm.map(item => item.kind === 'tuned_account'
    ? 'The account was changed in Sub2API since it was made. Tick “Delete it anyway” to undo.'
    : `${item.items.join(' ')} Tick “${item.text}” to go on.`).join(' ');

  async function undoPlanOf(scope: ChangeScope, change: Kept): Promise<UndoBuilt> {
    const label: 'Undo' | 'Clean up' = change.state === 'applied' ? 'Undo' : change.state === 'undo_stopped' ? (change.undoLabel ?? 'Undo') : 'Clean up';
    const [all, items, providers] = await Promise.all([store.listChanges() as Promise<Kept[]>, store.listMadeItems(), providerMap()]);
    const empty = (reason: string, extra: Partial<UndoPlan> = {}): UndoBuilt => ({
      plan: { changeId: change.id, title: change.title, label, steps: [], warnings: [], effects: [], refused: [], blocked: { reason }, hash: planHash({ kind: change.kind, request: { undo: change.id }, ops: [] }), ...extra },
      ops: [], confirm: [], label, shown: [],
    });
    const leftovers = items.filter(item => item.changeId === change.id && (item.state === 'leftover' || item.state === 'key'));
    if (change.state === 'applying' || change.state === 'undoing') return empty('This change is still running.');
    if (change.state === 'failed') return empty('Nothing was changed, so there is nothing to undo.');
    if (change.state === 'undone') return empty('Already undone.');
    if (change.state === 'applied' && change.final && !isTest(change.kind)) return empty(change.final);
    if (!isTest(change.kind) && change.upstreamIds.some(id => !providers.has(id))) return empty('The provider was removed from the dashboard, so this cannot be undone here.');
    const blocker = !isTest(change.kind) ? blockerOf(change, all) : undefined;
    if (blocker) return empty(blockedBy(blocker), { blocked: { reason: blockedBy(blocker), changeId: blocker.id, title: blocker.title } });

    const wires = scope.wires();
    const permitted = allow().withMade(items.filter(item => item.changeId === change.id && item.accountId).map(item => item.accountId!));
    // Clean up looks for what every create that was ever sent made, whatever its state, so nothing made late is left
    // untracked (7.4): a test's key whose reply was lost included, before anything says no key is left over.
    const latest = latestSteps(change, 'apply');
    const steps: StepRecord[] = [];
    const foundKeys = new Set<string>();
    for (const { attempt: _attempt, ...step } of latest.values()) {
      const creates = step.op.kind === 'own.createAccount' || step.op.kind === 'provider.createKey';
      if (label === 'Clean up' && creates && step.sentAt && !step.result?.id && !step.foundId) {
        const found = await executor.readBack(change, step.position, step.op, Date.parse(step.sentAt), wires, permitted);
        const id = found.state === 'done' ? found.result?.id : found.state === 'unknown' ? found.foundId : undefined;
        if (id && step.op.kind === 'provider.createKey') foundKeys.add(`${step.op.upstreamId}\u0000${id}`);
        if (found.state === 'done' && found.result?.id) { steps.push({ ...step, state: 'done', result: found.result }); continue; }
        if (found.state === 'unknown' && found.foundId) { steps.push({ ...step, state: 'unknown', foundId: found.foundId }); continue; }
      }
      steps.push(step);
    }
    const { ops: inverse, skipped } = inverseOps(steps, change.id);
    // A test's clean-up deletes only its temporary keys: those left over, and any a lost reply hid until now.
    const testKeys = new Set([...leftovers.map(item => `${item.upstreamId}\u0000${item.keyId}`), ...foundKeys]);
    const isTestKey = (op: Op) => op.kind === 'provider.deleteKey' && !isRef(op.keyId) && testKeys.has(`${op.upstreamId}\u0000${op.keyId}`);
    if (isTest(change.kind) && !inverse.some(isTestKey)) {
      const pending = steps.some(step => step.op.kind === 'provider.createKey' && step.sentAt && !step.result?.id && !step.foundId && ['unknown', 'interrupted', 'sent'].includes(step.state));
      return empty(pending ? 'Not known yet whether a temporary key was made: press Check again in a minute, then Clean up.' : 'The requests are already paid for, and no temporary key is left over.');
    }
    const world = await scope.own.changeWorld({ fresh: true, allow: permitted, removed: await removedHere() });
    const own = world.own;
    const account = (id: string) => own.accounts.find(item => item.id === id);
    const accountGone = (op: Op) => (op.kind === 'own.setSchedulable' || op.kind === 'own.updateAccount' || op.kind === 'own.deleteAccount') && !isRef(op.accountId) && !account(op.accountId);
    // A group deleted in Sub2API took its rules with it: there is nothing left to write there.
    const groupGone = (op: Op) => op.kind === 'own.setGroupRouting' && !own.groups.some(group => group.id === op.groupId);
    const removedKeys = new Set(items.filter(item => item.state === 'removed' && item.keyId).map(item => `${item.upstreamId}\u0000${item.keyId}`));
    // What is gone already is not touched again (a retried undo, or deleted by hand); a test's clean-up deletes only its keys.
    let ops = inverse.filter(op => !accountGone(op) && !groupGone(op) && !(op.kind === 'provider.deleteKey' && !isRef(op.keyId) && removedKeys.has(`${op.upstreamId}\u0000${op.keyId}`)));
    if (isTest(change.kind)) ops = ops.filter(isTestKey);

    const warnings = [
      ...skipped.map(item => item.reason),
      ...inverse.filter(groupGone).map(op => `${(op as Extract<Op, { kind: 'own.setGroupRouting' }>).groupName} is no longer on your Sub2API, so its rules went with it.`),
    ];
    const refused: Difference[] = [];
    const confirms: NeedsConfirm[] = [];
    const changes = new Map<number, { now: string; after: string }>();
    const name = (id: string) => account(id)?.name ?? id;
    const names = (ids: string[] | null | undefined) => ids?.length ? ids.map(name).join(', ') : 'no rule';

    // An account its create made outside its group (C4), found by its exact name: it is paused and deleted in the groups it
    // is in now, and proved this change's by its notes ("change <id>") besides its name, platform and host.
    const strays = new Map(steps.flatMap(step => step.op.kind === 'own.createAccount' && !step.result?.id && step.foundId ? [[step.foundId, resolveSymbols(step.op.name, { changeId: change.id })] as const] : []));
    ops = ops.map(op => {
      if ((op.kind !== 'own.setSchedulable' && op.kind !== 'own.deleteAccount') || isRef(op.accountId) || !strays.has(op.accountId)) return op;
      const groupIds = [...account(op.accountId)?.groupIds ?? []];
      return op.kind === 'own.setSchedulable' ? { ...op, groupIds } : { ...op, identity: { ...op.identity, groupIds, name: strays.get(op.accountId)!, notes: `change ${change.id}` } };
    });

    // The rules this change wrote, as (group, key) pairs listing each of its accounts (C13).
    const written = steps.filter(step => step.op.kind === 'own.setGroupRouting' && step.state !== 'planned' && step.state !== 'failed')
      .flatMap(step => step.op.kind === 'own.setGroupRouting' ? Object.keys(step.op.keys).map(key => ({ groupId: (step.op as Extract<Op, { kind: 'own.setGroupRouting' }>).groupId, key })) : []);

    ops = ops.map((op, position) => {
      switch (op.kind) {
        case 'own.updateAccount': {
          const raw = isRef(op.accountId) ? undefined : account(op.accountId);
          if (!raw || op.field === 'expires_at') return op;
          if (op.field === 'base_url') {
            if (raw.baseUrl !== op.before && raw.baseUrl !== op.after) refused.push({ object: op.accountName, field: 'base_url', expected: op.before ?? 'not set', now: raw.baseUrl ?? 'not set' });
            changes.set(position, { now: hostOf(raw.baseUrl) ?? raw.baseUrl ?? 'not set', after: hostOf(op.after) ?? op.after });
          } else {
            if (!sameMapping(raw.modelMapping, op.before) && !sameMapping(raw.modelMapping, op.after)) refused.push({ object: op.accountName, field: 'model_mapping', expected: mappingText(op.before), now: mappingText(raw.modelMapping) });
            changes.set(position, { now: mappingText(raw.modelMapping), after: mappingText(op.after) });
          }
          return op;
        }
        case 'own.setSchedulable': {
          const raw = isRef(op.accountId) ? undefined : account(op.accountId);
          if (!raw) return op;
          const current = raw.schedulable !== false;
          const made = items.some(item => item.changeId === change.id && item.accountId === raw.id);
          if (!made && current !== op.before && current !== op.after) refused.push({ object: op.accountName, field: 'schedulable', expected: String(op.before), now: String(current) });
          changes.set(position, { now: current ? 'on' : 'paused', after: op.after ? 'on' : 'paused' });
          return op;
        }
        case 'own.setGroupRouting': {
          const group = own.groups.find(item => item.id === op.groupId);
          if (!group) { refused.push({ object: op.groupName, field: 'group', expected: 'exists', now: 'deleted' }); return op; }
          const nowMap = group.modelRouting ?? {};
          for (const [key, change] of Object.entries(op.keys)) {
            const current = nowMap[key] ?? null;
            const setByChange = (change.before ?? []) as string[];
            const back = (change.after ?? []) as string[];
            if (!sameList(current, setByChange) && !sameList(current, back)) refused.push({ object: op.groupName, field: `model_routing["${key}"]`, expected: names(setByChange), now: names(current) });
          }
          changes.set(position, { now: Object.keys(op.keys).map(key => `${key}: ${names(nowMap[key])}`).join('; '), after: Object.entries(op.keys).map(([key, value]) => `${key}: ${names(value.after as string[] | null)}`).join('; ') });
          // Model Routing stays on when rules were added or changed since this change switched it on (7.8).
          if (op.enabled.before && !op.enabled.after) {
            const step = steps.find(item => item.op.kind === 'own.setGroupRouting' && item.op.groupId === op.groupId);
            const stored = routingMapOf(step?.after);
            const others = Object.entries(nowMap).filter(([key]) => !(key in op.keys)).filter(([key, ids]) => stored ? !sameList(stored[key] ?? null, ids) : true).map(([key]) => key);
            if (others.length) {
              warnings.push(`Model Routing stays on in ${op.groupName}: rules for ${list(others)} were added since.`);
              return { ...op, enabled: { before: true, after: true } };
            }
          }
          return op;
        }
        case 'own.deleteAccount': {
          const id = isRef(op.accountId) ? undefined : op.accountId;
          const raw = id ? account(id) : undefined;
          if (!raw || !id) return op;
          const foreign = foreignRoutingRefs(own.groups, id, written);
          for (const item of foreign) refused.push({ object: item.groupName, field: `model_routing["${item.key}"]`, expected: `not listing ${op.accountName}`, now: `lists ${op.accountName}` });
          if (op.identity.host && hostOf(raw.baseUrl) !== op.identity.host) refused.push({ object: op.accountName, field: 'base_url', expected: op.identity.host, now: hostOf(raw.baseUrl) ?? 'not set' });
          const made = items.find(item => item.changeId === change.id && item.accountId === id);
          const differences = made?.data.asCreated ? tunedSince(made.data.asCreated, raw as OwnAccountRaw) : [];
          if (differences.length) confirms.push({ kind: 'tuned_account', text: 'Delete it anyway', items: [`${op.accountName} was changed in Sub2API since this dashboard made it.`], differences });
          changes.set(position, { now: 'exists', after: 'deleted' });
          return op;
        }
        default:
          return op;
      }
    });

    // Nothing that serves a model in a group now may be left with nothing serving it there (section 0), unless ticked. The
    // accounts that still serve it once the undo ran are its keepers: read again just before the first op that takes it away.
    const accounts = world.context.accounts;
    const sold = (groupId: string) => world.context.report.groups.find(group => group.group.id === groupId)?.rows.map(row => row.model) ?? [];
    const groupName = (groupId: string) => own.groups.find(group => group.id === groupId)?.name ?? `group ${groupId}`;
    const pairs = new Map<string, { groupId: string; model: string }>();
    const pair = (groupId: string, model: string) => { pairs.set(`${groupId}\u0000${model}`, { groupId, model }); };
    for (const op of ops) {
      if (!takesAway(op) || isRef(op.accountId)) continue;
      if (op.kind === 'own.updateAccount' && op.field === 'model_mapping') { for (const groupId of op.groupIds) for (const model of op.models) pair(groupId, model); continue; }
      const held = accounts.find(item => item.id === op.accountId);
      for (const groupId of held?.groupIds ?? []) {
        for (const model of new Set([...sold(groupId), ...(held?.models ?? []).filter(item => !item.endsWith('*'))])) if (held && accountServes(held, model)) pair(groupId, model);
      }
    }
    const keepers: Keeper[] = [];
    const unserved: string[] = [];
    for (const { groupId, model } of pairs.values()) {
      if (!servingAfter(accounts, [], groupId, model, world.context.now).length) continue;
      const after = servingAfter(accounts, ops, groupId, model, world.context.now);
      if (after.length) keepers.push({ groupId, model, accountIds: after });
      else unserved.push(`Nothing would serve ${model} in ${groupName(groupId)} after this ${label === 'Clean up' ? 'clean-up' : 'undo'}: customers asking for it there would get “model not found”.`);
    }
    if (keepers.length) ops = ops.map(op => takesAway(op) ? { ...op, subtractive: true, keepers } : op);
    if (unserved.length) confirms.push({ kind: 'unserved', text: `${label} anyway`, items: unserved });

    // Trial mode: what the allow-list leaves out blocks the undo (things this change made stay allowed while their groups are).
    const opNames = trialNamesOf([...ops, ...steps.map(step => step.op)]);
    const trial: TrialRefusal | null = permitted.open ? null : ops.map(op => permitted.refused(op, { groupsOf: id => account(id)?.groupIds, names: { ...opNames, group: id => opNames.group?.(id) ?? own.groups.find(group => group.id === id)?.name } })).find(Boolean) ?? null;
    const shown = ops.map((op, position) => ({ ...describeOp(op), position, ...(changes.has(position) ? { change: changes.get(position)! } : {}) }));
    const affected = ops.flatMap(op => {
      if (op.kind === 'own.setGroupRouting') return Object.keys(op.keys).map(model => ({ groupId: op.groupId, model }));
      if (op.kind === 'own.updateAccount' && op.field === 'model_mapping') return op.groupIds.flatMap(groupId => op.models.map(model => ({ groupId, model })));
      if (op.kind === 'own.deleteAccount' || op.kind === 'own.setSchedulable') {
        const raw = isRef(op.accountId) ? undefined : account(op.accountId);
        return (raw?.groupIds ?? []).flatMap(groupId => Object.keys(raw?.modelMapping ?? {}).map(model => ({ groupId, model })));
      }
      return [];
    });
    const effects = world.effects(ops, ref => resolveRef(ref, steps) ?? `new-${ref.step}`, affected);
    // Every object it changed or made is gone (and none is still not known): nothing could be sent, ever.
    if (!ops.length && !refused.length && !trial) return { ...empty(NOTHING_LEFT), label, nothingLeft: !isTest(change.kind) && !skipped.length };
    return {
      ops, confirm: confirms, label, shown,
      plan: {
        changeId: change.id, title: change.title, label, steps: shown, warnings, effects, refused,
        blocked: trial ? { reason: `${trialRefusedText(trialWhat(trial))}.` } : null,
        ...(confirms.length ? { needsConfirm: confirms } : {}),
        hash: planHash({ kind: change.kind, request: { undo: change.id }, ops }),
      },
    };
  }

  // ------------------------------------------------ Made items (section 8)

  /** Writes a made item anew (the store keeps made items with steps): with the newest step of its change, as it is. */
  async function rewrite(item: MadeItem, next: (at: string) => MadeItem): Promise<void> {
    const change = await store.getChange(item.changeId) as Kept | undefined;
    if (!change) return;
    const taken = await takeOver(change, {});
    if (!taken) return;
    const newest = change.steps.at(-1);
    if (newest) {
      const { run, attempt, ...step } = newest;
      await store.saveStep(change.id, taken.runId!, run, attempt, step.position, step, { item: next(iso(now())), keySealed: null });
    }
  }

  /** Forgets a made item that is gone. */
  const forget = (item: MadeItem) => rewrite(item, at => ({ ...item, state: 'removed', data: { ...item.data, removedAt: at, updatedAt: at } }));

  /** Records as finished a change nothing is left of (everything it changed or made was deleted by hand): no undo, no longer in use. */
  async function finishGone(change: Kept): Promise<void> {
    const at = iso(now());
    await takeOver(change, { state: 'undone', undoneAt: at, message: 'Nothing was left to undo: what it changed or made is no longer there.' });
  }

  async function usage(upstreamId: string): Promise<UsageItem[]> {
    const [items, changes] = await Promise.all([store.listMadeItems(), store.listChanges()]);
    const left: UsageItem[] = items.filter(item => item.upstreamId === upstreamId && item.state !== 'removed').map(item => ({
      kind: item.state === 'leftover' ? 'leftover' : item.state === 'account' ? 'account' : 'key', id: item.id,
      name: item.state === 'account' ? item.data.accountName ?? item.accountId ?? item.id : item.data.keyName ?? item.keyId ?? item.id,
    }));
    const open = changes.filter(change => change.upstreamIds.includes(upstreamId) && !isTest(change.kind) && ['applying', 'applied', 'stopped', 'unknown', 'undoing', 'undo_stopped'].includes(change.state));
    return [...left, ...open.map(change => ({ kind: 'change' as const, id: change.id, name: change.title }))];
  }

  // ------------------------------------------------ The service

  return {
    gateKind,
    gateProviders,

    async plan(scope, request) {
      const world = await scope.own.changeWorld({ fresh: false, allow: allow(), removed: await removedHere(), setupAllowed: kindAllowed(settings, 'setup'), panelPlatforms: writePlatformsOf(settings) });
      const built = buildPlan(world.context, request);
      return planView(built, world);
    },

    async apply(scope, input) {
      const request = input.request;
      gateKind(request.kind);
      if (request.kind === 'setup') await gateProviders([request.upstreamId]);
      const existing = await store.changeByClientToken(scope.adminId, input.clientToken) as Kept | undefined;
      if (existing) return view(existing);
      return locked(scope, 'A change', async lease => {
        const held = providersOf(request);
        const releases = [await holdProviders(held)];
        try {
          const world = await scope.own.changeWorld({ fresh: true, allow: allow(), removed: await removedHere(), setupAllowed: kindAllowed(settings, 'setup'), panelPlatforms: writePlatformsOf(settings) });
          const built = buildPlan(world.context, request);
          // A key deleted on a panel the request does not name (a provider switched off, an account deleted): its lock too (4.2).
          const panels = [...new Set(built.ops.flatMap(op => op.kind.startsWith('provider.') ? [(op as Extract<Op, { kind: `provider.${string}` }>).upstreamId] : []))].filter(id => !held.includes(id));
          if (panels.length) releases.push(await holdProviders(panels));
          // A new key and account are a set-up, whichever kind of change carries them (UPSTREAMS_WRITE_KINDS).
          if (built.ops.some(setsUp)) gateKind('setup');
          const permitted = allow();
          if (!permitted.open) {
            const names = trialNamesOf(built.ops);
            const refused = built.ops.map(op => permitted.refused(op, { groupsOf: id => world.own.accounts.find(account => account.id === id)?.groupIds, names: { ...names, group: id => names.group?.(id) ?? world.own.groups.find(group => group.id === id)?.name } })).find(Boolean);
            if (refused) throw changeErrors.notAllowed(trialWhat(refused));
          }
          if (built.blocked) throw changeErrors.blocked(built.blocked);
          if (!built.ops.length) throw changeErrors.nothingToChange();
          if (built.hash !== input.planHash) throw changeErrors.planChanged();
          gatePlatforms(opPlatforms(built.ops));
          const at = iso(now());
          const runId = newRunId();
          let record: Kept = {
            id: newChangeId(), runId, clientToken: input.clientToken, adminId: scope.adminId, adminName: scope.adminName, kind: built.kind, state: 'applying',
            at, updatedAt: at, title: built.title, detail: built.detail, request, hash: built.hash, warnings: built.warnings,
            steps: built.ops.map((op, position) => ({ position, op, state: 'planned', updatedAt: at, run: 'apply', attempt: 1 })),
            upstreamIds: built.upstreamIds, groupIds: built.groupIds, targets: [], undoneAt: null, message: null,
            shown: built.steps,
            ...(built.kind === 'remove_accounts' ? { final: DELETED_FINAL } : {}),
          };
          try { record = await create(record); } catch (error) {
            if (error instanceof UpstreamsError && error.code === 'CLIENT_TOKEN_USED') {
              const started = await store.changeByClientToken(scope.adminId, input.clientToken);
              if (started) return view(started as Kept);
            }
            throw error;
          }
          try {
            const finished = await executor.run({ change: record, runId, run: 'apply', attempt: 1, steps: built.ops.map((op, position) => ({ position, op })), allow: permitted, lease }, scope.wires());
            return await view(finished as Kept);
          } finally { scope.own.markStale(); }
        } finally { for (const release of releases.reverse()) release(); }
      });
    },

    async log(filter = {}) {
      await recoverIdle();
      // A change being sent, looked up by its click's token (a dialog's progress bar asks every 1.5 s): only it is read.
      // Once over, the whole log is read as below, since Undo's answer depends on the changes made after it.
      if (filter.client && filter.adminId) {
        const one = await store.changeByClientToken(filter.adminId, filter.client) as Kept | undefined;
        if (!one) return [];
        if (one.state === 'applying' || one.state === 'undoing') {
          const [items, providers] = await Promise.all([store.listMadeItems(), providerMap()]);
          return [viewOf(one, [one], items, providers)];
        }
      }
      const [all, items, providers] = await Promise.all([store.listChanges() as Promise<Kept[]>, store.listMadeItems(), providerMap()]);
      // Newest first: the store lists them in the order they were made.
      let changes = [...all].reverse();
      if (filter.client) changes = changes.filter(change => change.clientToken === filter.client && (!filter.adminId || change.adminId === filter.adminId));
      if (filter.provider) changes = changes.filter(change => change.upstreamIds.includes(filter.provider!));
      return changes.map(change => viewOf(change, all, items, providers));
    },

    async overviewLog() {
      await recoverIdle();
      return store.changeAlerts();
    },

    async logSummary() {
      await recoverIdle();
      return store.changeSummary();
    },

    async check(scope, changeId, input) {
      const existing = await store.changeByClientToken(scope.adminId, input.clientToken) as Kept | undefined;
      if (existing) return view(existing);
      if (!await store.getChange(changeId)) throw changeNotFound();
      return locked(scope, 'Check again', async lease => {
        const change = await store.getChange(changeId) as Kept | undefined;
        if (!change) throw changeNotFound();
        const open = change.steps.filter(step => step.state === 'unknown' || step.state === 'interrupted' || step.state === 'sent');
        if (!open.length) return view(change);
        // Its read-backs may sign in to a panel, as a sync does: the provider's lock first (4.2).
        const release = await holdProviders(panelsOf(change, open.map(step => step.op)));
        try {
          // The click's token is kept with the admin who clicked, so their console finds this run again after a lost reply.
          const taken = await takeOver(change, { clientToken: input.clientToken, adminId: scope.adminId });
          if (!taken) throw changeErrors.changeRunning(null);
          try {
            return await view(await executor.check({ change: taken, runId: taken.runId!, lease, allow: allow() }, scope.wires()) as Kept);
          } finally { scope.own.markStale(); }
        } finally { release(); }
      });
    },

    async retryPlan(scope, changeId) {
      const change = await store.getChange(changeId) as Kept | undefined;
      if (!change) throw changeNotFound();
      return (await retryPlanOf(scope, change)).plan;
    },

    async retry(scope, changeId, input) {
      const first = await store.getChange(changeId) as Kept | undefined;
      if (!first) throw changeNotFound();
      gateKind(first.kind);
      // A new key and account are a set-up, whichever kind of change carries them (UPSTREAMS_WRITE_KINDS).
      if (appliedOps(first).some(setsUp)) gateKind('setup');
      await gateProviders(first.upstreamIds);
      const existing = await store.changeByClientToken(scope.adminId, input.clientToken) as Kept | undefined;
      if (existing) return view(existing);
      return locked(scope, `Retry: ${first.title}`, async lease => {
        const change = await store.getChange(changeId) as Kept | undefined;
        if (!change) throw changeNotFound();
        // Its checks and requests may reach a panel: the provider's lock first, as apply takes it (4.2).
        const release = await holdProviders(panelsOf(change, appliedOps(change)));
        try {
          const retry = await retryPlanOf(scope, change);
          if (retry.plan.blocked) throw changeErrors.blocked(retry.plan.blocked);
          if (!retry.steps.length) throw changeErrors.nothingToChange();
          if (retry.plan.hash !== input.planHash) throw changeErrors.planChanged();
          // The click's token is kept with the admin who clicked, so their console finds this run again after a lost reply.
          const taken = await takeOver(change, { state: 'applying', clientToken: input.clientToken, adminId: scope.adminId, message: null });
          if (!taken) throw changeErrors.changeRunning(null);
          const attempt = activeRun({ state: 'applying', steps: change.steps }).attempt + 1;
          try {
            return await view(await executor.run({ change: taken, runId: taken.runId!, run: 'apply', attempt, steps: retry.steps, allow: allow(), lease, readBackFirst: retry.readBackFirst }, scope.wires()) as Kept);
          } finally { scope.own.markStale(); }
        } finally { release(); }
      });
    },

    async undoPlan(scope, changeId) {
      const change = await store.getChange(changeId) as Kept | undefined;
      if (!change) throw changeNotFound();
      return (await undoPlanOf(scope, change)).plan;
    },

    async undo(scope, changeId, input) {
      if (!await store.getChange(changeId)) throw changeNotFound();
      const existing = await store.changeByClientToken(scope.adminId, input.clientToken) as Kept | undefined;
      if (existing) return view(existing);
      return locked(scope, 'Undo', async lease => {
        const change = await store.getChange(changeId) as Kept | undefined;
        if (!change) throw changeNotFound();
        // Its read-backs and key deletes reach a panel: the provider's lock first, as apply takes it (4.2).
        const release = await holdProviders(panelsOf(change, appliedOps(change)));
        try {
          const built = await undoPlanOf(scope, change);
          const blocked = built.plan.blocked;
          if (blocked) {
            if (blocked.reason.startsWith('Trial mode:')) throw new UpstreamsError(403, 'UPSTREAM_WRITE_NOT_ALLOWED', `${blocked.reason.replace(/\.$/, '')}, so nothing was sent.`);
            throw changeErrors.undoBlocked(blocked.changeId && blocked.title ? { id: blocked.changeId, title: blocked.title } : null, blocked.reason);
          }
          if (built.plan.refused.length) throw changeErrors.undoRefused(built.plan.refused);
          if (built.confirm.length && !input.confirm) throw changeErrors.blocked(confirmMessage(built));
          if (built.plan.hash !== input.planHash) throw changeErrors.planChanged();
          // The click's token is kept with the admin who clicked, so their console finds this run again after a lost reply.
          const taken = await takeOver(change, { state: 'undoing', clientToken: input.clientToken, adminId: scope.adminId, message: null, undoShown: built.shown, undoLabel: built.label });
          if (!taken) throw changeErrors.changeRunning(null);
          const attempt = activeRun({ state: 'undoing', steps: change.steps }).attempt + 1;
          const permitted = allow().withMade((await store.listMadeItems()).filter(item => item.changeId === change.id && item.accountId).map(item => item.accountId!));
          try {
            return await view(await executor.run({ change: taken, runId: taken.runId!, run: 'undo', attempt, steps: built.ops.map((op, position) => ({ position, op })), allow: permitted, lease }, scope.wires()) as Kept);
          } finally { scope.own.markStale(); }
        } finally { release(); }
      });
    },

    usage,

    async checkMade(scope, upstreamId) {
      return locked(scope, 'Check again', async () => {
        // Reading its keys may sign in to its panel, as a sync does: the provider's lock first (4.2).
        const release = await holdProviders([upstreamId]);
        try {
          const items = (await store.listMadeItems()).filter(item => item.upstreamId === upstreamId && item.state !== 'removed');
          const provider = (await providerMap()).get(upstreamId);
          const wires = scope.wires();
          /** Whether the panel says the item's key is gone (4.6): a reply that says anything else keeps it. */
          const keyGone = async (item: MadeItem) => {
            if (!item.keyId || !provider) return false;
            const change = await store.getChange(item.changeId);
            if (!change) return false;
            const op: Op = { kind: 'provider.deleteKey', upstreamId, upstreamName: provider.name, platform: provider.platform, keyId: item.keyId, name: item.data.keyName ?? item.keyId };
            return await executor.probe(change, op, wires, allow()) === 'already';
          };
          for (const item of items) {
            if (item.state === 'account' && item.accountId) {
              let gone = false;
              try { await wires.own.request('GET', `admin/accounts/${encodeURIComponent(item.accountId)}`); } catch (error) {
                if (error instanceof OwnSessionExpired) throw error.original;
                if (error instanceof Sub2ApiError && error.status === 401) throw error;
                gone = error instanceof Sub2ApiError && error.status === 404 && error.reason === 'ACCOUNT_NOT_FOUND';
              }
              if (!gone) continue;
              if (!item.keyId) { await forget(item); continue; }
              // The account is gone, but the key it used may not be: it stays a key, checked on its own and never forgotten unchecked (Q11).
              const key: MadeItem = { ...item, state: 'key' };
              await rewrite(item, at => ({ ...key, data: { ...item.data, updatedAt: at } }));
              if (await keyGone(key)) await forget(key);
              continue;
            }
            if (await keyGone(item)) await forget(item);
          }
          // A change everything of which is gone (deleted by hand) has nothing left to undo: it is recorded as finished, so it
          // no longer holds the provider (section 8). Newest first, so a later one finished here no longer blocks an earlier one.
          for (const change of [...await store.listChanges() as Kept[]].reverse()) {
            if (!change.upstreamIds.includes(upstreamId) || isTest(change.kind) || executor.isRunning(change.id)) continue;
            if (!['applied', 'stopped', 'unknown', 'undo_stopped'].includes(change.state)) continue;
            const fresh = await store.getChange(change.id) as Kept | undefined;
            if (!fresh) continue;
            // Its clean-up preview may read the panels of the other providers it names too.
            const others = await holdProviders(panelsOf(fresh, appliedOps(fresh)).filter(id => id !== upstreamId));
            try {
              if ((await undoPlanOf(scope, fresh)).nothingLeft) await finishGone(fresh);
            } finally { others(); }
          }
          return usage(upstreamId);
        } finally { release(); }
      });
    },

    async testPlan(_scope, kind, upstreamId, input) {
      const hooks = options.tests;
      if (!hooks) throw new UpstreamsError(503, 'TESTS_UNAVAILABLE', 'Price tests are not available on this server yet.');
      return hooks.plan(kind, await hooks.context(upstreamId, now()), input).plan;
    },

    async test(scope, kind, upstreamId, input) {
      const hooks = options.tests;
      if (!hooks) throw new UpstreamsError(503, 'TESTS_UNAVAILABLE', 'Price tests are not available on this server yet.');
      gateKind(kind);
      await gateProviders([upstreamId]);
      const existing = await store.changeByClientToken(scope.adminId, input.clientToken) as Kept | undefined;
      if (existing) return { ...existing.testResult, changeId: existing.id };
      const { planHash: hash, clientToken, ...plain } = input;
      return locked(scope, kind === 'price_test' ? 'A price test' : 'A model speed test', async lease => {
        const release = await holdProviders([upstreamId]);
        try {
          const context = await hooks.context(upstreamId, now());
          const built = hooks.plan(kind, context, plain);
          if (built.plan.blocked) throw changeErrors.blocked(built.plan.blocked);
          if (!built.ops.length) throw changeErrors.nothingToChange();
          if (built.plan.hash !== hash) throw changeErrors.planChanged();
          gatePlatforms(opPlatforms(built.ops));
          const limits = spendLimitsOf(await store.readSettings());
          // What the first key needs: a key that only asks for its group's models comes first and takes FIND_KEY_USD.
          const firstEstimate = built.plan.find?.length ? FIND_KEY_USD : built.ops.flatMap(op => op.kind === 'provider.sendTests' ? op.requests.map(request => request.estimateUsd) : [])[0] ?? built.plan.estimateUsd;
          const at = iso(now());
          const runId = newRunId();
          // A run that only asks groups which models they serve (Model discovery, and the daily discovery): no paid request.
          const finds = kind === 'price_test' && !built.plan.items.length ? built.plan.find?.length ?? 0 : 0;
          const detailOf = (capUsd: number, spend?: Parameters<typeof testDetail>[2]) => finds ? findDetail(finds) : testDetail(built.plan.items.length, capUsd, spend);
          let record: Kept = {
            id: newChangeId(), runId, clientToken, adminId: scope.adminId, adminName: scope.adminName, kind, state: 'applying', at, updatedAt: at,
            title: built.title ?? (finds ? `Model discovery on ${context.upstream.name}` : kind === 'price_test' ? `Price test on ${context.upstream.name}` : `Model speed test on ${context.upstream.name}`),
            detail: detailOf(built.plan.capUsd),
            request: built.request, hash: built.plan.hash, warnings: built.plan.warnings,
            steps: built.ops.map((op, position) => ({ position, op, state: 'planned', updatedAt: at, run: 'apply', attempt: 1 })),
            upstreamIds: [upstreamId], groupIds: [], targets: [], undoneAt: null, message: null, shown: built.plan.steps,
            final: finds ? 'Nothing to undo: it only asked the panel which models its groups serve.' : 'The requests are already paid for.',
          };
          const reservation = await store.reserveSpend({
            changeId: record.id, upstreamId, day: at.slice(0, 10), wantUsd: Math.min(plain.maxSpendUsd, limits.perTestUsd), minUsd: firstEstimate,
            perProviderDayUsd: limits.perProviderDayUsd, globalDayUsd: limits.globalDayUsd, at,
          });
          if (!reservation.ok) throw changeErrors.budgetExceeded(context.upstream.name, Math.min(reservation.providerLeftUsd, reservation.globalLeftUsd));
          record = { ...record, detail: detailOf(reservation.capUsd) };
          // The cap is held while the run is sent; afterwards only what the panel shows it charged is booked (never the cap).
          let booked: { usd: number; pending: boolean } | null = null;
          try {
            record = await create(record);
            await hooks.begin?.({ kind, upstreamId, changeId: record.id, built, capUsd: reservation.capUsd });
            const finished = await executor.run({
              change: record, runId, run: 'apply', attempt: 1, steps: built.ops.map((op, position) => ({ position, op })), allow: allow(), lease, capUsd: reservation.capUsd, windowMs: testWindowOf(built),
              ...(hooks.timeUp ? { stopWhen: (at: number) => hooks.timeUp!(record.id, at) } : {}),
            }, scope.wires()) as Kept;
            const { spend, pending, result } = await hooks.finish({ kind, upstreamId, change: finished, built, capUsd: reservation.capUsd });
            booked = { usd: spend.usd, pending: spend.state === 'pending' };
            const items = (await store.listMadeItems()).filter(item => item.changeId === finished.id && item.state === 'leftover');
            const reply = { ...result, changeId: finished.id, leftover: items.map(item => ({ name: item.data.keyName ?? item.id, keyId: item.keyId })) };
            await store.saveChange({ ...finished, detail: detailOf(reservation.capUsd, spend), testResult: reply, ...(pending ? { pendingSpend: pending } : {}) } as Kept, finished.runId ?? runId);
            return reply;
          } finally {
            // Cut off before its charge was read: not known yet when a temporary key was made (a request may have gone out), else nothing was sent.
            booked ??= { usd: 0, pending: (await store.listMadeItems().catch(() => [])).some(item => item.changeId === record.id && item.purpose !== 'setup') };
            await store.settleSpend(record.id, upstreamId, booked.usd, booked.pending);
          }
        } finally { release(); }
      });
    },
  };

  function planView(built: BuiltPlan, world: ChangeWorld): ChangePlan {
    return {
      title: built.title, detail: built.detail, steps: built.steps, warnings: built.warnings,
      effects: world.effects(built.ops, ref => built.previewIds[ref.step] ?? `new-${ref.step}`, built.affected),
      blocked: built.blocked, hash: built.hash, ...(built.needsConfirm.length ? { needsConfirm: built.needsConfirm } : {}),
    };
  }
}

/** A Model discovery run's line in the change log. */
const findDetail = (groups: number) => `Asked ${groups} group${groups === 1 ? '' : 's'} which models ${groups === 1 ? 'it serves' : 'they serve'} · no paid request.`;

/** The snapshot's account by id (tests). */
export const ownAccount = (own: OwnSnapshot, id: string) => own.accounts.find(account => account.id === id);

/**
 * A finished test's lines on tokens billed far beyond its requests
 * (probe-live.ts billedTokens), as kept with its result: a price test's per
 * model, a speed test's for its one model. For the change log.
 */
export function billedNotes(result: Record<string, unknown> | undefined): Array<{ group: string; model: string; note: string }> {
  const one = (value: unknown) => {
    const billed = value && typeof value === 'object' ? (value as Record<string, unknown>).billed : undefined;
    if (!billed || typeof billed !== 'object') return [];
    const { group, model, note } = billed as Record<string, unknown>;
    return typeof group === 'string' && typeof model === 'string' && typeof note === 'string' && note ? [{ group, model, note }] : [];
  };
  const items = Array.isArray(result?.items) ? result.items : [];
  return [...items.flatMap(one), ...one(result)];
}
