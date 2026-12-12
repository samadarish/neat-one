import { describe, expect, it, vi } from 'vitest';
import type { ProviderErrorLog, RouteTestResult, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { DemoOwnGateway } from '../apps/bff/src/upstreams/own-gateway';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import type { RouteProber } from '../apps/bff/src/upstreams/latency';
import { BACKGROUND_STATUS_MAX_AGE_MS, OwnService, backgroundFailureText, opsRefusedText, ownBackground } from '../apps/bff/src/upstreams/own';
import {
  FIND_MODELS_EVERY_MS, FIND_MODELS_RETRY_MS, PAID_ROUTE_RESULT_KEEP_MS, ROUTES_EVERY_MS, STALLED_AFTER_MS, SYNC_EVERY_MS, SYNC_JITTER_MS,
  jitter, nextDailyFindDue, nextRouteTestDue, nextSyncDue, syncSkipReason,
} from '../apps/bff/src/upstreams/schedule';
import { TEST_LOG_BOUNDS, UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, emptyBackgroundStatus, type BackgroundStatus, type UpstreamRecord } from '../apps/bff/src/upstreams/store';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';

// Stage 4, track C: the due-time rules (schedule.ts), the service's background calls (service.ts), and what your
// Sub2API's page says of background reading (own.ts). Nothing here starts a timer or contacts anything.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T = Date.UTC(2026, 11, 6, 12);
const iso = (time: number) => new Date(time).toISOString();

const record = (extra: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'p', name: 'P', platform: 'sub2api', baseUrl: 'https://p.example', website: '', icon: null, iconCheckedAt: null,
  routes: [], routeTests: [], preferredRoute: null, errorLogRead: false, auth: { method: 'password', login: 'ops@example.com' },
  funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [] }, notes: '', createdAt: iso(T - 30 * DAY),
  lastSync: { status: 'never', at: null, message: null, dataFrom: null }, credentialsRejected: false, ...extra,
});
const routeTest = (url: string, testedAt: number, mode: RouteTestResult['mode'] = 'quick'): RouteTestResult => ({
  url, testedAt: iso(testedAt), mode, samples: mode === 'quick' ? 5 : 3, ok: mode === 'quick' ? 5 : 3, medianMs: 120, minMs: 100, maxMs: 140, status: 'ok', error: null,
});
const notConnected = { method: 'browser_session', account: null, connectedAt: null, state: 'needs_connect', reason: null } as const;
const connected = { method: 'browser_session', account: 'ops@example.com', connectedAt: iso(T - DAY), state: 'connected', reason: null } as const;

/** Opens when `open()` is called. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

/** The sample panels, counting every read of a panel; `hold` keeps a read waiting. */
class CountingTransport extends FixtureTransport {
  readonly reads: string[] = [];
  hold?: Promise<void>;
  constructor() { super(() => 0); }
  override async readAll(...args: Parameters<FixtureTransport['readAll']>): ReturnType<FixtureTransport['readAll']> {
    this.reads.push(args[0].record.id);
    if (this.hold) await this.hold;
    return super.readAll(...args);
  }
}

/** The sample providers with their fortnight of syncs (made with a transport of their own, so `reads` starts empty). */
async function seeded(options: { background?: boolean; prober?: RouteProber; clock?: () => number } = {}) {
  const store = new MemoryUpstreamStore();
  const transport = new CountingTransport();
  const service = new UpstreamService(store, transport, new FixtureIconFetcher(() => 0), options.prober ?? new FixtureRouteProber(0), {
    ...(options.background ? { background: true } : {}), ...(options.clock ? { now: options.clock } : {}),
  });
  await service.seed(Date.now());
  return { store, transport, service };
}

