import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BINS_PER_DECADE, BUCKET_MS, RAW_KEEP_MS, Samples, binOf, binValue, bucketStart, costOf, joinKey, matchAccounts, mergeTotals, normalizeOwn, rollupUsage, routeGroup, totalKey, trafficOf,
  type OwnAccountRaw, type OwnGroupRaw, type OwnUsage, type UsageTotal,
} from '@kineticrouter/upstream-client';
import { ownAccountGroups, ownPayloads, pageSample } from '../apps/bff/src/upstreams/fixtures/own';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import { OwnService } from '../apps/bff/src/upstreams/own';
import { DemoOwnGateway, OwnReadError, type OwnGateway, type OwnReadParams } from '../apps/bff/src/upstreams/own-gateway';
import { PostgresUpstreamStore } from '../apps/bff/src/upstreams/postgres-store';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type UpstreamStore } from '../apps/bff/src/upstreams/store';
import { READ_OVERLAP_MS, TRAFFIC_DAYS } from '../apps/bff/src/upstreams/traffic';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';

/** Each comparison seeds the demo providers and reads the sample week twice (about 1 s alone, past 5 s on a busy machine); the default 5 s limit then fails a test that is only slow. An explicit limit, not a weaker check: what each test asserts is unchanged. */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * The rolling store of your Sub2API's traffic (traffic.ts) and the engines
 * reading totals (upstream-client rollup.ts): totals-based results equal
 * row-based ones on the fixtures, percentiles within one histogram bin.
 */
const database = process.env.TEST_UPSTREAMS_DATABASE_URL || process.env.TEST_ANALYTICS_DATABASE_URL;
const DAY = 86_400_000;
/** On a 10-minute boundary, so every window and strip edge falls between buckets. */
const now = Date.UTC(2026, 10, 30, 18);
/** One bin's width, relative: a value read from the bins is within this of the exact one. */
const BIN = 10 ** (1 / BINS_PER_DECADE) - 1;

/** Fields that are percentiles (within one bin, plus rounding) or a ratio of two (within two). */
const PERCENTILES = new Set(['p50', 'p95', 'durationP50', 'outputTps', 'ttftMs', 'ttftP50']);
/**
 * Where totals-based `actual` differs from row-based `expected`, as paths.
 * Numbers that are sums may differ by float rounding only.
 */
function differences(actual: unknown, expected: unknown, path = '', skip = new Set<string>()): string[] {
  // An item of an array of numbers (an uptime strip's `ttftMs`) counts as the array's field.
  const parts = path.split('.');
  const key = (/^\d+$/.test(parts.at(-1) ?? '') && parts.length > 1 ? parts.at(-2) : parts.at(-1)) ?? '';
  if (skip.has(key)) return [];
  if (typeof actual === 'number' && typeof expected === 'number') {
    const allowed = PERCENTILES.has(key) ? Math.abs(expected) * BIN + 0.06 : key === 'ratio' ? Math.abs(expected) * 2 * BIN + 0.06 : 1e-4 + Math.abs(expected) * 1e-9;
    return Math.abs(actual - expected) <= allowed ? [] : [`${path}: ${actual} ≠ ${expected}`];
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) return [`${path}: ${actual.length} items ≠ ${expected.length}`];
    return actual.flatMap((item, index) => differences(item, expected[index], `${path}.${index}`, skip));
  }
  if (actual && expected && typeof actual === 'object' && typeof expected === 'object') {
    const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
    return [...keys].flatMap(name => differences((actual as Record<string, unknown>)[name], (expected as Record<string, unknown>)[name], `${path}.${name}`, skip));
  }
  return actual === expected ? [] : [`${path}: ${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`];
}

const usageRow = (id: string, at: number, extra: Partial<OwnUsage> = {}): OwnUsage => ({
  id, at: new Date(at).toISOString(), groupId: '11', accountId: '101', model: 'claude-x', inputTokens: 1_000, outputTokens: 400, cacheReadTokens: 50, cacheWriteTokens: 5,
  chargedCredits: 0.01, stream: true, firstTokenMs: 900, durationMs: 9_000, ...extra,
});

