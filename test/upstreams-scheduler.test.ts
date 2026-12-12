import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderErrorLog, RouteTestResult } from '@kineticrouter/portal-contract/upstreams';
import { Sub2ApiClient } from '@kineticrouter/sub2api-client';
import { originOf } from '@kineticrouter/upstream-client';
import { createApp } from '../apps/bff/src/app';
import { logger } from '../apps/bff/src/logger';
import type { BackgroundOutcome, BackgroundReader } from '../apps/bff/src/upstreams/background-reader';
import { readUpstreamsSettings } from '../apps/bff/src/upstreams/config';
import { KEEP_AFTER_EXPIRY_MS } from '../apps/bff/src/upstreams/connect';
import { UpstreamsError } from '../apps/bff/src/upstreams/errors';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import { createUpstreams, type UpstreamParts } from '../apps/bff/src/upstreams/index';
import type { RouteProber } from '../apps/bff/src/upstreams/latency';
import { ownBackground } from '../apps/bff/src/upstreams/own';
import { offlineSessionClient } from '../apps/bff/src/upstreams/panel-session';
import { recordPriceChanges } from '../apps/bff/src/upstreams/price-history';
import { nextSyncDue } from '../apps/bff/src/upstreams/schedule';
import {
  FIRST_RETENTION_AFTER_MS, FIRST_TICK_MS, PRICE_CHANGES_KEEP_MS, SETTLED_SPEND_KEEP_MS, STOP_WAIT_MS, SYNCS_IN_FLIGHT, TICK_EVERY_MS,
  createScheduler, type Scheduler, type SchedulerLog,
} from '../apps/bff/src/upstreams/scheduler';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type UpstreamRecord } from '../apps/bff/src/upstreams/store';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';

// Stage 4 design, section 7 item 4: the scheduler, on fake timers, fake services and the memory store. Nothing here
// reaches a network, and nothing starts a real timer.

vi.mock('@hono/node-server/conninfo', () => ({ getConnInfo: () => ({ remote: { address: '127.0.0.1' } }) }));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T = Date.UTC(2026, 11, 6, 12);
const iso = (time: number) => new Date(time).toISOString();
const SEALING = 's'.repeat(24) + '-scheduler-sealing-key';
const SCOPED = 'adm_sc_' + 'q'.repeat(24);

const record = (id: string, extra: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id, name: id, platform: 'sub2api', baseUrl: `https://${id}.example`, website: '', icon: null, iconCheckedAt: null,
  routes: [], routeTests: [], preferredRoute: null, errorLogRead: false, auth: { method: 'password', login: 'ops@example.com' },
  funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [] }, notes: '', createdAt: iso(T - 30 * DAY),
  lastSync: { status: 'never', at: null, message: null, dataFrom: null }, credentialsRejected: false, ...extra,
});
const synced = (at: number) => ({ status: 'ok', at: iso(at), message: null, dataFrom: iso(at) }) as const;
const routeTest = (url: string, testedAt: number, mode: RouteTestResult['mode'] = 'quick'): RouteTestResult => ({
  url, testedAt: iso(testedAt), mode, samples: 5, ok: 5, medianMs: 120, minMs: 100, maxMs: 140, status: 'ok', error: null,
});
const notConnected = { method: 'browser_session', account: null, connectedAt: null, state: 'needs_connect', reason: null } as const;

/** Opens when `open()` is called. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

/** A log that keeps every line. */
function recordingLog() {
  const lines: Array<{ level: 'info' | 'warn' | 'debug'; fields: Record<string, unknown>; message: string }> = [];
  const log: SchedulerLog = {
    info: (fields, message) => { lines.push({ level: 'info', fields, message }); },
    warn: (fields, message) => { lines.push({ level: 'warn', fields, message }); },
    debug: (fields, message) => { lines.push({ level: 'debug', fields, message }); },
  };
  return { log, lines };
}

/**
 * The service calls the scheduler makes, as spies. A sync marks the provider synced (as a real one does), after
 * `syncMs` of fake time; `hold` keeps every sync waiting.
 */
function fakeService(store: MemoryUpstreamStore, options: { syncMs?: number } = {}) {
  const calls = { sync: [] as string[], routes: [] as string[], tidy: [] as string[] };
  let inFlight = 0;
  const state = { maxInFlight: 0, hold: undefined as Promise<void> | undefined, tidyHold: undefined as Promise<void> | undefined };
  // One change of a record at a time, as the real service's provider lock makes them (a sync and an address test of one provider overlap).
  let chain: Promise<unknown> = Promise.resolve();
  const patch = (id: string, change: (current: UpstreamRecord) => Partial<UpstreamRecord>) => {
    const run = chain.then(async () => {
      const current = await store.getProvider(id);
      if (current) await store.saveProvider({ ...current, ...change(current) });
      return Boolean(current);
    });
    chain = run.catch(() => undefined);
    return run;
  };
  const service = {
    syncScheduled: vi.fn(async (id: string) => {
      calls.sync.push(id);
      inFlight++;
      state.maxInFlight = Math.max(state.maxInFlight, inFlight);
      try {
        if (state.hold) await state.hold;
        if (options.syncMs) await new Promise(resolve => setTimeout(resolve, options.syncMs));
        return await patch(id, () => ({ lastSync: synced(Date.now()) })) ? 'ok' as const : 'skipped' as const;
      } finally { inFlight--; }
    }),
    testRoutesScheduled: vi.fn(async (id: string) => {
      calls.routes.push(id);
      await patch(id, current => ({ routeTests: [routeTest(originOf(current.baseUrl), Date.now())] }));
      return 'ok' as const;
    }),
    tidyLogs: vi.fn(async (id: string) => {
      calls.tidy.push(id);
      if (state.tidyHold) await state.tidyHold;
    }),
    routeUrls: (value: Pick<UpstreamRecord, 'baseUrl' | 'routes'>) => [originOf(value.baseUrl), ...value.routes.map(route => route.url)],
    // Never to be called by background work.
    testConnection: vi.fn(), update: vi.fn(), planTests: vi.fn(), testRoutes: vi.fn(), sync: vi.fn(),
  };
  return { service: service as unknown as UpstreamService, spies: service, calls, state, patch };
}