describe('when background work is due (schedule.ts)', () => {
  it('shifts each provider by a stable amount under 3 minutes', () => {
    const ids = Array.from({ length: 500 }, (_, index) => `provider-${index}-${index * 7919}`);
    const shifts = ids.map(jitter);
    expect(shifts.every(shift => Number.isInteger(shift) && shift >= 0 && shift < SYNC_JITTER_MS)).toBe(true);
    expect(ids.map(jitter)).toEqual(shifts);
    // Spread out, not bunched: providers synced together drift apart.
    expect(new Set(shifts.map(shift => Math.floor(shift / 10_000))).size).toBeGreaterThan(12);
  });

  it('syncs a provider never synced at once, and otherwise 30 minutes (plus its shift) after its last sync, ok or failed', () => {
    expect(nextSyncDue(record(), T)).toBe(T);
    const at = T - 10 * MINUTE;
    for (const status of ['ok', 'error'] as const) {
      expect(nextSyncDue(record({ lastSync: { status, at: iso(at), message: null, dataFrom: null } }), T)).toBe(at + SYNC_EVERY_MS + jitter('p'));
    }
    // Overdue is in the past.
    expect(nextSyncDue(record({ lastSync: { status: 'ok', at: iso(T - 2 * HOUR), message: null, dataFrom: null } }), T)).toBeLessThan(T);
  });

  it('skips a refused sign-in and a browser sign-in that is not connected', () => {
    expect(syncSkipReason(record())).toBeNull();
    expect(syncSkipReason(record({ credentialsRejected: true }))).toBe('rejected');
    expect(syncSkipReason(record({ auth: notConnected }))).toBe('needs_connect');
    expect(syncSkipReason(record({ auth: connected }))).toBeNull();
    expect(nextSyncDue(record({ credentialsRejected: true }), T)).toBeNull();
    expect(nextSyncDue(record({ auth: notConnected }), T)).toBeNull();
    expect(nextSyncDue(record({ auth: connected }), T)).toBe(T);
  });

  it('tests addresses every 6 hours, an untested one at once, and never replaces a paid result younger than 7 days', () => {
    const urls = ['https://p.example', 'https://cf.p.example'];
    expect(nextRouteTestDue(record(), urls, T)).toBe(T);
    const tested = T - 2 * HOUR;
    expect(nextRouteTestDue(record({ routeTests: urls.map(url => routeTest(url, tested)) }), urls, T)).toBe(tested + ROUTES_EVERY_MS);
    // An address added since the last test makes it due now; a test of an address that is gone does not count.
    expect(nextRouteTestDue(record({ routeTests: [routeTest(urls[0]!, tested)] }), urls, T)).toBe(T);
    expect(nextRouteTestDue(record({ routeTests: [routeTest(urls[0]!, tested), routeTest('https://old.p.example', T - MINUTE)] }), [urls[0]!], T)).toBe(tested + ROUTES_EVERY_MS);
    // A paid model result: kept for 7 days, even when an address was added since.
    const paid = T - 2 * DAY;
    expect(nextRouteTestDue(record({ routeTests: urls.map(url => routeTest(url, paid, 'model')) }), urls, T)).toBe(paid + PAID_ROUTE_RESULT_KEEP_MS);
    expect(nextRouteTestDue(record({ routeTests: [routeTest(urls[0]!, paid, 'model')] }), urls, T)).toBe(paid + PAID_ROUTE_RESULT_KEEP_MS);
    // Once older than that, the next quick test is long due.
    const old = T - 8 * DAY;
    expect(nextRouteTestDue(record({ routeTests: urls.map(url => routeTest(url, old, 'model')) }), urls, T)).toBe(old + ROUTES_EVERY_MS);
  });
});

