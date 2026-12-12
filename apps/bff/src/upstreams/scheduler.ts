import { hostname } from 'node:os';
import { logStorageFailure, logger } from '../logger.js';
import { isKeyRefusal, type BackgroundOutcome, type BackgroundReader } from './background-reader.js';
import { KEEP_AFTER_EXPIRY_MS } from './connect.js';
import type { DailyFindOutcome } from './daily-find.js';
import { UpstreamsError } from './errors.js';
import { PRICE_CHANGES_KEEP_MS } from './price-history.js';
import { OWN_EVERY_MS, OWN_REFUSED_RETRY_MS, RETENTION_EVERY_MS, nextDailyFindDue, nextRouteTestDue, nextSyncDue } from './schedule.js';
import type { UpstreamService } from './service.js';
import { emptyBackgroundStatus, type BackgroundStatus, type RunnerLease, type UpstreamRecord, type UpstreamStore } from './store.js';

/**
 * Stage 4: the dashboard's background work, in one BFF at a time.
 *
 * - Every minute a tick takes (or checks) the runner lock, writes the
 *   heartbeat, and starts what is due without waiting for it: the read of
 *   your Sub2API's traffic (only with SUB2API_ADMIN_API_KEY), provider syncs
 *   (2 at a time), free quick address tests (1 at a time) and the clean-up.
 *   Each job has its own flag, so a slow one never holds up another.
 * - Only what is due runs: due times come from what is stored (schedule.ts),
 *   so every BFF agrees and a restart keeps them.
 * - Never: a paid test, a sign-in tested, a write to your Sub2API, or a
 *   provider lock held across providers. One exception makes keys: the daily
 *   model discovery (daily-find.ts, asked for on 9 Dec 2026), only when it is
 *   given (`findModels`: background and changes on), one provider at a time,
 *   each run a logged change whose temporary keys ask `GET /v1/models` and
 *   are deleted straight after.
 * - Logs carry only allowlisted fields (job, upstreamId, outcome, status,
 *   errorCode, durationMs, counts): never a provider's message, a URL, a
 *   header or an error object. Storage failures go through logStorageFailure.
 *   (The error's code goes in `errorCode`: the BFF's logger redacts a
 *   top-level `code`, which it keeps for verify codes.)
 *
 * Nothing starts until `start()`, which only index.ts calls (through
 * Upstreams.startBackground). Tests build it with fake timers and fakes.
 */

/** The first tick, after start. */
export const FIRST_TICK_MS = 30_000;
/** Then one tick every minute. */
export const TICK_EVERY_MS = 60_000;
/** Provider syncs at once: half of the transport's 4 slots, so Sync now, Test connection and changes keep 2. */
export const SYNCS_IN_FLIGHT = 2;
/** Quick address tests at once. They skip the transport's slots, so this is their only cap. */
export const ROUTE_TESTS_IN_FLIGHT = 1;
/** Daily model discoveries at once: each takes the dashboard's one write lock while its runs are sent. */
export const FINDS_IN_FLIGHT = 1;
/** `stop()` waits at most this long for jobs in flight. */
export const STOP_WAIT_MS = 5_000;
/** The clean-up first runs this long after this BFF became the runner (and not before RETENTION_EVERY_MS after the last one). */
export const FIRST_RETENTION_AFTER_MS = 10 * 60_000;
/** Price changes are kept this long (price-history.ts, where recordPriceChanges keeps to it too). */
export { PRICE_CHANGES_KEEP_MS };
/** Test spend settled in full is kept this long. */
export const SETTLED_SPEND_KEEP_MS = 90 * 86_400_000;
/** The counts of what ran are logged this often. */
export const SUMMARY_EVERY_MS = 3_600_000;
/** A job due within this much of a tick runs at that tick (timers are not exact). */
const DUE_SLACK_MS = 5_000;

/** What a scheduler logs with: pino's logger, or a fake in tests. */
export type SchedulerLog = {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  debug(fields: Record<string, unknown>, message: string): void;
};