/** A reader that answers `outcomes` in turn (the last one again once they run out), counting when it was asked. */
function scriptedReader(outcomes: BackgroundOutcome[]) {
  const asked: number[] = [];
  let signal: AbortSignal | undefined;
  let hold: Promise<void> | undefined;
  const reader: BackgroundReader = {
    read: async () => { throw new Error('The scheduler never reads a list itself.'); },
    ingest: async now => {
      asked.push(now);
      if (hold) await hold;
      return outcomes[Math.min(asked.length - 1, outcomes.length - 1)]!;
    },
  };
  return { make: (given: AbortSignal) => { signal = given; return reader; }, asked, signal: () => signal, holdWith: (value: Promise<void> | undefined) => { hold = value; } };
}
const ok: BackgroundOutcome = { ok: true, opsRefused: { requestErrors: null, upstreamErrors: null }, counts: { usage: 3, requestErrors: 0, upstreamErrors: 0 }, complete: true };
const failed = (kind: 'key_refused' | 'unreachable', status: number | null): BackgroundOutcome => ({ ok: false, failure: { kind, status } });

const schedulers: Scheduler[] = [];
function scheduler(deps: Parameters<typeof createScheduler>[0]): Scheduler {
  const made = createScheduler(deps);
  schedulers.push(made);
  return made;
}
/** Runs fake time forward, letting every promise settle on the way. */
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: T });
});
afterEach(async () => {
  const stopping = Promise.all(schedulers.splice(0).map(made => made.stop()));
  await pass(STOP_WAIT_MS);
  await stopping;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('starting and stopping', () => {
  it('builds no timer until start, starts two once, and stop clears them all', async () => {
    const store = new MemoryUpstreamStore();
    const base = vi.getTimerCount();
    const made = scheduler({ service: fakeService(store).service, store, now: Date.now, log: recordingLog().log });
    expect(vi.getTimerCount()).toBe(base);
    made.start();
    expect(vi.getTimerCount()).toBe(base + 2);
    made.start();
    expect(vi.getTimerCount()).toBe(base + 2);
    await made.stop();
    expect(vi.getTimerCount()).toBe(base);
    made.start();
    expect(vi.getTimerCount()).toBe(base);
  });

  it('createApp starts no timer, and startBackground runs only in live mode with the switch on', async () => {
    const client = new Sub2ApiClient('https://account.test/api/v1', async () => { throw new Error('No request is expected.'); });
    const parts = (): Partial<UpstreamParts> => ({
      store: new MemoryUpstreamStore(),
      transport: new FixtureTransport(() => 0),
      icons: new FixtureIconFetcher(() => 0),
      prober: new FixtureRouteProber(0),
      sessions: offlineSessionClient,
      gateway: () => ({ async read() { throw new Error('No read is expected.'); } }),
    });
    const apps: Array<ReturnType<typeof createApp>> = [];
    const app = (upstreams: NonNullable<Parameters<typeof createApp>[1]>['upstreams']) => {
      const made = createApp(undefined, { client, analyticsEnabled: false, upstreams });
      apps.push(made);
      return made;
    };
    try {
      // Whatever one BFF starts on its first app is not the dashboard's.
      app({ enabled: false });
      const base = vi.getTimerCount();
      app({ enabled: false });
      const perApp = vi.getTimerCount() - base;
      const on = app({ enabled: true, mode: 'live', encryptionKey: SEALING, background: true, adminApiKey: SCOPED, parts: parts() });
      expect(vi.getTimerCount() - base).toBe(2 * perApp);
      expect(on.upstreams.meta()).toMatchObject({ background: true, backgroundOwn: true });

      on.upstreams.startBackground();
      expect(vi.getTimerCount() - base).toBe(2 * perApp + 2);
      on.upstreams.startBackground();
      expect(vi.getTimerCount() - base).toBe(2 * perApp + 2);
      await on.upstreams.stopBackground();
      expect(vi.getTimerCount() - base).toBe(2 * perApp);
    } finally {
      for (const made of apps) await Promise.all([made.store.close(), made.analytics.close(), made.websiteSettings.close(), made.playgroundSettings.close(), made.conversations.close(), made.authFlows.close(), made.upstreams.close()]);
    }

    const live = { UPSTREAMS_ENABLED: 'true', UPSTREAMS_MODE: 'live', UPSTREAMS_ENCRYPTION_KEY: SEALING };
    for (const env of [
      { UPSTREAMS_ENABLED: 'true', UPSTREAMS_MODE: 'demo', UPSTREAMS_BACKGROUND: 'true', SUB2API_ADMIN_API_KEY: SCOPED },
      { UPSTREAMS_ENABLED: 'false', UPSTREAMS_MODE: 'live', UPSTREAMS_BACKGROUND: 'true', SUB2API_ADMIN_API_KEY: SCOPED },
      { ...live, SUB2API_ADMIN_API_KEY: SCOPED },
    ]) {
      const upstreams = createUpstreams(readUpstreamsSettings(env), { parts: parts(), sub2apiBaseUrl: 'https://sub2api.test/api/v1' });
      const before = vi.getTimerCount();
      upstreams.startBackground();
      expect(vi.getTimerCount(), JSON.stringify(env)).toBe(before);
      await upstreams.stopBackground();
      await upstreams.close();
    }

    // On, then closed: close stops it first, and it never starts again.
    const upstreams = createUpstreams(readUpstreamsSettings({ ...live, UPSTREAMS_BACKGROUND: 'true' }), { parts: parts() });
    const before = vi.getTimerCount();
    upstreams.startBackground();
    expect(vi.getTimerCount()).toBe(before + 2);
    await upstreams.close();
    expect(vi.getTimerCount()).toBe(before);
    upstreams.startBackground();
    expect(vi.getTimerCount()).toBe(before);
  });

  it('resolves stop within 5 seconds with a sync hanging, aborts the read of your Sub2API, and starts nothing after it', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveProvider(record('a'));
    await store.saveProvider(record('b'));
    const fake = fakeService(store);
    fake.state.hold = new Promise(() => undefined);
    const reader = scriptedReader([ok]);
    const base = vi.getTimerCount();
    const made = scheduler({ service: fake.service, store, now: Date.now, reader: reader.make, log: recordingLog().log });
    made.start();
    await pass(FIRST_TICK_MS);
    expect(fake.calls.sync).toEqual(['a', 'b']);

    let done = false;
    void made.stop().then(() => { done = true; });
    expect(reader.signal()!.aborted).toBe(true);
    await pass(STOP_WAIT_MS - 1);
    expect(done).toBe(false);
    await pass(1);
    expect(done).toBe(true);
    expect(vi.getTimerCount()).toBe(base);

    await store.saveProvider(record('c'));
    await pass(10 * MINUTE);
    expect(fake.calls.sync).toEqual(['a', 'b']);
    expect(reader.asked).toHaveLength(1);
    // The runner lock was given up: another scheduler can take it.
    expect(await store.tryRunnerLock({ pid: 1, host: 'other', startedAt: iso(T) })).not.toBeNull();
  });
});

describe('provider syncs', () => {
  it('runs at most 2 at a time, goes on as each ends, and drains hundreds in order of due time before the next tick', async () => {
    const store = new MemoryUpstreamStore();
    for (let index = 0; index < 300; index++) {
      // Never synced, or synced long enough ago to be due, in an order unlike their names.
      await store.saveProvider(record(`p${String(index).padStart(3, '0')}`, index % 7 === 0 ? {} : { lastSync: synced(T - 35 * MINUTE - ((index * 7919) % 300) * MINUTE) }));
    }
    await store.saveProvider(record('rejected', { credentialsRejected: true, lastSync: { status: 'error', at: iso(T - DAY), message: null, dataFrom: null } }));
    await store.saveProvider(record('waiting', { auth: notConnected }));
    await store.saveProvider(record('fresh', { lastSync: synced(T - MINUTE) }));
    const tickAt = T + FIRST_TICK_MS;
    const expected = (await store.listProviders())
      .map(item => ({ id: item.id, due: nextSyncDue(item, tickAt) }))
      .filter((item): item is { id: string; due: number } => item.due !== null && item.due <= tickAt)
      .sort((left, right) => left.due - right.due || left.id.localeCompare(right.id))
      .map(item => item.id);
    expect(expected).toHaveLength(300);

    const fake = fakeService(store, { syncMs: 100 });
    scheduler({ service: fake.service, store, now: Date.now, log: recordingLog().log }).start();
    await pass(FIRST_TICK_MS);
    expect(fake.calls.sync).toHaveLength(SYNCS_IN_FLIGHT);
    // 300 syncs of 100 ms, 2 at a time: 15 seconds, well before the next tick.
    await pass(20_000);
    expect(fake.calls.sync).toEqual(expected);
    expect(fake.state.maxInFlight).toBe(SYNCS_IN_FLIGHT);
    expect(fake.calls.sync).not.toContain('rejected');
    expect(fake.calls.sync).not.toContain('waiting');
    expect(fake.calls.sync).not.toContain('fresh');

    // Synced now, so nothing is due again for 30 minutes.
    await pass(TICK_EVERY_MS * 5);
    expect(fake.calls.sync).toHaveLength(300);
  });

  it('never reads a rejected panel or one that needs Connect, never tests a sign-in, makes a change or a paid test, and only ever quick-tests addresses', async () => {
    const store = new MemoryUpstreamStore();
    const reads: string[] = [];
    class CountingTransport extends FixtureTransport {
      constructor() { super(() => 0); }
      override async readAll(...args: Parameters<FixtureTransport['readAll']>): ReturnType<FixtureTransport['readAll']> {
        reads.push(args[0].record.id);
        return super.readAll(...args);
      }
    }
    const modes: string[] = [];
    const prober: RouteProber = { ping: async (_url, mode) => { modes.push(mode); return { ok: true, ms: 80 }; } };
    const service = new UpstreamService(store, new CountingTransport(), new FixtureIconFetcher(() => 0), prober, { background: true, now: Date.now });
    await service.seed(Date.now());
    reads.splice(0);
    modes.splice(0);
    await store.saveProvider(record('connect-me', { auth: notConnected, lastSync: { status: 'error', at: iso(T - DAY), message: 'Connect it.', dataFrom: null } }));
    const never = (['testConnection', 'update', 'create', 'planTests', 'probePlan', 'testRoutes', 'testHooks', 'providerHandlers', 'panelWire', 'beginTests', 'finishTests'] as const)
      .map(name => vi.spyOn(service, name));
    const rejected = (await store.getProvider('pine-proxy'))!;
    expect(rejected.credentialsRejected).toBe(true);
    const waiting = (await store.getProvider('connect-me'))!;

    scheduler({ service, store, now: Date.now, log: recordingLog().log }).start();
    await pass(FIRST_TICK_MS + 34 * MINUTE);

    expect(reads).toEqual(expect.arrayContaining(['harbor-relay', 'lumen-api', 'orbit-gate', 'cobalt-hub']));
    expect(reads).not.toContain('pine-proxy');
    expect(reads).not.toContain('connect-me');
    for (const [before, after] of [[rejected, await store.getProvider('pine-proxy')], [waiting, await store.getProvider('connect-me')]] as const) {
      expect(after).toMatchObject({ lastSync: before.lastSync, credentialsRejected: before.credentialsRejected, auth: before.auth });
    }
    for (const spy of never) expect(spy, spy.getMockName()).not.toHaveBeenCalled();
    // Addresses are tested, rejected providers too (the quick test sends no sign-in), and only ever with the free quick test.
    expect(modes.length).toBeGreaterThan(0);
    expect(new Set(modes)).toEqual(new Set(['quick']));
    expect((await store.getProvider('connect-me'))!.routeTests.length).toBeGreaterThan(0);
  });

  it('lets a Sync now join a background sync: one read of the panel, the detail answered, and never shown as syncing', async () => {
    const store = new MemoryUpstreamStore();
    const reads: string[] = [];
    let hold: Promise<void> | undefined;
    class HeldTransport extends FixtureTransport {
      constructor() { super(() => 0); }
      override async readAll(...args: Parameters<FixtureTransport['readAll']>): ReturnType<FixtureTransport['readAll']> {
        reads.push(args[0].record.id);
        if (hold) await hold;
        return super.readAll(...args);
      }
    }
    const service = new UpstreamService(store, new HeldTransport(), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0), { background: true, now: Date.now });
    await service.seed(Date.now());
    reads.splice(0);
    const opened = gate();
    hold = opened.promise;
    scheduler({ service, store, now: Date.now, log: recordingLog().log }).start();
    // The sample providers were synced a little while ago: wait until two are due.
    for (let tick = 0; tick < 60 && reads.length < SYNCS_IN_FLIGHT; tick++) await pass(TICK_EVERY_MS);
    expect(reads).toHaveLength(SYNCS_IN_FLIGHT);
    const [first] = reads as [string];
    expect((await service.list()).every(item => !item.syncing)).toBe(true);

    const manual = service.sync(first);
    opened.open();
    const detail = await manual;
    expect(detail.upstream).toMatchObject({ id: first, syncing: false, lastSync: { status: 'ok' } });
    expect(reads.filter(id => id === first)).toHaveLength(1);
  });
});