describe('totals and histograms', () => {
  it('reads a percentile from the bins within one bin of the exact value, and exactly from requests alone', () => {
    const values = Array.from({ length: 500 }, (_, index) => 120 + (index * 7919) % 4000);
    const exact = new Samples();
    for (const value of values) exact.add(value);
    const sorted = [...values].sort((left, right) => left - right);
    expect(exact.percentile(50)).toBe(sorted[249]);
    expect(exact.percentile(95)).toBe(sorted[474]);
    const binned = new Samples();
    const counts = new Map<number, number>();
    for (const value of values) counts.set(binOf(value), (counts.get(binOf(value)) ?? 0) + 1);
    binned.addHistogram([...counts]);
    for (const p of [50, 95]) {
      const truth = exact.percentile(p)!;
      expect(binOf(binned.percentile(p)!)).toBe(binOf(truth));
      expect(Math.abs(binned.percentile(p)! - truth)).toBeLessThanOrEqual(truth * BIN);
    }
    // 40 bins a decade: 5.9% wide; zero has a bin of its own.
    expect(binValue(binOf(1000))).toBeGreaterThan(1000 / (1 + BIN));
    expect(binValue(binOf(0))).toBe(0);
    expect(new Samples().percentile(50)).toBeNull();
  });

  it('sums requests into 10-minute buckets by group, account, model and stream, and adds up the same in any split', () => {
    const rows = [
      usageRow('a', now - 25 * 60_000), usageRow('b', now - 21 * 60_000, { outputTokens: 10 }), usageRow('c', now - 21 * 60_000, { stream: false, firstTokenMs: undefined }),
      usageRow('d', now - 9 * 60_000, { accountId: '102' }), usageRow('e', now - 1, { durationMs: 500 }),
    ];
    const totals = rollupUsage(rows);
    const bucket = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    expect(totals.map(total => [total.at, total.accountId, total.stream, total.requests])).toEqual([
      [bucket(30), '101', false, 1], [bucket(30), '101', true, 2], [bucket(10), '101', true, 1], [bucket(10), '102', true, 1],
    ]);
    const first = totals.find(total => total.at === new Date(now - 30 * 60_000).toISOString() && total.stream === true)!;
    expect(first).toMatchObject({ requests: 2, outputTokens: 410, lastAt: rows[1]!.at });
    // Output speed only for requests with at least 20 output tokens and a duration longer than the first token.
    expect(first.tps.reduce((sum, [, amount]) => sum + amount, 0)).toBe(1);
    expect(totals.find(total => total.stream === false)!.ttft).toEqual([]);
    expect(totals.find(total => total.at === new Date(now - 10 * 60_000).toISOString() && total.accountId === '101')!.tps).toEqual([]);
    // Two halves summed and merged are the whole.
    const merged = new Map<string, UsageTotal>();
    for (const half of [[rows[0]!, rows[2]!, rows[3]!], [rows[1]!, rows[4]!]]) for (const total of rollupUsage(half)) {
      const id = `${total.at}|${totalKey(total)}`;
      merged.set(id, merged.has(id) ? mergeTotals(merged.get(id)!, total) : total);
    }
    expect([...merged.values()].sort((left, right) => left.at.localeCompare(right.at) || totalKey(left).localeCompare(totalKey(right)))).toEqual(totals);
    // A total costs what its requests cost: per token, and per request times requests.
    const price = { input: 3, output: 15, cacheRead: 0.3 };
    expect(costOf(first, price)).toBeCloseTo(rows.slice(0, 2).reduce((sum, row) => sum + costOf(row, price)!, 0), 12);
    expect(costOf(first, { perRequest: 0.04 })).toBeCloseTo(0.08, 12);
  });
});