describe('background syncs (service.ts)', () => {
  it('syncs as Sync now does without showing it as syncing, and a Sync now meanwhile joins it: one read of the panel', async () => {
    const { service, transport, store } = await seeded();
    const hold = gate();
    transport.hold = hold.promise;
    const running = service.syncScheduled('harbor-relay');
    await vi.waitFor(() => expect(transport.reads).toEqual(['harbor-relay']));
    expect((await service.list()).find(item => item.id === 'harbor-relay')!.syncing).toBe(false);
    expect(await service.syncScheduled('harbor-relay')).toBe('skipped');
    // Right after Connect: nothing more starts.
    service.syncAfterConnect('harbor-relay');
    const manual = service.sync('harbor-relay');
    hold.open();
    expect(await running).toBe('ok');
    const detail = await manual;
    expect(detail.upstream).toMatchObject({ id: 'harbor-relay', syncing: false, lastSync: { status: 'ok' } });
    expect(transport.reads).toEqual(['harbor-relay']);
    expect((await store.getProvider('harbor-relay'))!.lastSync.status).toBe('ok');
  });

  it('skips a provider while a Sync now of it runs, and a Sync now still answers 409 to a second one', async () => {
    const { service, transport } = await seeded();
    const hold = gate();
    transport.hold = hold.promise;
    const manual = service.sync('lumen-api');
    expect(await service.syncScheduled('lumen-api')).toBe('skipped');
    await expect(service.sync('lumen-api')).rejects.toMatchObject({ status: 409, code: 'SYNC_RUNNING' });
    hold.open();
    await manual;
    expect(transport.reads).toEqual(['lumen-api']);
  });

  it('never reads a panel whose sign-in was refused or that needs Connect, and leaves their state as it was', async () => {
    const { service, transport, store } = await seeded();
    const rejected = await store.getProvider('pine-proxy');
    expect(rejected!.credentialsRejected).toBe(true);
    expect(await service.syncScheduled('pine-proxy')).toBe('skipped');
    expect(await store.getProvider('pine-proxy')).toEqual(rejected);

    await store.saveProvider(record({ id: 'connect-me', auth: notConnected, lastSync: { status: 'error', at: iso(T - DAY), message: 'Connect it.', dataFrom: null } }));
    const waiting = await store.getProvider('connect-me');
    expect(await service.syncScheduled('connect-me')).toBe('skipped');
    expect(await store.getProvider('connect-me')).toEqual(waiting);

    expect(await service.syncScheduled('gone')).toBe('skipped');
    expect(transport.reads).toEqual([]);
  });

  it('records a failed sync on the provider and answers failed; a provider removed meanwhile is skipped', async () => {
    const { service, transport, store } = await seeded();
    const cobalt = (await store.getProvider('cobalt-hub'))!;
    await store.saveProvider({ ...cobalt, baseUrl: 'https://fail.cobalt-hub.example' });
    expect(await service.syncScheduled('cobalt-hub')).toBe('failed');
    expect(await store.getProvider('cobalt-hub')).toMatchObject({ lastSync: { status: 'error' }, credentialsRejected: false });

    const hold = gate();
    transport.hold = hold.promise;
    const running = service.syncScheduled('orbit-gate');
    await vi.waitFor(() => expect(transport.reads).toContain('orbit-gate'));
    await service.remove('orbit-gate');
    hold.open();
    expect(await running).toBe('skipped');
  });

  it('says when the next background sync and address test are due only while background work is on', async () => {
    const off = await seeded();
    for (const view of await off.service.list()) {
      expect(view).not.toHaveProperty('nextSyncAt');
      expect(view.route).not.toHaveProperty('nextTestAt');
    }
    const clock = Date.now();
    const on = await seeded({ background: true, clock: () => clock });
    const views = await on.service.list();
    for (const view of views) {
      const kept = (await on.store.getProvider(view.id))!;
      const due = nextSyncDue(kept, clock);
      expect(view.nextSyncAt, view.id).toBe(due === null ? null : iso(due));
      expect(view.route.nextTestAt, view.id).toBe(iso(nextRouteTestDue(kept, view.routes.map(route => route.url), clock)));
    }
    const harbor = (await on.store.getProvider('harbor-relay'))!;
    expect(views.find(view => view.id === 'harbor-relay')!.nextSyncAt).toBe(iso(Date.parse(harbor.lastSync.at!) + SYNC_EVERY_MS + jitter('harbor-relay')));
    expect(views.find(view => view.id === 'pine-proxy')!.nextSyncAt).toBeNull();
    // The detail page says the same.
    expect((await on.service.detail('pine-proxy')).upstream.nextSyncAt).toBeNull();
  });
});