/** The timers it uses. Left out: the global ones, read when called (so Vitest's fake timers apply). */
export type SchedulerTimers = {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

export type SchedulerDeps = {
  service: UpstreamService;
  store: UpstreamStore;
  /** The background reader of your Sub2API, given the stop signal. Left out (no admin key): that job is off. */
  reader?: (signal: AbortSignal) => BackgroundReader;
  /**
   * The daily model discovery (daily-find.ts): which providers it may search (the trial list), and one search.
   * Left out (changes off, UPSTREAMS_FIND_MODELS_DAILY off, …): it does not run.
   */
  findModels?: { allowed(record: UpstreamRecord): boolean; run(id: string): Promise<DailyFindOutcome> };
  now(): number;
  timers?: SchedulerTimers;
  log?: SchedulerLog;
};

export type Scheduler = {
  /** Starts the timers, once. A second call does nothing. */
  start(): void;
  /** Starts nothing more, aborts the read of your Sub2API, waits at most STOP_WAIT_MS for jobs in flight, and gives the runner lock up. Never throws. */
  stop(): Promise<void>;
};

type Job = 'sync' | 'own' | 'routes' | 'retention' | 'runner' | 'find';
type OwnStatus = BackgroundStatus['own'];
type Counts = { synced: number; failed: number; skipped: number; routesTested: number; pruned: number; modelSearches: number };

const iso = (time: number) => new Date(time).toISOString();
const utcDay = (time: number) => iso(time).slice(0, 10);
const zero = (): Counts => ({ synced: 0, failed: 0, skipped: 0, routesTested: 0, pruned: 0, modelSearches: 0 });
const isNotFound = (error: unknown) => error instanceof UpstreamsError && error.status === 404;
const isStorage = (error: unknown) => error instanceof UpstreamsError && error.status === 503;

const globalTimers: SchedulerTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
};
const unref = (handle: unknown) => { (handle as { unref?: () => void } | undefined)?.unref?.(); };

/** The same own status as far as the page is concerned (lastOkAt moves with every heartbeat, so only its first value counts). */
function sameOwn(left: OwnStatus, right: OwnStatus): boolean {
  return (left.lastOkAt === null) === (right.lastOkAt === null)
    && left.failingSince === right.failingSince
    && left.failure?.kind === right.failure?.kind && left.failure?.status === right.failure?.status
    && left.opsRefused.requestErrors === right.opsRefused.requestErrors && left.opsRefused.upstreamErrors === right.opsRefused.upstreamErrors;
}

/**
 * A queue of providers worked through a few at a time, in order of due time.
 * It is filled at each tick and again whenever it empties, so hundreds of
 * providers drain without waiting for ticks. A provider is tried at most
 * once per tick, so one that keeps being skipped never spins.
 */
function createPump(options: {
  limit: number;
  due(record: UpstreamRecord, now: number): number | null;
  run(id: string): Promise<void>;
  may(): boolean;
  track(work: Promise<unknown>): void;
  store: UpstreamStore;
  now(): number;
  failed(error: unknown): void;
}) {
  let queue: string[] = [];
  const running = new Set<string>();
  const tried = new Set<string>();
  let refreshing = false;

  async function refresh(): Promise<void> {
    let records: UpstreamRecord[];
    try { records = await options.store.listProviders(); } catch (error) { options.failed(error); return; }
    const now = options.now();
    queue = records
      .map(record => ({ id: record.id, due: options.due(record, now) }))
      .filter((item): item is { id: string; due: number } => item.due !== null && item.due <= now + DUE_SLACK_MS && !running.has(item.id) && !tried.has(item.id))
      .sort((left, right) => left.due - right.due || left.id.localeCompare(right.id))
      .map(item => item.id);
  }

  function fill(): void {
    while (options.may() && running.size < options.limit && queue.length) {
      const id = queue.shift()!;
      if (running.has(id)) continue;
      tried.add(id);
      running.add(id);
      options.track(options.run(id).finally(() => {
        running.delete(id);
        pump(queue.length === 0);
      }));
    }
  }

  /** Starts what fits; `reload`: reads the due list again first (once at a time). */
  function pump(reload: boolean): void {
    if (!options.may()) return;
    if (!reload) { fill(); return; }
    if (refreshing) return;
    refreshing = true;
    options.track(refresh().finally(() => {
      refreshing = false;
      fill();
    }));
  }

  return {
    /** At each tick: every provider may be tried again, and the due list is read again. */
    tick(): void {
      tried.clear();
      pump(true);
    },
    get running() { return running.size; },
  };
}