describe('totals-based results equal row-based ones on the fixtures', () => {
  /**
   * One seeded demo, read twice: by a demo OwnService (every request one by
   * one) and by a live one (the rolling store: totals, the newest half hour
   * one by one, failures). Both with the same account choices.
   */
  async function both() {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
    await service.seed(now);
    await service.store.saveChoices({ accountGroups: { ...ownAccountGroups }, groupSplits: {} });
    const sample = new DemoOwnGateway();
    const rows = new OwnService(service, () => 0, { gateway: () => sample, demo: true, now: () => now });
    const totals = new OwnService(service, () => 0, { gateway: () => sample, demo: false, now: () => now });
    await rows.refresh(now, true);
    await totals.refresh(now, true);
    return { service, rows, totals };
  }

  it('reads the week into totals, and keeps only the newest half hour one by one', async () => {
    const { service } = await both();
    const traffic = await service.store.readOwnTraffic(new Date(now - TRAFFIC_DAYS * DAY).toISOString());
    const rawFrom = new Date(bucketStart(now - RAW_KEEP_MS)).toISOString();
    expect(traffic.cursors.usage).toMatchObject({ through: new Date(now).toISOString(), coveredFrom: new Date(now - 7 * DAY).toISOString(), rawFrom });
    const fixture = normalizeOwn(ownPayloads(now)).usage;
    expect(traffic.totals.reduce((sum, total) => sum + total.requests, 0)).toBe(fixture.length);
    expect(traffic.requests.length).toBe(fixture.filter(row => row.at >= rawFrom).length);
    expect(traffic.requests.length).toBeLessThan(fixture.length / 50);
    expect(traffic.totals.length).toBeLessThan(fixture.length);
  });

  it('gives the same margins, routing, accounts, verdicts, comparison and changes', async () => {
    const { rows, totals } = await both();
    const at = new Date(now);
    expect(differences(await totals.margins(at), await rows.margins(at))).toEqual([]);
    const [platformTotals, platformRows] = [await totals.platform(), await rows.platform()];
    expect(differences({ groups: platformTotals.groups, accounts: platformTotals.accounts }, { groups: platformRows.groups, accounts: platformRows.accounts })).toEqual([]);
    expect(differences(await totals.verdicts(now), await rows.verdicts(now))).toEqual([]);
    // The comparison is made at the real time of day; it reads no traffic.
    expect(differences(await totals.compare('12'), await rows.compare('12'), '', new Set(['generatedAt']))).toEqual([]);
    expect(differences(await totals.changes(), await rows.changes())).toEqual([]);
  });

  it('gives the same health, with percentiles within one histogram bin, and the same errors', async () => {
    const { rows, totals } = await both();
    for (const window of ['24h', '7d'] as const) {
      const [byTotals, byRows] = [await totals.health(window, now), await rows.health(window, now)];
      expect(differences(byTotals, byRows), window).toEqual([]);
      // The totals really were read from bins: some percentile is a bin's value, not a request's.
      const p50s = byTotals.rows.flatMap(row => row.ttft ? [row.ttft.p50] : []);
      expect(p50s.some((value, index) => value !== byRows.rows.flatMap(row => row.ttft ? [row.ttft.p50] : [])[index])).toBe(true);
      expect(differences(await totals.errors(window, now), await rows.errors(window, now)), window).toEqual([]);
    }
  });

  it('gives the same days of balance left, within one bucket of spend', async () => {
    const { service, rows, totals } = await both();
    const [byTotals, byRows] = [await totals.runway(now), await rows.runway(now)];
    const skip = new Set(['spentSinceUsd', 'estimateUsd', 'daysLeft', 'emptyAt']);
    expect(differences(byTotals, byRows, '', skip)).toEqual([]);
    // A bucket that holds the balance read counts whole: what it spent before the read is the most it can be off by.
    const fixture = normalizeOwn(ownPayloads(now)).usage;
    const accounts = new Map((await rows.platform()).accounts.map(account => [account.id, account]));
    const providers = new Map((await service.providers()).map(provider => [provider.upstream.id, provider]));
    for (const [index, runway] of byRows.entries()) {
      const other = byTotals[index]!;
      const read = runway.balanceAt ? Date.parse(runway.balanceAt) : null;
      const prices = providers.get(runway.upstreamId)!.prices;
      const spent = read === null ? 0 : fixture.filter(row => bucketStart(Date.parse(row.at)) === bucketStart(read) && Date.parse(row.at) <= read).reduce((sum, row) => {
        const match = accounts.get(row.accountId)?.match;
        const real = match?.upstreamId === runway.upstreamId ? prices.find(price => price.group === match.group && joinKey(price.model, {}) === joinKey(row.model, {}))?.real : null;
        return sum + (real ? costOf(row, real) ?? 0 : 0);
      }, 0);
      expect(Math.abs((other.spentSinceUsd ?? 0) - (runway.spentSinceUsd ?? 0)), runway.upstreamId).toBeLessThanOrEqual(spent + 1e-4);
      if (runway.daysLeft !== null && runway.perDayUsd > 0) expect(Math.abs(other.daysLeft! - runway.daysLeft), runway.upstreamId).toBeLessThanOrEqual(spent / runway.perDayUsd + 0.1);
      else expect(other.daysLeft).toBe(runway.daysLeft);
    }
  });
});