describe('background address tests (service.ts)', () => {
  const quickProber = () => {
    const modes: string[] = [];
    let hold: Promise<void> | undefined;
    const prober: RouteProber = { ping: async (_url, mode) => { modes.push(mode); if (hold) await hold; return { ok: true, ms: 120 }; } };
    return { prober, modes, holdWith: (promise: Promise<void> | undefined) => { hold = promise; } };
  };

  it('times every address with the free quick test only when due, and never replaces a paid result younger than 7 days', async () => {
    let clock = Date.now();
    const { prober, modes } = quickProber();
    const { service, store } = await seeded({ prober, clock: () => clock });
    // The sample tested Harbor's addresses 3 hours ago: due in 3 more.
    expect(await service.testRoutesScheduled('harbor-relay')).toBe('skipped');
    expect(modes).toEqual([]);
    clock += 3 * HOUR + MINUTE;
    expect(await service.testRoutesScheduled('harbor-relay')).toBe('ok');
    const tested = (await store.getProvider('harbor-relay'))!.routeTests;
    expect(tested.length).toBeGreaterThan(0);
    expect(tested.every(test => test.mode === 'quick' && test.testedAt === iso(clock))).toBe(true);
    expect(new Set(modes)).toEqual(new Set(['quick']));
    // Not due again for 6 hours.
    expect(await service.testRoutesScheduled('harbor-relay')).toBe('skipped');
    clock += ROUTES_EVERY_MS;
    expect(await service.testRoutesScheduled('harbor-relay')).toBe('ok');

    // A paid model result of 2 days ago stays, even with a new address added since.
    const lumen = (await store.getProvider('lumen-api'))!;
    const urls = ['https://lumenapi.example', ...lumen.routes.map(route => route.url)];
    const paid = urls.map(url => routeTest(url, clock - 2 * DAY, 'model'));
    await store.saveProvider({ ...lumen, routeTests: paid, routes: [...lumen.routes, { url: 'https://new.lumenapi.example', label: 'new' }] });
    const asked = modes.length;
    expect(await service.testRoutesScheduled('lumen-api')).toBe('skipped');
    expect((await store.getProvider('lumen-api'))!.routeTests).toEqual(paid);
    expect(modes).toHaveLength(asked);
    // Once 7 days old, the quick test runs again.
    clock += 6 * DAY;
    expect(await service.testRoutesScheduled('lumen-api')).toBe('ok');
    expect((await store.getProvider('lumen-api'))!.routeTests.every(test => test.mode === 'quick')).toBe(true);
    expect(new Set(modes)).toEqual(new Set(['quick']));

    expect(await service.testRoutesScheduled('gone')).toBe('skipped');
  });

  it('keeps a paid result saved while it ran, and is skipped while another test of the provider runs', async () => {
    const clock = Date.now();
    const { prober, holdWith } = quickProber();
    const { service, store } = await seeded({ prober, clock: () => clock });
    const hold = gate();
    holdWith(hold.promise);
    const running = service.testRoutesScheduled('orbit-gate');
    expect(await service.testRoutesScheduled('orbit-gate')).toBe('skipped');
    await expect(service.testRoutes('orbit-gate')).rejects.toMatchObject({ status: 409, code: 'ROUTE_TEST_RUNNING' });
    // A model speed test finishes meanwhile.
    const paid = [routeTest('https://orbitgate.example', clock, 'model')];
    await service.edit('orbit-gate', current => { current.routeTests = paid; });
    hold.open();
    expect(await running).toBe('skipped');
    expect((await store.getProvider('orbit-gate'))!.routeTests).toEqual(paid);
  });
});

describe('the clean-up of provider logs (service.ts tidyLogs)', () => {
  const error = (id: string, at: number): ProviderErrorLog => ({ id, upstreamId: 'p', at: iso(at), group: 'g', model: 'm', status: 429, type: 'rate_limit', message: 'Slow down' });
  const test = (id: string, at: number, model = 'm'): UsageLog => ({ id, upstreamId: 'p', at: iso(at), group: 'g', model, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0.001, test: true } as UsageLog);

  it('drops error logs older than 8 days and keeps test logs within their bounds, the last 8 days always', async () => {
    const store = new MemoryUpstreamStore();
    const service = new UpstreamService(store);
    await store.saveProvider(record());
    await store.mergeLogs('p', 'error', [error('e1', T - DAY), error('e2', T - 7.9 * DAY), error('e3', T - 8.1 * DAY), error('e4', T - 30 * DAY)]);
    const recent = Array.from({ length: 30 }, (_, index) => test(`r${index}`, T - (index + 1) * 0.25 * DAY));
    const old = Array.from({ length: 5_030 }, (_, index) => test(`o${index}`, T - 10 * DAY - index * MINUTE));
    await store.mergeLogs('p', 'test', [...recent, ...old, test('other', T - 60 * DAY, 'other-model')]);

    await service.tidyLogs('p', T);
    expect((await store.readLogs('p', 'error')).map(log => log.id).sort()).toEqual(['e1', 'e2']);
    const kept = new Set((await store.readLogs('p', 'test', { limit: Number.MAX_SAFE_INTEGER })).map(log => log.id));
    expect(kept.size).toBe(TEST_LOG_BOUNDS.newest + 1);
    expect(recent.every(log => kept.has(log.id))).toBe(true);
    // The newest of the older ones stay, the oldest go; another model keeps its newest.
    expect(kept.has('o0')).toBe(true);
    expect(kept.has('o5029')).toBe(false);
    expect(kept.has('other')).toBe(true);
    // The record is not saved, and a provider that is gone is skipped.
    expect(await store.getProvider('p')).toEqual(record());
    await expect(service.tidyLogs('gone', T)).resolves.toBeUndefined();
  });
});

