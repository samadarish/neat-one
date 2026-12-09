import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import type { ChangeService } from '../apps/bff/src/upstreams/changes';
import { OwnService } from '../apps/bff/src/upstreams/own';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type ProviderLogKind, type UpstreamStore } from '../apps/bff/src/upstreams/store';
import { upstreamsSummary } from '../apps/bff/src/upstreams/summary';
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
/**
 * Store calls of a later Overview at 300 providers. Measured 8 Dec 2026:
 * before, each of the nine reads listed the providers and then read every
 * one's snapshot alone (3,000 snapshot reads, 3,054 calls in all; 4,735 for
 * the first Overview); after, the providers and their snapshots come in one
 * call per read: 56 calls in all with the tabs' counts (1,499 for the first,
 * nearly all of them each provider's logs, read once to work its prices out).
 * The bound does not grow with the number of providers.
 */
const STORE_CALLS = { perProvider: 0, total: 150 };
/**
 * The Health reply's size, in characters of JSON. Measured here, 8 Dec 2026:
 * 7,418 KB while every listed model carried three uptime strips with a time
 * per bucket; 1,229 KB once models unused all week carry none and strips are
 * sent as arrays. The budget leaves about 30% headroom.
 */
const HEALTH_REPLY_BUDGET = 1_600 * 1024;
/**
 * The Compare prices reply's size, in characters of JSON. Measured here,
 * 8 Dec 2026: 743 KB while every model carried every provider group's price
 * and every model name not in the catalog was listed; 38 KB once each model
 * carries its 5 cheapest and those serving now, and those names are grouped
 * and bounded (CompareView). It no longer grows with the number of providers,
 * except for the prices whose logs disagree with their list, which Needs
 * attention lists one by one. The budget leaves about 50% headroom.
 */
const COMPARE_REPLY_BUDGET = 60 * 1024;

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
  it('answers within its budget, and much faster once the providers are worked out', async () => {
    const now = Date.now();
    const counter = counted(new MemoryUpstreamStore());
    const store = counter.store;
    const service = new UpstreamService(store, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
    await service.seed(now);
    const originals = (await store.listProviders()).map(record => record.id);
    for (let copy = 1; copy < PROVIDERS / originals.length; copy++) for (const id of originals) await copyProvider(store, id, copy);
    expect(await store.listProviders()).toHaveLength(PROVIDERS);
    const own = new OwnService(service, () => 0);
    await own.refresh(now, true);

    // The change log is empty here: its count is one store read either way.
    const changes = { logSummary: async () => ({ total: 0, unfinished: [] }) } as unknown as ChangeService;
    const reads = {
      upstreams: () => service.list(), margins: () => own.margins(), own: () => own.platform(), compare: () => own.compare(), changes: () => own.changes(),
      health: () => own.health('24h'), errors: () => own.errors('24h'), runway: () => own.runway(), verdicts: () => own.verdicts(),
      summary: () => upstreamsSummary({ own, service, changes, live: false }),
    };
    /** All at once, as the page sends them, each reply serialised as the route would. */
    const overview = async () => {
      counter.reset();
      const started = performance.now(), cpu = process.cpuUsage();
      const sizes: Record<string, number> = {};
      await Promise.all(Object.entries(reads).map(async ([name, read]) => { sizes[name] = JSON.stringify(await read()).length; }));
      const used = process.cpuUsage(cpu);
      return { ms: Math.round(performance.now() - started), cpuMs: Math.round((used.user + used.system) / 1000), sizes, calls: { ...counter.calls } };
    };
    /**
     * Each alone, to see where the time goes. Reports that take a time are
     * given a new one each, so they are worked out again (from the same
     * picture) instead of handed back as kept.
     */
    const each = async () => {
      const times: Record<string, number> = {};
      const fresh: Record<string, () => Promise<unknown>> = {
        ...reads, margins: () => own.margins(new Date(Date.now() + 1)), health: () => own.health('24h', Date.now() + 2), errors: () => own.errors('24h', Date.now() + 3),
        runway: () => own.runway(Date.now() + 4), verdicts: () => own.verdicts(Date.now() + 5),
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
      providers: PROVIDERS, firstMs: first.ms, firstCpuMs: first.cpuMs, laterMs: later.ms, laterCpuMs: later.cpuMs, aloneMs: alone,
      replyKb: Object.fromEntries(Object.entries(later.sizes).map(([name, size]) => [name, Math.round(size / 1024)])),
      storeCalls: { first: { total: total(first.calls), ...first.calls }, later: { total: total(later.calls), ...later.calls } },
    }, null, 1));

    expect(first.ms).toBeLessThan(BUDGET.first);
    expect(later.ms).toBeLessThan(BUDGET.later);
    expect(later.cpuMs).toBeLessThan(first.cpuMs * 0.8);
    expect(later.sizes.health).toBeLessThan(HEALTH_REPLY_BUDGET);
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