/**
 * A Sub2API whose traffic is a fixed list: a request shows up `lateMs` after
 * it happened, and each read gets what had shown up by its `until`. Usage is
 * paged newest first by whole days, as Sub2API does; groups, prices and
 * accounts come from the sample Sub2API at `until`.
 */
function trafficGateway(lateMs = (_index: number, _at: number) => 0) {
  const base = new DemoOwnGateway();
  const payloads = ownPayloads(now);
  const listOf = (key: string) => ((payloads[key] as { data: { items: Array<Record<string, unknown>> } }).data.items);
  const shown = (items: Array<Record<string, unknown>>, until: number, since: number, late: boolean) => items
    .filter((item, index) => { const at = Date.parse(String(item.created_at)); return at <= until && at + (late ? lateMs(index, at) : 0) <= until && at >= since; })
    .sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)));
  const asked: Array<{ endpoint: string; since: number; until: number }> = [];
  const gateway: OwnGateway = {
    async read(endpoint, params: OwnReadParams = {}) {
      const until = params.until ?? now, since = params.since ?? until - 7 * DAY;
      if (endpoint !== 'usage' && endpoint !== 'requestErrors' && endpoint !== 'upstreamErrors') return base.read(endpoint, { ...params, until: now });
      if (params.page === 1) asked.push({ endpoint, since, until });
      // Usage is asked for by whole days, a day wider on each side.
      const items = shown(listOf(endpoint), until, endpoint === 'usage' ? Math.floor(since / DAY) * DAY - DAY : since, endpoint === 'usage');
      return pageSample({ code: 0, message: 'success', data: { items, total: items.length } }, params.page ?? 1, params.pageSize ?? Infinity);
    },
  };
  return { gateway, asked, payloads };
}

