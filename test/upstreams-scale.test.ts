import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { Pool } from 'pg';
import { PostgresUpstreamStore } from '../apps/bff/src/upstreams/postgres-store';
import { describe, expect, it } from 'vitest';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import type { ChangeService } from '../apps/bff/src/upstreams/changes';
import { OwnService } from '../apps/bff/src/upstreams/own';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type ProviderLogKind, type UpstreamStore } from '../apps/bff/src/upstreams/store';
import { overviewErrors, overviewHealth, overviewMargins, overviewOwn, overviewVerdicts, upstreamsSummary } from '../apps/bff/src/upstreams/summary';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';

/**
 * The Overview with about 300 providers (PLAN 2e, "Cost of computing"). The
 * demo's five providers are synced as usual, then copied 59 times each under
 * new ids and addresses, with everything a sync keeps (read, logs, sync
 * points, price changes), so each copy costs what a real provider would.
 * The Overview's nine reads, and the tabs' counts (summary), are timed
 * together, as the page sends them: once with nothing kept yet, and again
 * with what the first call worked out. Every store call is counted.
 */
const PROVIDERS = 300;
/**
 * Budgets, in ms of wall-clock time. Measured on the owner's laptop (low on
 * memory, other agents running):
 * - 2 Dec 2026, this file alone: the first Overview 1.1 s, a later one 0.5 s;
 *   inside the whole upstreams run (15 files side by side): 2.9 s and 1.8 s;
 *   the final check saw 3.5 s for a later one on a busy machine;
 * - 8 Dec 2026, this file alone, the nine reads: before reading providers
 *   in one go and working each report out once per picture, the first
 *   Overview 0.8 s (1.3 s CPU) and a later one 0.43 s (0.66 s CPU); after,
 *   with the tabs' counts as a tenth read, 0.59 s (1.0 s CPU) and 0.09 s
 *   (0.09 s CPU).
 * Wall-clock time on a busy machine swings several times over, so these
 * budgets only catch something gone badly wrong: 10 s for the first
 * Overview after a start, 6 s for a later one. What holds whatever the
 * machine does: a later Overview uses under 80% of the first one's CPU time
 * (so working everything out on every call fails), and the store calls
 * below.
 */
const BUDGET = { first: 10_000, later: 6_000 };
// Across the ten concurrent reads, PostgreSQL checkouts fell from 1,499 to 180
// initially and from 56 to 7 on repeat. The store counter also sees calls within
// a batch. Keep the repeat budget independent of provider count.
const STORE_CALLS = { perProvider: 0, total: 20 };
// Overview needs one health status per provider. Full histories belong on Health.
const HEALTH_REPLY_BUDGET = 100 * 1024;
// Includes price alerts for the overview, without per-provider detail requests.
const COMPARE_REPLY_BUDGET = 150 * 1024;

async function copyProvider(store: UpstreamStore, from: string, copy: number): Promise<void> {
  const original = (await store.getProvider(from))!;
  const id = `${from}-${copy}`;
  const host = new URL(original.baseUrl).host;
  const record = {
    ...structuredClone(original), id, name: `${original.name} ${copy}`, baseUrl: original.baseUrl.replace(host, `copy-${copy}-${host}`),
    routes: [], routeTests: [], preferredRoute: null, createdAt: new Date(Date.parse(original.createdAt) + copy * 1000).toISOString(),
  };
  await store.saveProvider(record);
  const snapshot = await store.readSnapshot(from);
  if (snapshot) await store.saveSnapshot(id, snapshot);
  for (const kind of ['usage', 'error', 'test'] as ProviderLogKind[]) {
    const logs = await store.readLogs(from, kind, { limit: Number.MAX_SAFE_INTEGER });
    if (logs.length) await store.mergeLogs(id, kind, logs.map(log => ({ ...log, upstreamId: id })));
  }
  for (const point of await store.listSyncPoints(from)) await store.saveSyncPoint(id, point);
  const changes = await store.listPriceChanges(from);
  if (changes.length) await store.savePriceChanges(id, changes.map(change => ({ ...change, upstreamId: id })));
}