describe('quick address tests', () => {
  it('tests one provider at a time when due, and never one whose paid result is younger than 7 days', async () => {
    const store = new MemoryUpstreamStore();
    const fresh = T - DAY;
    await store.saveProvider(record('untested', { lastSync: synced(T) }));
    await store.saveProvider(record('stale', { lastSync: synced(T), routeTests: [routeTest('https://stale.example', T - 7 * HOUR)] }));
    await store.saveProvider(record('recent', { lastSync: synced(T), routeTests: [routeTest('https://recent.example', T - HOUR)] }));
    await store.saveProvider(record('paid', { lastSync: synced(T), routeTests: [routeTest('https://paid.example', T - 2 * DAY, 'model')] }));
    await store.saveProvider(record('new-address', {
      lastSync: synced(T), routes: [{ url: 'https://cdn.new-address.example', label: 'cdn' }], routeTests: [routeTest('https://new-address.example', fresh)],
    }));
    const fake = fakeService(store);
    let running = 0;
    let most = 0;
    fake.spies.testRoutesScheduled.mockImplementation(async (id: string) => {
      fake.calls.routes.push(id);
      running++;
      most = Math.max(most, running);
      await new Promise(resolve => setTimeout(resolve, 1_000));
      running--;
      await fake.patch(id, current => ({ routeTests: fake.spies.routeUrls(current).map(url => routeTest(url, Date.now())) }));
      return 'ok';
    });
    scheduler({ service: fake.service, store, now: Date.now, log: recordingLog().log }).start();
    await pass(FIRST_TICK_MS + 10_000);
    // In order of due time: the one tested 7 hours ago (due an hour ago), then those with an untested address (due now).
    expect(fake.calls.routes).toEqual(['stale', 'new-address', 'untested']);
    expect(most).toBe(1);
    await pass(5 * HOUR);
    expect(fake.calls.routes).toEqual(['stale', 'new-address', 'untested', 'recent']);
    expect(fake.calls.routes).not.toContain('paid');
  });
});