/**
 * The background work's scheduler. Builds no timer until `start()`.
 */
export function createScheduler(deps: SchedulerDeps): Scheduler {
  const { service, store } = deps;
  const timers = deps.timers ?? globalTimers;
  const log: SchedulerLog = deps.log ?? logger.child({ scope: 'upstreams-background' });
  const abort = new AbortController();
  const reader = deps.reader?.(abort.signal);
  const startedAt = deps.now();
  const holder = { pid: process.pid, host: hostname(), startedAt: iso(startedAt) };

  let started = false;
  let stopping = false;
  let stopped: Promise<void> | undefined;
  let ticking = false;
  let first: unknown;
  let every: unknown;
  const inflight = new Set<Promise<unknown>>();

  let lease: RunnerLease | undefined;
  let runnerSince = 0;
  /** The status row as read on becoming the runner; until it is read, the clean-up waits. */
  let status: BackgroundStatus | undefined;
  /** The last own status this runner knows (written with each heartbeat, and at once when it changes). */
  let own: OwnStatus | undefined;
  let ownNextAt = 0;
  let ownRunning = false;
  let retentionRunning = false;
  let lastRetentionAt: number | null = null;
  let counts = zero();
  let summaryAt = startedAt;

  const track = (work: Promise<unknown>) => {
    const settled = work.catch(() => undefined);
    inflight.add(settled);
    void settled.finally(() => inflight.delete(settled));
  };
  /** New jobs start only while this BFF is the runner and not stopping. */
  const may = () => !stopping && lease !== undefined;
  const storage = (error: unknown) => logStorageFailure('upstreams-background', error);

  /** A job's failure for one provider: a provider that is gone is fine, storage is logged as such, anything else is a warning with its code only. */
  function jobFailed(job: Job, upstreamId: string | undefined, error: unknown): void {
    if (isNotFound(error)) return;
    if (isStorage(error)) { storage(error); return; }
    log.warn({ job, ...(upstreamId ? { upstreamId } : {}), outcome: 'error', ...(error instanceof UpstreamsError ? { status: error.status, errorCode: error.code } : {}) }, 'Background job failed');
  }

  const syncs = createPump({
    limit: SYNCS_IN_FLIGHT, store, now: deps.now, may, track, failed: storage,
    due: (record, now) => nextSyncDue(record, now),
    run: async id => {
      const at = deps.now();
      try {
        const outcome = await service.syncScheduled(id);
        if (outcome === 'ok') counts.synced++;
        else if (outcome === 'failed') counts.failed++;
        else counts.skipped++;
        log.debug({ job: 'sync', upstreamId: id, outcome, durationMs: deps.now() - at }, 'Background sync');
      } catch (error) {
        counts.failed++;
        jobFailed('sync', id, error);
      }
    },
  });

  const routes = createPump({
    limit: ROUTE_TESTS_IN_FLIGHT, store, now: deps.now, may, track, failed: storage,
    due: (record, now) => nextRouteTestDue(record, service.routeUrls(record), now),
    run: async id => {
      const at = deps.now();
      try {
        const outcome = await service.testRoutesScheduled(id);
        if (outcome === 'ok') counts.routesTested++;
        log.debug({ job: 'routes', upstreamId: id, outcome, durationMs: deps.now() - at }, 'Background address test');
      } catch (error) {
        jobFailed('routes', id, error);
      }
    },
  });

  // The daily model discovery, one provider at a time, when given.
  const findModels = deps.findModels;
  const finds = findModels && createPump({
    limit: FINDS_IN_FLIGHT, store, now: deps.now, may, track, failed: storage,
    due: (record, now) => findModels.allowed(record) ? nextDailyFindDue(record, now) : null,
    run: async id => {
      const at = deps.now();
      try {
        const outcome = await findModels.run(id);
        if (outcome !== 'nothing') counts.modelSearches++;
        log.debug({ job: 'find', upstreamId: id, outcome, durationMs: deps.now() - at }, 'Daily model discovery');
      } catch (error) {
        jobFailed('find', id, error);
      }
    },
  });

  /** Saves part of the status row, only while this BFF is the runner. */
  async function save(patch: Partial<BackgroundStatus>): Promise<void> {
    if (!lease) return;
    try { await store.saveBackgroundStatus(patch); } catch (error) { storage(error); }
  }

  async function ownJob(): Promise<void> {
    ownRunning = true;
    const at = deps.now();
    try {
      let outcome: BackgroundOutcome;
      try { outcome = await reader!.ingest(at); } catch { outcome = { ok: false, failure: { kind: 'unreachable', status: null } }; }
      if (!outcome.ok && outcome.stopped) return;
      const before = own ?? emptyBackgroundStatus().own;
      const next: OwnStatus = outcome.ok
        ? { lastOkAt: iso(at), failingSince: null, failure: null, opsRefused: outcome.opsRefused }
        : { ...before, failingSince: before.failingSince ?? iso(at), failure: outcome.failure };
      ownNextAt = at + (!outcome.ok && isKeyRefusal(outcome.failure) ? OWN_REFUSED_RETRY_MS : OWN_EVERY_MS);
      own = next;
      log.debug({ job: 'own', outcome: outcome.ok ? 'ok' : outcome.failure.kind, durationMs: deps.now() - at, ...(outcome.ok ? { counts: outcome.counts } : {}) }, 'Background read of your Sub2API');
      if (before.failure?.kind !== next.failure?.kind && (before.failure || next.failure)) {
        log.warn({ job: 'own', outcome: next.failure ? next.failure.kind : 'ok', ...(next.failure?.status ? { status: next.failure.status } : {}) },
          next.failure ? 'Background reading of your Sub2API is failing' : 'Background reading of your Sub2API works again');
      }
      if (!stopping && !sameOwn(before, next)) await save({ own: next });
    } finally {
      ownRunning = false;
    }
  }

  async function retentionJob(): Promise<void> {
    retentionRunning = true;
    const at = deps.now();
    const pruned = { ownTraffic: 0, priceChanges: 0, spend: 0 };
    const step = async (work: () => Promise<void>) => {
      if (stopping) return;
      try { await work(); } catch (error) { jobFailed('retention', undefined, error); }
    };
    try {
      await step(async () => { pruned.ownTraffic = await store.pruneOwnTraffic(at); });
      // Provider error logs (8 days) and test logs (within their bounds), one provider at a time, also those that no longer sync.
      await step(async () => {
        for (const record of await store.listProviders()) {
          if (stopping) return;
          try { await service.tidyLogs(record.id, at); } catch (error) { jobFailed('retention', record.id, error); }
        }
      });
      await step(async () => { pruned.priceChanges = await store.prunePriceChanges(iso(at - PRICE_CHANGES_KEEP_MS)); });
      await step(async () => { pruned.spend = await store.pruneSpend(utcDay(at - SETTLED_SPEND_KEEP_MS)); });
      await step(() => store.pruneConnectTickets(iso(at - KEEP_AFTER_EXPIRY_MS)));
      counts.pruned += pruned.ownTraffic + pruned.priceChanges + pruned.spend;
      lastRetentionAt = deps.now();
      log.debug({ job: 'retention', outcome: 'ok', durationMs: lastRetentionAt - at, counts: pruned }, 'Background clean-up');
      if (!stopping) await save({ lastRetentionAt: iso(lastRetentionAt) });
    } finally {
      retentionRunning = false;
    }
  }

  /** Takes the runner lock, or checks it is still held. False: this BFF does not run the work this tick. */
  async function holdLease(now: number): Promise<boolean> {
    if (lease) {
      if (await lease.alive()) return true;
      const lost = lease;
      lease = undefined;
      status = undefined;
      // Another runner may read meanwhile: on taking the lock again, what the status row says counts.
      own = undefined;
      log.warn({ job: 'runner', outcome: 'lost' }, 'Background work: this server lost the runner lock');
      void lost.release().catch(() => undefined);
      return false;
    }
    const taken = await store.tryRunnerLock(holder);
    if (!taken) return false;
    if (stopping) { await taken.release().catch(() => undefined); return false; }
    lease = taken;
    runnerSince = now;
    log.warn({ job: 'runner', outcome: 'taken' }, 'Background work: this server runs it');
    return true;
  }

  function summarize(now: number): void {
    if (now - summaryAt < SUMMARY_EVERY_MS) return;
    log.info({ job: 'runner', outcome: 'summary', counts }, 'Background work in the last hour');
    counts = zero();
    summaryAt = now;
  }

  async function tick(): Promise<void> {
    if (stopping || ticking) return;
    ticking = true;
    try {
      const now = deps.now();
      if (!await holdLease(now)) return;
      if (!status) {
        // What an earlier runner kept: when the clean-up last ran, and how background reading went.
        status = await store.readBackgroundStatus();
        lastRetentionAt = status.lastRetentionAt ? Date.parse(status.lastRetentionAt) : null;
        if (!Number.isFinite(lastRetentionAt)) lastRetentionAt = null;
        // The stored value, not one this server kept from an earlier turn as the runner: another runner may have read since.
        // A runner that did not read your Sub2API left an older one's status behind, so this one starts afresh.
        own = status.readsOwn === false ? emptyBackgroundStatus().own : status.own;
      }
      // `readsOwn`: whether this runner reads your Sub2API, so a server with the key does not trust a status nobody updates.
      await store.saveBackgroundStatus({ runnerAt: iso(now), readsOwn: Boolean(reader), ...(reader && own ? { own } : {}) });
      if (!may()) return;
      summarize(now);
      if (reader && !ownRunning && now + DUE_SLACK_MS >= ownNextAt) track(ownJob());
      syncs.tick();
      routes.tick();
      finds?.tick();
      const retentionDue = Math.max(runnerSince + FIRST_RETENTION_AFTER_MS, lastRetentionAt === null ? 0 : lastRetentionAt + RETENTION_EVERY_MS);
      if (!retentionRunning && now + DUE_SLACK_MS >= retentionDue) track(retentionJob());
    } catch (error) {
      storage(error);
    } finally {
      ticking = false;
    }
  }

  const runTick = () => { track(tick()); };

  return {
    start() {
      if (started || stopping) return;
      started = true;
      first = timers.setTimeout(runTick, FIRST_TICK_MS);
      every = timers.setInterval(runTick, TICK_EVERY_MS);
      unref(first);
      unref(every);
      log.info({ job: 'runner', syncs: true, own: Boolean(reader), ...(findModels ? { findModels: true } : {}) }, 'Background work started');
    },
    stop() {
      stopped ??= (async () => {
        stopping = true;
        timers.clearTimeout(first);
        timers.clearInterval(every);
        abort.abort();
        let wait: unknown;
        try {
          await Promise.race([
            Promise.allSettled([...inflight]),
            new Promise<void>(resolve => { wait = timers.setTimeout(resolve, STOP_WAIT_MS); unref(wait); }),
          ]);
        } finally {
          timers.clearTimeout(wait);
        }
        const held = lease;
        lease = undefined;
        await held?.release().catch(() => undefined);
      })().catch(() => undefined);
      return stopped;
    },
  };
}