/** The store with every call counted by method name. */
function counted(inner: UpstreamStore): { store: UpstreamStore; calls: Record<string, number>; reset(): void } {
  const calls: Record<string, number> = {};
  const store = new Proxy(inner, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls[String(name)] = (calls[String(name)] ?? 0) + 1;
        return (value as (...items: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { store, calls, reset: () => { for (const name of Object.keys(calls)) delete calls[name]; } };
}

describe('the Overview with about 300 providers', () => {
  it('answers within its budget, and much faster once the providers are worked out', async ({ onTestFinished }) => {
    const now = Date.now();
    // Opt in separately: the PostgreSQL fixture makes several thousand writes before timing starts.
    let database: PostgresUpstreamStore | undefined;
    let acquisitions = 0;
    if (process.env.UPSTREAMS_SCALE_POSTGRES === '1') {
      const url = process.env.TEST_UPSTREAMS_DATABASE_URL;
      if (!url) throw new Error('Set TEST_UPSTREAMS_DATABASE_URL to a disposable PostgreSQL database.');
      const schema = 'kr_scale_' + randomUUID().replaceAll('-', '');
      const root = new Pool({ connectionString: url });
      onTestFinished(async () => {
        await database?.close();
        try { await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
        finally { await root.end(); }
      });
      await root.query(`CREATE SCHEMA ${schema}`);
      database = new PostgresUpstreamStore(url, { searchPath: schema });
      database.pool.on('acquire', () => { acquisitions++; });
    }
    const counter = counted(database ?? new MemoryUpstreamStore());
    const store = counter.store;
    const service = new UpstreamService(store, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
    await service.seed(now);
    const originals = (await store.listProviders()).map(record => record.id);
    for (let copy = 1; copy < PROVIDERS / originals.length; copy++) await Promise.all(originals.map(id => copyProvider(store, id, copy)));
    expect(await store.listProviders()).toHaveLength(PROVIDERS);
    const own = new OwnService(service, () => 0);
    await own.refresh(now, true);

    // The change log is empty here: its count is one store read either way.
    const changes = { logSummary: async () => ({ total: 0, unfinished: [] }) } as unknown as ChangeService;
    const reads = {
      upstreams: () => service.list(), margins: async () => overviewMargins(await own.margins()), own: async () => overviewOwn(await own.platform()), compare: () => own.overviewCompare(), changes: () => own.changes(),
      health: async () => overviewHealth(await own.health('24h')), errors: async () => overviewErrors(await own.errors('24h')),
      runway: () => own.runway(), verdicts: async () => overviewVerdicts(await own.verdicts()),
      summary: () => upstreamsSummary({ own, service, changes, live: false }),
    };
    /** All at once, as the page sends them, each reply serialised as the route would. */
    const overview = async () => {
      counter.reset();
      acquisitions = 0;
      const started = performance.now(), cpu = process.cpuUsage();
      const sizes: Record<string, number> = {};
      await Promise.all(Object.entries(reads).map(async ([name, read]) => { sizes[name] = Buffer.byteLength(JSON.stringify(await read())); }));
      const used = process.cpuUsage(cpu);
      return { ms: Math.round(performance.now() - started), cpuMs: Math.round((used.user + used.system) / 1000), sizes, acquisitions, calls: { ...counter.calls } };
    };
    /**
     * Each alone, to see where the time goes. Reports that take a time are
     * given a new one each, so they are worked out again (from the same
     * picture) instead of handed back as kept.
     */
    const each = async () => {
      const times: Record<string, number> = {};
      const fresh: Record<string, () => Promise<unknown>> = {
        ...reads, margins: async () => overviewMargins(await own.margins(new Date(Date.now() + 1))), health: async () => overviewHealth(await own.health('24h', Date.now() + 2)), errors: async () => overviewErrors(await own.errors('24h', Date.now() + 3)),
        runway: () => own.runway(Date.now() + 4), verdicts: async () => overviewVerdicts(await own.verdicts(Date.now() + 5)),
      };
      for (const [name, read] of Object.entries(fresh)) {
        const started = performance.now();
        JSON.stringify(await read());
        times[name] = Math.round(performance.now() - started);
      }
      return times;
    };

    const first = await overview();
    const later = await overview();
    const alone = await each();
    const total = (calls: Record<string, number>) => Object.values(calls).reduce((sum, count) => sum + count, 0);
    // UPSTREAMS_SCALE_REPORT=<file> keeps the measurements, to set the budgets by.
    const report = process.env.UPSTREAMS_SCALE_REPORT;
    if (report) writeFileSync(report, JSON.stringify({
      ...(database ? { poolAcquisitions: { first: first.acquisitions, later: later.acquisitions } } : {}),
      providers: PROVIDERS, firstMs: first.ms, firstCpuMs: first.cpuMs, laterMs: later.ms, laterCpuMs: later.cpuMs, aloneMs: alone,
      replyBytes: later.sizes,
      replyKb: Object.fromEntries(Object.entries(later.sizes).map(([name, size]) => [name, Math.round(size / 1024)])),
      storeCalls: { first: { total: total(first.calls), ...first.calls }, later: { total: total(later.calls), ...later.calls } },
    }, null, 1));

    expect(first.ms).toBeLessThan(BUDGET.first);
    expect(later.ms).toBeLessThan(BUDGET.later);
    expect(later.cpuMs).toBeLessThan(first.cpuMs * 0.8);
    expect(later.sizes.margins).toBeLessThan(100 * 1024);
    expect(later.sizes.own).toBeLessThan(40 * 1024);
    expect(later.sizes.health).toBeLessThan(HEALTH_REPLY_BUDGET);
    expect(later.sizes.errors).toBeLessThan(150 * 1024);
    expect(later.sizes.verdicts).toBeLessThan(150 * 1024);
    expect(later.calls.readChoices).toBe(1);
    if (database) {
      expect(first.acquisitions).toBeLessThan(250);
      expect(later.acquisitions).toBeLessThanOrEqual(10);
    }
    expect(later.sizes.compare).toBeLessThan(COMPARE_REPLY_BUDGET);
    // Providers and their reads come in one call per read, never one per provider.
    expect(later.calls.readSnapshot ?? 0).toBe(STORE_CALLS.perProvider);
    expect(later.calls.getProvider ?? 0).toBe(STORE_CALLS.perProvider);
    expect(total(later.calls)).toBeLessThan(STORE_CALLS.total);
    expect(total(first.calls)).toBeLessThan(STORE_CALLS.total + PROVIDERS * 8);
    // The tabs' counts agree with the reports the pages show.
    const summary = await reads.summary();
    expect(summary.providers).toBe(PROVIDERS);
    expect(summary.health).toEqual({ down: (await own.health('24h')).totals.statuses.down, degraded: (await own.health('24h')).totals.statuses.degraded });
    // The copies really count: every provider is listed, priced and in the comparison.
    const list = await service.list();
    expect(list).toHaveLength(PROVIDERS);
    expect(list.filter(provider => provider.counts.models > 0).length).toBeGreaterThan(PROVIDERS * 0.9);
    // The full comparison (kept for the tabs' counts) has nearly all of them; the page's reply shows each model's cheapest few, and counts the rest.
    const full = (await own.summaryReports())!.compare;
    expect(new Set(full.rows.flatMap(row => row.sources.map(source => source.upstreamId))).size).toBeGreaterThan(PROVIDERS * 0.9);
    const view = await own.compare();
    expect(view.rows.map(row => row.total)).toEqual(full.rows.map(row => row.sources.length));
    for (const row of view.rows) expect(row.sources.filter(source => !source.serving).length).toBeLessThanOrEqual(view.filter.shown);
  }, 300_000);
});