describe('the daily model discovery (9 Dec 2026)', () => {
  it('searches one provider at a time when due, only those it may, and nothing without the switch', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveProvider(record('fresh', { lastSync: synced(T) }));
    await store.saveProvider(record('retry', { lastSync: synced(T), dailyFind: { at: iso(T - 4 * HOUR), ok: false, groups: 0, found: 0, message: 'Busy.' } }));
    await store.saveProvider(record('done', { lastSync: synced(T), dailyFind: { at: iso(T - 2 * HOUR), ok: true, groups: 2, found: 2 } }));
    await store.saveProvider(record('new-api', { platform: 'newapi', lastSync: synced(T) }));
    await store.saveProvider(record('refused', { lastSync: synced(T), credentialsRejected: true }));
    await store.saveProvider(record('off-trial', { lastSync: synced(T) }));
    const fake = fakeService(store);
    const searched: string[] = [];
    let running = 0, most = 0;
    const run = vi.fn(async (id: string) => {
      searched.push(id);
      running++;
      most = Math.max(most, running);
      await new Promise(resolve => setTimeout(resolve, 1_000));
      running--;
      await fake.patch(id, () => ({ dailyFind: { at: iso(Date.now()), ok: true, groups: 1, found: 1 } }));
      return 'ok' as const;
    });
    scheduler({ service: fake.service, store, now: Date.now, log: recordingLog().log, findModels: { allowed: item => item.id !== 'off-trial', run } }).start();
    await pass(FIRST_TICK_MS + 10_000);
    // In order of due time: the one that stopped early 4 hours ago (due an hour ago), then the one never searched.
    expect(searched).toEqual(['retry', 'fresh']);
    expect(most).toBe(1);
    await pass(23 * HOUR);
    expect(searched).toEqual(['retry', 'fresh', 'done']);
    await pass(2 * HOUR);
    // A day after their searches (in the order of their jitter).
    expect(searched.slice(0, 3)).toEqual(['retry', 'fresh', 'done']);
    expect(searched.slice(3).sort()).toEqual(['fresh', 'retry']);
    for (const id of ['new-api', 'refused', 'off-trial']) expect(searched).not.toContain(id);

    // Without the switch (changes off, UPSTREAMS_FIND_MODELS_DAILY off): no search at all.
    const other = new MemoryUpstreamStore();
    await other.saveProvider(record('fresh', { lastSync: synced(Date.now()) }));
    const plain = fakeService(other);
    scheduler({ service: plain.service, store: other, now: Date.now, log: recordingLog().log }).start();
    await pass(FIRST_TICK_MS + 10 * MINUTE);
    expect(plain.calls.sync.length + plain.calls.routes.length).toBeGreaterThan(0);
    expect(run).toHaveBeenCalledTimes(5);
  });
});