describe('what your Sub2API’s page says of background reading (own.ts)', () => {
  const status = (own: Partial<BackgroundStatus['own']> = {}, extra: Partial<BackgroundStatus> = {}): BackgroundStatus => {
    const empty = emptyBackgroundStatus();
    return { ...empty, runnerAt: iso(T - MINUTE), ...extra, own: { ...empty.own, ...own } };
  };
  const view = (value: BackgroundStatus, options: Partial<{ own: boolean; now: number; startedAt: number }> = {}) => ownBackground(value, { own: true, now: T, startedAt: T - HOUR, ...options });

  it('reads ok, failing with a reason, or off without a key', () => {
    expect(view(status({ lastOkAt: iso(T - MINUTE) }))).toEqual({ stalled: false, runnerAt: iso(T - MINUTE), own: 'ok', lastReadAt: iso(T - MINUTE), failingSince: null, message: null, opsMessage: null });
    expect(view(status({ lastOkAt: iso(T - HOUR), failingSince: iso(T - 20 * MINUTE), failure: { kind: 'key_refused', status: 401 } }))).toEqual({
      stalled: false, runnerAt: iso(T - MINUTE), own: 'failing', lastReadAt: iso(T - HOUR), failingSince: iso(T - 20 * MINUTE), message: 'Your Sub2API refused the key (401).', opsMessage: null,
    });
    expect(view(status({ failure: { kind: 'unreachable', status: 504 } }), { own: false })).toEqual({ stalled: false, runnerAt: iso(T - MINUTE), own: 'off', lastReadAt: null, failingSince: null, message: null, opsMessage: null });
  });

  it('words every kind of failure plainly, never with more than its status', () => {
    expect(backgroundFailureText({ kind: 'key_refused', status: 401 })).toBe('Your Sub2API refused the key (401).');
    expect(backgroundFailureText({ kind: 'key_not_allowed', status: 403 })).toBe('The key is not allowed to read requests (403).');
    expect(backgroundFailureText({ kind: 'key_not_allowed', status: 404 })).toBe('The key is not allowed to read requests (404).');
    expect(backgroundFailureText({ kind: 'compliance', status: 423 })).toBe('Sub2API wants the key’s admin to accept its compliance notice.');
    expect(backgroundFailureText({ kind: 'unreachable', status: 504 })).toBe('Your Sub2API did not answer (504).');
    expect(backgroundFailureText({ kind: 'unreachable', status: null })).toBe('Your Sub2API did not answer.');
    expect(backgroundFailureText({ kind: 'unreachable', status: 500 })).toBe('Your Sub2API answered with an error (500).');
    expect(backgroundFailureText({ kind: 'storage', status: null })).toBe('The dashboard’s storage is unavailable.');
  });

  it('says which failure list the key could not read, and nothing while reading fails', () => {
    expect(opsRefusedText({ requestErrors: null, upstreamErrors: null })).toBeNull();
    expect(opsRefusedText({ requestErrors: 403, upstreamErrors: null })).toBe('The key could not read failed requests (403): ops monitoring may be off, or the key is not allowed to read them.');
    expect(opsRefusedText({ requestErrors: 403, upstreamErrors: 403 })).toBe('The key could not read failed requests or provider failures (403): ops monitoring may be off, or the key is not allowed to read them.');
    expect(opsRefusedText({ requestErrors: null, upstreamErrors: 502 })).toBe('The key could not read provider failures (502): your Sub2API did not give them this time, so they are read again next time.');
    const refused = { requestErrors: 403, upstreamErrors: null };
    expect(view(status({ opsRefused: refused })).opsMessage).toMatch(/^The key could not read failed requests \(403\)/);
    expect(view(status({ opsRefused: refused, failure: { kind: 'unreachable', status: null } })).opsMessage).toBeNull();
  });

  it('counts background work as stalled only once this server has run 5 minutes without a heartbeat for 5 minutes', () => {
    const none = status({}, { runnerAt: null });
    expect(view(none, { startedAt: T - MINUTE }).stalled).toBe(false);
    expect(view(none, { startedAt: T - STALLED_AFTER_MS }).stalled).toBe(true);
    expect(view(status({}, { runnerAt: iso(T - 6 * MINUTE) })).stalled).toBe(true);
    expect(view(status({}, { runnerAt: iso(T - 4 * MINUTE) })).stalled).toBe(false);
  });

  it('adds it to your Sub2API’s page only while background work is on, read from the store at most every 30 seconds', async () => {
    const store = new MemoryUpstreamStore();
    const service = new UpstreamService(store, new FixtureTransport(() => 0));
    const sample = new DemoOwnGateway();
    let clock = T;
    const off = new OwnService(service, () => 0, { gateway: () => sample, demo: true, now: () => clock });
    expect(await off.platform()).not.toHaveProperty('background');

    await store.saveBackgroundStatus({ runnerAt: iso(T - MINUTE), own: { lastOkAt: iso(T - MINUTE), failingSince: null, failure: null, opsRefused: { requestErrors: null, upstreamErrors: null } } });
    const on = new OwnService(service, () => 0, { gateway: () => sample, demo: true, now: () => clock, background: { own: true } });
    expect((await on.platform()).background).toMatchObject({ own: 'ok', lastReadAt: iso(T - MINUTE), stalled: false });
    await store.saveBackgroundStatus({ own: { lastOkAt: iso(T - MINUTE), failingSince: iso(T), failure: { kind: 'compliance', status: 423 }, opsRefused: { requestErrors: null, upstreamErrors: null } } });
    clock += BACKGROUND_STATUS_MAX_AGE_MS - 1;
    expect((await on.platform()).background!.own).toBe('ok');
    clock += 1;
    expect((await on.platform()).background).toMatchObject({ own: 'failing', failingSince: iso(T), message: 'Sub2API wants the key’s admin to accept its compliance notice.' });

    // A store that cannot be read leaves it out; the page still works.
    const broken = new OwnService(service, () => 0, { gateway: () => sample, demo: true, now: () => clock, background: { own: true } });
    vi.spyOn(store, 'readBackgroundStatus').mockRejectedValue(new Error('down'));
    expect(await broken.platform()).not.toHaveProperty('background');
  });
});