for (const kind of ['memory', 'postgres'] as const) {
  describe.skipIf(kind === 'postgres' && !database)(`the rolling store of your Sub2API's traffic (${kind})`, () => {
    let store: UpstreamStore;
    let root: Pool | undefined;
    let schema: string | undefined;
    beforeEach(async () => {
      if (kind === 'memory') store = new MemoryUpstreamStore();
      else {
        schema = `kr_upstreams_test_${randomUUID().replaceAll('-', '')}`;
        root = new Pool({ connectionString: database!, connectionTimeoutMillis: 3000 });
        await root.query(`CREATE SCHEMA ${schema}`);
        store = new PostgresUpstreamStore(database!, { searchPath: schema });
        await store.health();
      }
    }, 20_000);
    afterEach(async () => {
      await store?.close();
      if (root) {
        if (!schema || !/^kr_upstreams_test_[a-f0-9]{32}$/.test(schema)) throw new Error('Unsafe test schema');
        await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await root.end();
        root = undefined;
      }
    });
    const services = (gateway: OwnGateway, clock: () => number) => {
      const service = new UpstreamService(store, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
      return new OwnService(service, () => 0, { gateway: () => gateway, demo: false, now: clock, maxAgeMs: 0 });
    };
    const keyed = (totals: UsageTotal[]) => new Map(totals.map(total => [`${total.at}|${totalKey(total)}`, total]));

    it('reads only what is new, counts a request read twice once, and catches one logged a little late', async () => {
      // Every 3rd request shows up 5 minutes after it happened (those of the last 10 minutes on time, so everything has shown up by now).
      const late = (index: number, at: number) => index % 3 === 0 && at <= now - 10 * 60_000 ? 5 * 60_000 : 0;
      const { gateway, asked, payloads } = trafficGateway(late);
      const first = now - 20 * 60_000;
      expect(normalizeOwn(payloads).usage.filter((row, index) => late(index, Date.parse(row.at)) && Date.parse(row.at) > first - 5 * 60_000 && Date.parse(row.at) <= first).length).toBeGreaterThan(0);
      let clock = first;
      const own = services(gateway, () => clock);
      await own.margins(new Date(clock));
      // Another BFF on the same store reads in between; this one must still see what it added.
      const other = services(gateway, () => now - 10 * 60_000);
      await other.margins(new Date(now - 10 * 60_000));
      clock = now;
      const live = await own.margins(new Date(clock));
      // Each read started 15 minutes before the one before it ended.
      const usageReads = asked.filter(read => read.endpoint === 'usage');
      expect(usageReads.map(read => read.since)).toEqual([first - 7 * DAY, first - READ_OVERLAP_MS, now - 10 * 60_000 - READ_OVERLAP_MS]);
      expect(asked.filter(read => read.endpoint === 'requestErrors').at(-1)!.since).toBe(now - 10 * 60_000 - READ_OVERLAP_MS);
      // What is kept is what one read of everything gives.
      const traffic = await store.readOwnTraffic(new Date(now - 7 * DAY).toISOString());
      const all = normalizeOwn(payloads).usage;
      const expected = keyed(rollupUsage(all));
      const kept = keyed(traffic.totals);
      expect([...kept.keys()].sort()).toEqual([...expected.keys()].sort());
      for (const [id, total] of expected) expect(differences(kept.get(id), total, id)).toEqual([]);
      const errors = (payloads.requestErrors as { data: { items: unknown[] } }).data.items.length;
      expect(traffic.requestErrors).toHaveLength(errors);
      expect(new Set(traffic.requestErrors.map(error => error.id)).size).toBe(errors);
      // And the pages give what a whole read gives.
      const whole = new OwnService(new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0)), () => 0, { gateway: () => trafficGateway().gateway, demo: true, now: () => now });
      await whole.refresh(now, true);
      expect(differences(live, await whole.margins(new Date(now)), '', new Set(['notes']))).toEqual([]);
      expect(differences(await own.health('24h', now), await whole.health('24h', now), '', new Set(['notes']))).toEqual([]);
      expect(differences(await own.errors('7d', now), await whole.errors('7d', now), '', new Set(['notes']))).toEqual([]);
    }, 60_000);

    // Reads before the one at `now`: when, and whether its failure list was given (a 504 counts as not given, as ops monitoring off does).
    const hours = (value: number) => now - value * 60 * 60_000;
    for (const [when, reads] of [
      ['the first read', [[hours(1), false]]],
      ['a later read', [[hours(5), true], [hours(1), false]]],
    ] as Array<[string, Array<[number, boolean]>]>) {
      it(`shows every failure a read brings from where ${when} of them failed`, async () => {
        const { gateway, payloads } = trafficGateway();
        const whole = new OwnService(new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0)), () => 0, { gateway: () => trafficGateway().gateway, demo: true, now: () => now });
        await whole.refresh(now, true);
        // Some failures fall between the first read and the one whose failure list timed out.
        expect(normalizeOwn(payloads).errors.filter(error => Date.parse(error.at) > hours(5) && Date.parse(error.at) < hours(1) - READ_OVERLAP_MS).length).toBeGreaterThan(0);
        let clock = now, given = true;
        const flaky: OwnGateway = { read: (endpoint, params) => endpoint === 'requestErrors' && !given ? Promise.reject(new OwnReadError(504, 'Your Sub2API took too long to answer when asked for its failed requests.')) : gateway.read(endpoint, params) };
        const own = services(flaky, () => clock);
        for (const [time, failuresGiven] of reads) {
          clock = time; given = failuresGiven;
          await own.margins(new Date(clock));
        }
        clock = now; given = true;
        const report = await own.errors('7d', now);
        expect(differences(report, await whole.errors('7d', now), '', new Set(['notes']))).toEqual([]);
        expect((report.notes ?? []).map(note => note.kind)).not.toContain('no_failures');
        expect(differences(await own.health('24h', now), await whole.health('24h', now), '', new Set(['notes']))).toEqual([]);
      }, 60_000);
    }

    it('drops totals and failures older than 7 days, and requests one by one older than the newest half hour', async () => {
      const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
      const row = (id: string, minutes: number): OwnUsage => usageRow(id, now - minutes * 60_000);
      const failure = (id: string, minutes: number) => ({ id, at: at(minutes), groupId: '11', accountId: '101', model: 'claude-x', status: 502, type: 'upstream_error', message: 'x'.repeat(900) });
      await store.ingestOwnTraffic({
        now: at(0), usage: { rows: [row('old', 8 * 24 * 60), row('day', 24 * 60), row('new', 5)], from: at(10 * 24 * 60), complete: true },
        requestErrors: { rows: [failure('e-old', 8 * 24 * 60), failure('e-new', 5)], from: at(10 * 24 * 60), complete: true },
      });
      const traffic = await store.readOwnTraffic('');
      expect(traffic.totals.map(total => total.lastAt)).toEqual([at(24 * 60), at(5)]);
      expect(traffic.requests.map(item => item.id)).toEqual(['new']);
      // Failures keep their message cut short.
      expect(traffic.requestErrors.map(item => [item.id, item.message.length])).toEqual([['e-new', 500]]);
      expect(traffic.upstreamErrors).toEqual([]);
      // The same read again adds nothing; a later one keeps the cursors moving.
      await store.ingestOwnTraffic({ now: at(0), usage: { rows: [row('new', 5)], from: at(15), complete: true } });
      expect((await store.readOwnTraffic('')).totals.reduce((sum, total) => sum + total.requests, 0)).toBe(2);
      const later = now + 2 * 60 * 60_000;
      const cursors = await store.ingestOwnTraffic({ now: new Date(later).toISOString(), usage: { rows: [usageRow('next', later - 60_000)], from: at(15), complete: true } });
      expect(cursors.usage).toMatchObject({ through: new Date(later).toISOString(), coveredFrom: at(10 * 24 * 60), rawFrom: new Date(bucketStart(later - RAW_KEEP_MS)).toISOString(), newestAt: new Date(later - 60_000).toISOString() });
      expect(cursors.requestErrors).toMatchObject({ through: at(0) });
      expect((await store.readOwnTraffic('')).requests.map(item => item.id)).toEqual(['next']);
      expect(await store.listOwnTrafficModels(at(60))).toEqual([{ groupId: '11', model: 'claude-x' }]);
    });

    it('says from when requests are counted when a read stopped at its limit', async () => {
      const { gateway } = trafficGateway();
      // 50,000 requests 10 seconds apart: the first read stops after 20 pages, about 2.3 days back.
      const capped: OwnGateway = {
        async read(endpoint, params = {}) {
          if (endpoint !== 'usage') return gateway.read(endpoint, params);
          const page = params.page!, size = params.pageSize!;
          const items = Array.from({ length: size }, (_, index) => ({ id: `${page}-${index}`, created_at: new Date(now - ((page - 1) * size + index + 1) * 10_000).toISOString(), group_id: 11, account_id: 101, model: 'claude-sonnet-5-5', input_tokens: 1, output_tokens: 1 }));
          return { code: 0, message: 'success', data: { items, total: 50_000, page, page_size: size, pages: 50 } };
        },
      };
      const own = services(capped, () => now);
      const report = await own.margins(new Date(now));
      expect(report.notes).toEqual([{ kind: 'usage_capped', text: expect.stringMatching(/^Requests are counted from \d+ \w+ 2026, \d\d:\d\d UTC on: a read of your Sub2API stopped at its limit of 20,000 requests/) }]);
      expect((await store.readOwnCursors()).usage!.coveredFrom > new Date(now - 7 * DAY + BUCKET_MS).toISOString()).toBe(true);
    }, 60_000);
  });
}