describe('re-entrancy', () => {
  it('skips the read of your Sub2API while a slow one runs, and a slow clean-up does not delay it', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveProvider(record('a', { lastSync: synced(T) }));
    const fake = fakeService(store);
    const reader = scriptedReader([ok]);
    const slow = gate();
    reader.holdWith(slow.promise);
    scheduler({ service: fake.service, store, now: Date.now, reader: reader.make, log: recordingLog().log }).start();
    await pass(FIRST_TICK_MS + 3 * TICK_EVERY_MS);
    expect(reader.asked).toHaveLength(1);
    reader.holdWith(undefined);
    slow.open();
    await pass(TICK_EVERY_MS);
    expect(reader.asked).toHaveLength(2);

    // The clean-up starts 10 minutes after this server became the runner, and hangs.
    fake.state.tidyHold = new Promise(() => undefined);
    await pass(FIRST_RETENTION_AFTER_MS);
    expect(fake.calls.tidy).toEqual(['a']);
    const asked = reader.asked.length;
    await pass(3 * TICK_EVERY_MS);
    expect(reader.asked).toHaveLength(asked + 3);
  });

  it('returns at once from a tick that overlaps one still running', async () => {
    const store = new MemoryUpstreamStore();
    const fake = fakeService(store);
    const save = store.saveBackgroundStatus.bind(store);
    const slow = gate();
    let heartbeats = 0;
    vi.spyOn(store, 'saveBackgroundStatus').mockImplementation(async patch => {
      if (patch.runnerAt) {
        heartbeats++;
        if (heartbeats === 1) await slow.promise;
      }
      return save(patch);
    });
    const listed = vi.spyOn(store, 'listProviders');
    scheduler({ service: fake.service, store, now: Date.now, log: recordingLog().log }).start();
    await pass(FIRST_TICK_MS + 3 * TICK_EVERY_MS);
    expect(heartbeats).toBe(1);
    expect(listed).not.toHaveBeenCalled();
    slow.open();
    await pass(TICK_EVERY_MS);
    expect(heartbeats).toBe(2);
    expect(listed).toHaveBeenCalled();
  });
});