describe('matching accounts to keys after provider syncs (own.ts matchAfterSync)', () => {
  it('runs once more for syncs that end while it runs, and not at all when the read of your Sub2API is older than 40 minutes', async () => {
    const store = new MemoryUpstreamStore();
    const service = new UpstreamService(store, new FixtureTransport(() => 0));
    let clock = T;
    const own = new OwnService(service, () => 0, { gateway: () => new DemoOwnGateway(), demo: true, now: () => clock });
    const match = () => (own as unknown as { matchAfterSync(): Promise<void> }).matchAfterSync();
    // No read yet: nothing to match with.
    const providers = vi.spyOn(service, 'providers');
    await match();
    expect(providers).not.toHaveBeenCalled();

    await own.refresh(clock, true);
    providers.mockClear();
    await Promise.all(Array.from({ length: 5 }, match));
    expect(providers).toHaveBeenCalledTimes(2);

    providers.mockClear();
    clock += 41 * MINUTE;
    await Promise.all([match(), match()]);
    expect(providers).not.toHaveBeenCalled();
  });
});

describe('the daily model discovery (9 Dec 2026)', () => {
  const synced = { status: 'ok', at: iso(T - HOUR), message: null, dataFrom: iso(T - HOUR) } as const;
  it('is due at once after a first good sync, a day after a search, and 3 hours after one that stopped early', () => {
    expect(nextDailyFindDue(record({ lastSync: synced }), T)).toBe(T);
    expect(nextDailyFindDue(record({ lastSync: synced, dailyFind: { at: iso(T - HOUR), ok: true, groups: 3, found: 2 } }), T)).toBe(T - HOUR + FIND_MODELS_EVERY_MS + jitter('p'));
    expect(nextDailyFindDue(record({ lastSync: synced, dailyFind: { at: iso(T - HOUR), ok: false, groups: 0, found: 0, message: 'Busy.' } }), T)).toBe(T - HOUR + FIND_MODELS_RETRY_MS + jitter('p'));
  });
  it('never for other panels, before a sync read the groups, while the last sync failed, or while the sign-in is refused or needs Connect', () => {
    expect(nextDailyFindDue(record({ platform: 'newapi', lastSync: synced }), T)).toBeNull();
    expect(nextDailyFindDue(record(), T)).toBeNull();
    expect(nextDailyFindDue(record({ lastSync: { ...synced, status: 'error', at: iso(T), message: 'No.' } }), T)).toBeNull();
    expect(nextDailyFindDue(record({ lastSync: synced, credentialsRejected: true }), T)).toBeNull();
    expect(nextDailyFindDue(record({ lastSync: synced, auth: { method: 'browser_session', account: null, connectedAt: null, state: 'needs_connect', reason: null } }), T)).toBeNull();
  });
});