describe('engines given totals', () => {
  it('count a total as its requests: account traffic and routing shares come out the same', () => {
    const rows = Array.from({ length: 30 }, (_, index) => usageRow(`r${index}`, now - (index + 1) * 7 * 60_000, { accountId: index % 3 ? '101' : '102', model: index % 2 ? 'claude-x' : 'claude-y' }));
    const totals = rollupUsage(rows);
    expect(trafficOf({ usage: rows.slice(0, 2), totals }).length).toBe(totals.length + 2);
    expect(trafficOf({ usage: rows })).toBe(rows);
    const group: OwnGroupRaw = { id: '11', name: 'g', description: '', platform: 'anthropic', multiplier: 1, status: 'active', exclusive: false, subscription: false };
    const raw = (id: string): OwnAccountRaw => ({ id, name: id, platform: 'anthropic', type: 'apikey', baseUrl: id === '101' ? 'https://p.example' : 'https://q.example', groupIds: ['11'], status: 'active', costMultiplier: null, billingGroup: null });
    const refs = [{ upstreamId: 'p', upstreamName: 'P', baseUrl: 'https://p.example', groups: ['x'] }, { upstreamId: 'q', upstreamName: 'Q', baseUrl: 'https://q.example', groups: ['y'] }];
    const byRows = matchAccounts([raw('101'), raw('102')], rows, refs);
    const byTotals = matchAccounts([raw('101'), raw('102')], totals, refs);
    expect(byTotals).toEqual(byRows);
    expect(byRows.map(account => account.requests)).toEqual([20, 10]);
    expect(routeGroup(group, byTotals, totals, refs)).toEqual(routeGroup(group, byRows, rows, refs));
    expect(routeGroup(group, byTotals, totals, refs, undefined, 'claude-y')).toEqual(routeGroup(group, byRows, rows, refs, undefined, 'claude-y'));
  });
});