describe('the runner lock', () => {
  it('lets one of two schedulers on one store run; one that loses the lock starts nothing new; the other takes over after stop', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveProvider(record('a'));
    const first = fakeService(store);
    const second = fakeService(store);
    const leader = scheduler({ service: first.service, store, now: Date.now, log: recordingLog().log });
    leader.start();
    scheduler({ service: second.service, store, now: Date.now, log: recordingLog().log }).start();
    await pass(FIRST_TICK_MS);
    expect(first.calls.sync).toEqual(['a']);
    expect(second.calls.sync).toEqual([]);
    expect((await store.readBackgroundStatus()).runnerAt).toBe(iso(T + FIRST_TICK_MS));

    // The leader stops: the other runs from its next tick.
    await store.saveProvider(record('b'));
    await leader.stop();
    await pass(TICK_EVERY_MS);
    expect(second.calls.sync).toEqual(['b']);
    expect(first.calls.sync).toEqual(['a']);
  });

  it('starts nothing new once the lock is found lost, and takes it again on a later tick', async () => {
    const store = new MemoryUpstreamStore();
    const fake = fakeService(store);
    const { log, lines } = recordingLog();
    scheduler({ service: fake.service, store, now: Date.now, log }).start();
    await pass(FIRST_TICK_MS);
    await store.saveProvider(record('late'));
    store.loseRunnerLock();
    await pass(TICK_EVERY_MS - FIRST_TICK_MS);
    expect(fake.calls.sync).toEqual([]);
    expect(lines.filter(line => line.level === 'warn').map(line => line.fields)).toEqual([{ job: 'runner', outcome: 'taken' }, { job: 'runner', outcome: 'lost' }]);
    await pass(TICK_EVERY_MS);
    expect(fake.calls.sync).toEqual(['late']);
  });
});

describe('failures', () => {
  it('logs a storage failure once through logStorageFailure, and the next tick runs', async () => {
    // A time of its own: logStorageFailure keeps one line per scope every 5 seconds.
    vi.setSystemTime(T + 400 * DAY);
    const store = new MemoryUpstreamStore();
    await store.saveProvider(record('a'));
    const fake = fakeService(store);
    const save = store.saveBackgroundStatus.bind(store);
    let fail = true;
    vi.spyOn(store, 'saveBackgroundStatus').mockImplementation(async patch => {
      if (fail) { fail = false; throw new UpstreamsError(503, 'UPSTREAMS_STORAGE_UNAVAILABLE', 'The provider dashboard’s storage is unavailable. Try again shortly.'); }
      return save(patch);
    });
    const errors = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    scheduler({ service: fake.service, store, now: Date.now, log: recordingLog().log }).start();
    await pass(FIRST_TICK_MS);
    expect(fake.calls.sync).toEqual([]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0]![0]).toMatchObject({ scope: 'upstreams-background', failure: { name: 'UpstreamsError' } });
    await pass(TICK_EVERY_MS);
    expect(fake.calls.sync).toEqual(['a']);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('logs a failed job with allowlisted fields only, and ignores a provider that is gone', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveProvider(record('a'));
    await store.saveProvider(record('b'));
    const fake = fakeService(store);
    fake.spies.syncScheduled.mockImplementation(async (id: string) => {
      if (id === 'a') throw new UpstreamsError(404, 'UPSTREAM_NOT_FOUND', 'This provider no longer exists.');
      throw new UpstreamsError(502, 'PANEL_UNREACHABLE', 'https://b.example said: secret reply');
    });
    const { log, lines } = recordingLog();
    scheduler({ service: fake.service, store, now: Date.now, log }).start();
    await pass(FIRST_TICK_MS);
    const warned = lines.filter(line => line.level === 'warn' && line.fields.job === 'sync');
    expect(warned.map(line => line.fields)).toEqual([{ job: 'sync', upstreamId: 'b', outcome: 'error', status: 502, errorCode: 'PANEL_UNREACHABLE' }]);
    expect(JSON.stringify(lines)).not.toContain('secret reply');
  });
});

describe('reading your Sub2API in the background', () => {
  it('reads every minute, waits 10 minutes after the key is refused, and keeps how it went for the pages', async () => {
    const store = new MemoryUpstreamStore();
    const reader = scriptedReader([ok, failed('unreachable', 504), failed('unreachable', 504), failed('key_refused', 401), ok]);
    const { log, lines } = recordingLog();
    scheduler({ service: fakeService(store).service, store, now: Date.now, reader: reader.make, log }).start();
    const at = (seconds: number) => T + seconds * 1_000;

    await pass(FIRST_TICK_MS);
    expect((await store.readBackgroundStatus()).own).toMatchObject({ lastOkAt: iso(at(30)), failingSince: null, failure: null });
    await pass(4 * MINUTE - FIRST_TICK_MS);
    // At 30 s; not at 60 s (only 30 s later); then at 2, 3 and 4 minutes.
    expect(reader.asked).toEqual([at(30), at(120), at(180), at(240)]);
    const failing = await store.readBackgroundStatus();
    expect(failing.own).toMatchObject({ lastOkAt: iso(at(30)), failingSince: iso(at(120)), failure: { kind: 'key_refused', status: 401 } });
    expect(failing.runnerAt).toBe(iso(at(240)));

    await pass(10 * MINUTE);
    expect(reader.asked).toEqual([at(30), at(120), at(180), at(240), at(840)]);
    expect((await store.readBackgroundStatus()).own).toMatchObject({ lastOkAt: iso(at(840)), failingSince: null, failure: null });
    // A warning only when it changes: failing, then failing for another reason, then working again.
    expect(lines.filter(line => line.level === 'warn' && line.fields.job === 'own').map(line => line.fields.outcome)).toEqual(['unreachable', 'key_refused', 'ok']);
    expect(lines.find(line => line.level === 'info')!.fields).toEqual({ job: 'runner', syncs: true, own: true });
  });

  it('keeps when reading started failing across a new runner', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveBackgroundStatus({ own: { lastOkAt: iso(T - HOUR), failingSince: iso(T - 30 * MINUTE), failure: { kind: 'unreachable', status: 503 }, opsRefused: { requestErrors: null, upstreamErrors: null } } });
    const reader = scriptedReader([failed('unreachable', 503)]);
    scheduler({ service: fakeService(store).service, store, now: Date.now, reader: reader.make, log: recordingLog().log }).start();
    await pass(FIRST_TICK_MS);
    expect((await store.readBackgroundStatus()).own).toMatchObject({ lastOkAt: iso(T - HOUR), failingSince: iso(T - 30 * MINUTE) });
  });
});

describe('the clean-up', () => {
  it('runs 10 minutes after this server became the runner, prunes what it should, and is not run again by a new scheduler', async () => {
    const store = new MemoryUpstreamStore();
    const service = new UpstreamService(store, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0), { now: Date.now });
    await store.saveProvider(record('p', { credentialsRejected: true }));
    const error = (id: string, at: number): ProviderErrorLog => ({ id, upstreamId: 'p', at: iso(at), group: 'g', model: 'm', status: 429, type: 'rate_limit', message: 'Slow down' });
    await store.mergeLogs('p', 'error', [error('new', T - DAY), error('old', T - 9 * DAY)]);
    const own = vi.spyOn(store, 'pruneOwnTraffic');
    const changes = vi.spyOn(store, 'prunePriceChanges');
    const spend = vi.spyOn(store, 'pruneSpend');
    const tickets = vi.spyOn(store, 'pruneConnectTickets');
    const ingest = vi.spyOn(store, 'ingestOwnTraffic');

    const made = scheduler({ service, store, now: Date.now, log: recordingLog().log });
    made.start();
    // Ticks come at 30 s and then every whole minute: the first after 10 minutes as the runner is at 11 minutes.
    await pass(FIRST_TICK_MS + FIRST_RETENTION_AFTER_MS);
    expect(own).not.toHaveBeenCalled();
    await pass(30_000);
    const at = Date.now();
    expect(own).toHaveBeenCalledWith(at);
    expect(ingest).not.toHaveBeenCalled();
    expect(changes).toHaveBeenCalledWith(iso(at - PRICE_CHANGES_KEEP_MS));
    expect(spend).toHaveBeenCalledWith(iso(at - SETTLED_SPEND_KEEP_MS).slice(0, 10));
    expect(tickets).toHaveBeenCalledWith(iso(at - KEEP_AFTER_EXPIRY_MS));
    expect((await store.readLogs('p', 'error')).map(log => log.id)).toEqual(['new']);
    expect((await store.readBackgroundStatus()).lastRetentionAt).toBe(iso(at));

    // A new scheduler (a restart) keeps to every 6 hours.
    await made.stop();
    scheduler({ service, store, now: Date.now, log: recordingLog().log }).start();
    await pass(HOUR);
    expect(own).toHaveBeenCalledTimes(1);
  });

  it('goes on with the other steps when one fails', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveProvider(record('p', { lastSync: synced(T) }));
    const fake = fakeService(store);
    vi.spyOn(store, 'pruneOwnTraffic').mockRejectedValue(new Error('broken'));
    const tickets = vi.spyOn(store, 'pruneConnectTickets');
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    scheduler({ service: fake.service, store, now: Date.now, log: recordingLog().log }).start();
    await pass(FIRST_TICK_MS + FIRST_RETENTION_AFTER_MS + 30_000);
    expect(fake.calls.tidy).toEqual(['p']);
    expect(tickets).toHaveBeenCalledTimes(1);
    expect((await store.readBackgroundStatus()).lastRetentionAt).not.toBeNull();
  });
});

describe('what the reviewers found', () => {
  const target = logger as unknown as Record<symbol, unknown>;
  const originalStream = target[pino.symbols.streamSym];
  const originalLevel = logger.level;
  afterEach(() => {
    target[pino.symbols.streamSym] = originalStream;
    logger.level = originalLevel;
  });
  /** Every line the BFF's own logger writes from now on (a destination spy). */
  function captureLogs() {
    const lines: string[] = [];
    target[pino.symbols.streamSym] = { write: (line: string) => { lines.push(line); } };
    logger.level = 'debug';
    return lines;
  }
  const opsRead = { requestErrors: null, upstreamErrors: null };

  it('logs a failed job\'s code through the BFF\'s logger as errorCode, which it does not redact', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveProvider(record('b'));
    const fake = fakeService(store);
    fake.spies.syncScheduled.mockRejectedValue(new UpstreamsError(409, 'PROVIDER_BUSY', 'https://b.example is busy right now'));
    const lines = captureLogs();
    scheduler({ service: fake.service, store, now: Date.now }).start();
    await pass(FIRST_TICK_MS);
    const failedLine = lines.map(line => JSON.parse(line) as Record<string, unknown>).find(line => line.msg === 'Background job failed');
    expect(failedLine).toMatchObject({ scope: 'upstreams-background', job: 'sync', upstreamId: 'b', outcome: 'error', status: 409, errorCode: 'PROVIDER_BUSY' });
    expect(lines.join('')).not.toContain('[REDACTED]');
    expect(lines.join('')).not.toContain('busy right now');
  });

  it('never writes back a price change the clean-up pruned, though the kept sync points still show it', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveProvider(record('p'));
    // g went 1 → 2 about 398 days ago and 2 → 3 ten days ago; the points showing both are still kept.
    await store.saveSyncPoint('p', { at: iso(T - 400 * DAY), lastSeenAt: iso(T - 399 * DAY), multipliers: { g: 1 }, base: {} });
    await store.saveSyncPoint('p', { at: iso(T - 398 * DAY), lastSeenAt: iso(T - 11 * DAY), multipliers: { g: 2 }, base: {} });
    // Found when it was young enough to keep.
    await recordPriceChanges(store, 'p', [], iso(T - 390 * DAY));
    expect((await store.listPriceChanges('p')).map(change => change.at)).toEqual([iso(T - 398 * DAY)]);

    await store.saveSyncPoint('p', { at: iso(T - 10 * DAY), lastSeenAt: iso(T), multipliers: { g: 3 }, base: {} });
    expect(await store.prunePriceChanges(iso(T - PRICE_CHANGES_KEEP_MS))).toBe(1);
    // The next syncs keep the new change and leave the pruned one out.
    await recordPriceChanges(store, 'p', [], iso(T));
    await recordPriceChanges(store, 'p', [], iso(T + MINUTE));
    expect((await store.listPriceChanges('p')).map(change => change.at)).toEqual([iso(T - 10 * DAY)]);
    expect(await store.prunePriceChanges(iso(T - PRICE_CHANGES_KEEP_MS))).toBe(0);
  });

  it('takes the stored status of your Sub2API on becoming the runner again, not the one it kept from before', async () => {
    const store = new MemoryUpstreamStore();
    const failing = scriptedReader([failed('unreachable', 504)]);
    scheduler({ service: fakeService(store).service, store, now: Date.now, reader: failing.make, log: recordingLog().log }).start();
    await pass(FIRST_TICK_MS);
    expect((await store.readBackgroundStatus()).own).toMatchObject({ failingSince: iso(T + 30_000), failure: { kind: 'unreachable' } });

    // This server loses the lock; another one runs and reads fine, then stops.
    store.loseRunnerLock();
    const other = scheduler({ service: fakeService(store).service, store, now: Date.now, reader: scriptedReader([ok]).make, log: recordingLog().log });
    other.start();
    await pass(TICK_EVERY_MS - FIRST_TICK_MS);
    expect((await store.readBackgroundStatus()).own).toMatchObject({ lastOkAt: iso(T + MINUTE), failingSince: null, failure: null });
    await other.stop();

    // The first one takes the lock back: its heartbeat keeps the stored status, and its next failure starts a new "since".
    await pass(TICK_EVERY_MS);
    expect(failing.asked).toEqual([T + 30_000, T + 2 * MINUTE]);
    expect((await store.readBackgroundStatus()).own).toMatchObject({ lastOkAt: iso(T + MINUTE), failingSince: iso(T + 2 * MINUTE), failure: { kind: 'unreachable' } });
  });

  it('says so when the server running background work has no admin key, rather than showing an old status as fine', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveBackgroundStatus({ own: { lastOkAt: iso(T - HOUR), failingSince: null, failure: null, opsRefused: opsRead } });
    const keyless = scheduler({ service: fakeService(store).service, store, now: Date.now, log: recordingLog().log });
    keyless.start();
    await pass(FIRST_TICK_MS);
    const status = await store.readBackgroundStatus();
    expect(status.readsOwn).toBe(false);
    expect(status.own.lastOkAt).toBe(iso(T - HOUR));
    // A server with the key shows it failing, with the reason; one without the key shows it off, as before.
    expect(ownBackground(status, { own: true, now: Date.now(), startedAt: T })).toMatchObject({
      stalled: false, own: 'failing', lastReadAt: iso(T - HOUR), failingSince: null,
      message: 'The server running background work has no SUB2API_ADMIN_API_KEY, so it does not read your Sub2API.',
    });
    expect(ownBackground(status, { own: false, now: Date.now(), startedAt: T }).own).toBe('off');

    // A runner with the key starts afresh: its first failure is dated from its own read, not from the old status.
    await keyless.stop();
    scheduler({ service: fakeService(store).service, store, now: Date.now, reader: scriptedReader([failed('unreachable', 504)]).make, log: recordingLog().log }).start();
    await pass(FIRST_TICK_MS);
    const next = await store.readBackgroundStatus();
    expect(next.readsOwn).toBe(true);
    expect(next.own).toMatchObject({ lastOkAt: null, failingSince: iso(T + 60_000), failure: { kind: 'unreachable' } });
    expect(ownBackground(next, { own: true, now: Date.now(), startedAt: T })).toMatchObject({ own: 'failing', failingSince: iso(T + 60_000) });
  });
});
