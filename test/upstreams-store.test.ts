import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DashboardSettings, ProviderErrorLog, UpstreamInput, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import { OwnService } from '../apps/bff/src/upstreams/own';
import { DemoOwnGateway } from '../apps/bff/src/upstreams/own-gateway';
import type { OwnError, OwnUsage } from '@kineticrouter/upstream-client';
import { PostgresUpstreamStore, RUNNER_LOCK, WRITE_LOCK } from '../apps/bff/src/upstreams/postgres-store';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import {
  CHANGE_LOG_KEPT, MemoryUpstreamStore, SYNC_POINTS_KEPT, emptyBackgroundStatus,
  type ChangeRecord, type MadeItem, type StoredPriceChange, type UpstreamRecord, type UpstreamStore,
} from '../apps/bff/src/upstreams/store';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';
import { changesWorld } from './fixtures/upstreams-changes';

/**
 * One suite for both stores: MemoryUpstreamStore (demo mode and tests) and
 * PostgresUpstreamStore (live mode). The PostgreSQL run needs
 * `node scripts/analytics-test-db.mjs` and TEST_UPSTREAMS_DATABASE_URL (or
 * TEST_ANALYTICS_DATABASE_URL); each test gets its own schema, dropped after.
 */
const database = process.env.TEST_UPSTREAMS_DATABASE_URL || process.env.TEST_ANALYTICS_DATABASE_URL;

const T = (day: number, hour = 0, minute = 0) => new Date(Date.UTC(2026, 10, day, hour, minute)).toISOString();
const record = (id: string, createdAt = T(1)): UpstreamRecord => ({
  id, name: id, platform: 'newapi', baseUrl: `https://${id}.example`, website: '', icon: null, iconCheckedAt: null, routes: [], routeTests: [], preferredRoute: null,
  errorLogRead: false, auth: { method: 'access_token', userId: '1', tokenHint: '…' },
  funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [{ paid: { amount: 1, currency: 'USD' }, received: 1 }] },
  notes: '', createdAt, lastSync: { status: 'never', at: null, message: null, dataFrom: null }, credentialsRejected: false,
});
const usage = (id: string, at: string, group = 'g', model = 'm'): UsageLog => ({ id, upstreamId: 'p', at, group, model, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0.001 });
const failure = (id: string, at: string, group: string | null = null): ProviderErrorLog => ({ id, upstreamId: 'p', at, group, model: 'm', status: 429, type: 'rate_limit', message: 'Slow down' });
const ids = (logs: Array<{ id: string }>) => logs.map(log => log.id);
/** A reply without how long a sync took, which differs from run to run. */
const timeless = <T>(value: T): T => JSON.parse(JSON.stringify(value, (key, item: unknown) => key === 'durationMs' ? undefined : item));

for (const kind of ['memory', 'postgres'] as const) {
  describe.skipIf(kind === 'postgres' && !database)(`${kind} upstreams store`, () => {
    let store: UpstreamStore;
    let root: Pool | undefined;
    let schema: string | undefined;
    const open = () => kind === 'memory' ? store : new PostgresUpstreamStore(database!, { searchPath: schema });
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

    it('keeps providers oldest first, hands out copies, and keeps the sealed sign-in apart', async () => {
      await store.saveProvider(record('b', T(2)), 'v1.sealed-b');
      await store.saveProvider(record('a', T(1)), 'v1.sealed-a');
      await store.saveProvider(record('c', T(2)));
      expect(ids(await store.listProviders())).toEqual(['a', 'b', 'c']);
      const loaded = (await store.getProvider('a'))!;
      loaded.name = 'Changed, not saved';
      expect((await store.getProvider('a'))!.name).toBe('a');
      await store.saveProvider({ ...loaded, name: 'Saved' });
      expect((await store.getProvider('a'))!.name).toBe('Saved');
      // Left out, the sealed sign-in is kept; given, it is replaced.
      expect(await store.readCredentials('a')).toBe('v1.sealed-a');
      await store.saveProvider(loaded, 'v1.sealed-a2');
      expect(await store.readCredentials('a')).toBe('v1.sealed-a2');
      expect(await store.readCredentials('c')).toBeUndefined();
      expect(await store.getProvider('missing')).toBeUndefined();
      expect(JSON.stringify(await store.listProviders())).not.toContain('sealed');
    });

    it('returns only requested, connected Chrome pairings and reads the current credentials every time', async () => {
      const paired = (id: string): UpstreamRecord => ({
        ...record(id), platform: 'sub2api',
        auth: { method: 'browser_session', state: 'connected', account: null, connectedAt: T(1), keptIn: 'chrome', reason: null },
      });
      await store.saveProvider(paired('a'), 'v1.sealed-a');
      await store.saveProvider(paired('b'), 'v1.sealed-b');
      await store.saveProvider(record('token'), 'v1.sealed-token');
      await store.saveProvider(paired('no-secret'));
      await store.saveProvider({ ...paired('ended'), auth: {
        method: 'browser_session', state: 'needs_connect', keptIn: 'chrome', account: null, connectedAt: null, reason: null,
      } }, 'v1.ended');
      expect(await store.readRelayCredentials([])).toEqual([]);
      expect(await store.readRelayCredentials(['a', 'a', 'token', 'no-secret', 'ended', 'missing'])).toEqual([
        { id: 'a', baseUrl: paired('a').baseUrl, credentials: 'v1.sealed-a' },
      ]);
      await store.saveProvider(paired('a'), 'v1.rotated');
      await store.saveProvider(paired('b'), null);
      expect(await store.readRelayCredentials(['a', 'b'])).toEqual([{ id: 'a', baseUrl: paired('a').baseUrl, credentials: 'v1.rotated' }]);
    });

    it('lists every provider with its last read in one go, sending again only the reads that changed', async () => {
      const read = (balanceRaw: number, observedAt = T(2)) => ({ sync: { groups: [], listed: [], logs: [], unpricedModels: [], balanceRaw }, observedAt });
      await store.saveProvider(record('b', T(2)));
      await store.saveProvider(record('a', T(1)));
      await store.saveProvider(record('c', T(3)));
      await store.saveSnapshot('a', read(1));
      await store.saveSnapshot('b', read(2));
      const first = await store.listProvidersWithSnapshots();
      expect(first.map(entry => entry.record.id)).toEqual(['a', 'b', 'c']);
      expect(first.map(entry => entry.snapshot?.sync.balanceRaw ?? null)).toEqual([1, 2, null]);
      expect(first[2]).not.toHaveProperty('snapshotVersion');
      expect(first.map(entry => entry.record)).toEqual(await store.listProviders());
      // Held reads come back as the same objects while unchanged; a changed one is read again with a new version.
      const kept = new Map(first.flatMap(entry => entry.snapshot && entry.snapshotVersion ? [[entry.record.id, { version: entry.snapshotVersion, snapshot: entry.snapshot }] as const] : []));
      const same = await store.listProvidersWithSnapshots(kept);
      expect(same[0]!.snapshot).toBe(first[0]!.snapshot);
      expect(same[1]!.snapshot).toBe(first[1]!.snapshot);
      expect(same.map(entry => [entry.recordVersion, entry.snapshotVersion])).toEqual(first.map(entry => [entry.recordVersion, entry.snapshotVersion]));
      await store.saveSnapshot('b', read(5, T(3)));
      await store.saveProvider({ ...record('a', T(1)), name: 'Renamed' });
      await store.saveSnapshot('c', read(7));
      const next = await store.listProvidersWithSnapshots(kept);
      expect(next[0]!.snapshot).toBe(first[0]!.snapshot);
      expect(next[0]!.record.name).toBe('Renamed');
      expect(next[0]!.recordVersion).not.toBe(first[0]!.recordVersion);
      expect(next[1]!.snapshot).not.toBe(first[1]!.snapshot);
      expect(next[1]!.snapshot).toEqual(read(5, T(3)));
      expect(next[1]!.snapshotVersion).not.toBe(first[1]!.snapshotVersion);
      expect(next[1]!.recordVersion).toBe(first[1]!.recordVersion);
      expect(next[2]!.snapshot?.sync.balanceRaw).toBe(7);
      // A read handed out is the caller's own: changing it changes nothing stored.
      next[2]!.snapshot!.sync.balanceRaw = 99;
      expect((await store.readSnapshot('c'))!.sync.balanceRaw).toBe(7);
      // A provider removed is gone, with its read.
      await store.deleteProvider('b');
      expect((await store.listProvidersWithSnapshots(kept)).map(entry => entry.record.id)).toEqual(['a', 'c']);
    });

    it('keeps a provider’s “not served there” marks with its record, and a record without them as it was', async () => {
      const mark = { group: 'Claude Code【AWS】', model: 'claude-haiku-5-5', at: T(5, 9), message: 'Model "claude-haiku-5-5" is not supported by any configured account in this group', status: 404, listed: '[null,1,false]' };
      await store.saveProvider({ ...record('a'), notServed: [mark] });
      await store.saveProvider(record('b'));
      expect((await store.getProvider('a'))!.notServed).toEqual([mark]);
      expect((await store.listProviders())[0]!.notServed).toEqual([mark]);
      expect((await store.getProvider('b'))!).not.toHaveProperty('notServed');
      await store.saveProvider({ ...(await store.getProvider('a'))!, notServed: [] });
      expect((await store.getProvider('a'))!.notServed).toEqual([]);
    });

    it('takes everything kept for a provider along when it is deleted, and refuses writes about one that is gone', async () => {
      await store.saveProvider(record('p'), 'v1.x');
      await store.saveSnapshot('p', { sync: { groups: [], listed: [], logs: [], unpricedModels: [], balanceRaw: 3 }, observedAt: T(2) });
      await store.saveSyncPoint('p', { at: T(2), lastSeenAt: T(2), multipliers: { g: 1 }, base: {} });
      await store.mergeLogs('p', 'usage', [usage('u1', T(2))]);
      await store.mergeLogs('p', 'error', [failure('e1', T(2))]);
      await store.savePriceChanges('p', [{ id: 'c1', upstreamId: 'p', foundAt: T(2), at: T(2), group: 'g', model: null, change: { kind: 'multiplier', from: 1, to: 2 }, evidence: ['sync'], silent: false }]);
      expect(await store.deleteProvider('p')).toBe(true);
      expect(await store.deleteProvider('p')).toBe(false);
      expect(await store.readSnapshot('p')).toBeUndefined();
      expect(await store.listSyncPoints('p')).toEqual([]);
      expect(await store.readLogs('p', 'usage')).toEqual([]);
      expect(await store.readLogs('p', 'error')).toEqual([]);
      expect(await store.listPriceChanges('p')).toEqual([]);
      expect(await store.readCredentials('p')).toBeUndefined();
      const gone = { status: 404, code: 'UPSTREAM_NOT_FOUND' };
      await expect(store.saveSnapshot('p', { sync: { groups: [], listed: [], logs: [], unpricedModels: [], balanceRaw: null }, observedAt: T(3) })).rejects.toMatchObject(gone);
      await expect(store.saveSyncPoint('p', { at: T(3), lastSeenAt: T(3), multipliers: {}, base: {} })).rejects.toMatchObject(gone);
      await expect(store.mergeLogs('p', 'usage', [usage('u2', T(3))])).rejects.toMatchObject(gone);
      await expect(store.savePriceChanges('p', [])).rejects.toMatchObject(gone);
    });

    it('keeps sync points in time order, one per first-seen time, the newest SYNC_POINTS_KEPT, with their keys intact', async () => {
      await store.saveProvider(record('p'));
      const key = 'vip\u0000claude-sonnet-5-5';
      await store.saveSyncPoint('p', { at: T(2), lastSeenAt: T(2), multipliers: { vip: 0.8 }, base: { [key]: { input: 3, output: 15 } } });
      await store.saveSyncPoint('p', { at: T(1), lastSeenAt: T(1), multipliers: { vip: 0.9 }, base: {} });
      await store.saveSyncPoint('p', { at: T(2), lastSeenAt: T(5), multipliers: { vip: 0.8 }, base: { [key]: { input: 3, output: 15 } } });
      const points = await store.listSyncPoints('p');
      expect(points).toEqual([
        { at: T(1), lastSeenAt: T(1), multipliers: { vip: 0.9 }, base: {} },
        { at: T(2), lastSeenAt: T(5), multipliers: { vip: 0.8 }, base: { [key]: { input: 3, output: 15 } } },
      ]);
      for (let minute = 0; minute < SYNC_POINTS_KEPT + 3; minute++) await store.saveSyncPoint('p', { at: T(10, 0, minute), lastSeenAt: T(10, 0, minute), multipliers: { vip: minute }, base: {} });
      const kept = await store.listSyncPoints('p');
      expect(kept).toHaveLength(SYNC_POINTS_KEPT);
      expect(kept[0]!.at).toBe(T(10, 0, 3));
    }, 60_000);

    it('merges logs by id, replaces what a read covers, drops old ones, and reads the newest oldest first', async () => {
      await store.saveProvider(record('p'));
      await store.mergeLogs('p', 'usage', [usage('b', T(2)), usage('a', T(1)), usage('c', T(3))]);
      await store.saveProvider(record('other'));
      await store.mergeLogs('other', 'usage', [{ ...usage('z', T(2)), upstreamId: 'other' }]);
      const batches = await Promise.all(Array.from({ length: 15 }, () => Promise.all([
        store.readLogs('p', 'usage', { limit: 2 }),
        store.readLogs('p', 'usage', { since: T(3) }),
        store.readLogs('other', 'usage'),
        store.readLogs('p', 'error'),
        store.readLogs('missing', 'test'),
      ])));
      for (const batch of batches) expect(batch.map(rows => ids(rows))).toEqual([['b', 'c'], ['c'], ['z'], [], []]);
      expect(batches[0]![0][0]).not.toBe(batches[1]![0][0]);
      await store.mergeLogs('p', 'usage', [{ ...usage('b', T(2)), outputTokens: 9 }, usage('d', T(4))], { dropBefore: T(1, 12) });
      expect((await store.readLogs('p', 'usage')).map(log => [log.id, log.outputTokens])).toEqual([['b', 9], ['c', 1], ['d', 1]]);
      expect(ids(await store.readLogs('p', 'usage', { limit: 2 }))).toEqual(['c', 'd']);
      expect(ids(await store.readLogs('p', 'usage', { since: T(3) }))).toEqual(['c', 'd']);
      // A read that covers the time from its oldest log on replaces what was kept there, under whatever id.
      await store.mergeLogs('p', 'usage', [usage('c2', T(3)), usage('e', T(5))], { replaceFrom: T(3) });
      expect(ids(await store.readLogs('p', 'usage'))).toEqual(['b', 'c2', 'e']);
      // One that covers everything ('') replaces it all; an empty one with nothing else to do leaves it.
      await store.mergeLogs('p', 'usage', [usage('f', T(6))], { replaceFrom: '' });
      await store.mergeLogs('p', 'usage', []);
      expect(ids(await store.readLogs('p', 'usage'))).toEqual(['f']);
      // Logs can be removed by id first, then the new ones added.
      await store.mergeLogs('p', 'usage', [usage('g', T(7))], { remove: ['f', 'missing'] });
      expect(ids(await store.readLogs('p', 'usage'))).toEqual(['g']);
      await store.mergeLogs('p', 'usage', [usage('f', T(6))], { remove: ['g'] });
      expect(ids(await store.readLogs('p', 'usage'))).toEqual(['f']);
      // Kinds are kept apart; an error may have no group.
      await store.mergeLogs('p', 'error', [failure('x', T(6)), failure('y', T(6, 1), 'vip')]);
      await store.mergeLogs('p', 'test', [usage('t', T(6))]);
      expect((await store.readLogs('p', 'error')).map(log => [log.id, log.group])).toEqual([['x', null], ['y', 'vip']]);
      expect(ids(await store.readLogs('p', 'test'))).toEqual(['t']);
      expect(ids(await store.readLogs('p', 'usage'))).toEqual(['f']);
    });

    it('tells whether a provider still has New API rows under the panel’s own ids', async () => {
      await store.saveProvider(record('p'));
      expect(await store.hasOldLogIds('p')).toBe(false);
      expect(await store.hasOldLogIds('missing')).toBe(false);
      // New ids, another provider's id shape, and an error's old shape on a usage row or the other way round are not old.
      await store.mergeLogs('p', 'usage', [usage('p:r:req-1', T(1)), usage('p:k:0a1b2c', T(1)), usage('p2:5', T(1)), usage('p:5x', T(1)), usage('p:err:5', T(1))]);
      await store.mergeLogs('p', 'error', [failure('p:err:r:req-1:00ff', T(1)), failure('p:12', T(1)), failure('p:err:', T(1))]);
      expect(await store.hasOldLogIds('p')).toBe(false);
      for (const [kind, id] of [['usage', 'p:12'], ['test', 'p:3'], ['error', 'p:err:7']] as const) {
        await store.mergeLogs('p', kind, kind === 'error' ? [failure(id, T(2))] : [usage(id, T(2))]);
        expect(await store.hasOldLogIds('p')).toBe(true);
        await store.mergeLogs('p', kind, [], { remove: [id] });
        expect(await store.hasOldLogIds('p')).toBe(false);
      }
    });

    it('keeps the newest of each (group, model) and the newest overall, whatever their pair', async () => {
      await store.saveProvider(record('p'));
      const quiet = Array.from({ length: 4 }, (_, index) => usage(`q${index}`, T(1, index), 'g', 'quiet'));
      const busy = Array.from({ length: 30 }, (_, index) => usage(`b${String(index).padStart(2, '0')}`, T(2, 0, index), 'g', 'busy'));
      await store.mergeLogs('p', 'usage', [...quiet, ...busy], { keep: { perPair: 3, newest: 10 } });
      const kept = await store.readLogs('p', 'usage');
      expect(ids(kept.filter(log => log.model === 'quiet'))).toEqual(['q1', 'q2', 'q3']);
      expect(ids(kept.filter(log => log.model === 'busy'))).toEqual(busy.slice(-10).map(log => log.id));
      // Errors: only the newest overall.
      await store.mergeLogs('p', 'error', [failure('e1', T(1)), failure('e2', T(2), 'a'), failure('e3', T(3), 'b')], { keep: { perPair: 0, newest: 2 } });
      expect(ids(await store.readLogs('p', 'error'))).toEqual(['e2', 'e3']);
    });

    it('writes a large read in batches, and keeps what a panel sent that PostgreSQL cannot hold as is', async () => {
      await store.saveProvider(record('p'));
      const many = Array.from({ length: 1_234 }, (_, index) => usage(`l${String(index).padStart(5, '0')}`, new Date(Date.UTC(2026, 10, 1) + index * 60_000).toISOString(), `g${index % 7}`, `m${index % 5}`));
      await store.mergeLogs('p', 'usage', [...many, { ...many[0]!, outputTokens: 5 }]);
      const read = await store.readLogs('p', 'usage');
      expect(read).toHaveLength(1_234);
      expect(read[0]!.outputTokens).toBe(5);
      await store.mergeLogs('p', 'usage', [usage('nul', T(20), 'g', 'odd\u0000model')]);
      const odd = (await store.readLogs('p', 'usage', { limit: 1 }))[0]!;
      expect(odd.id).toBe('nul');
      expect(odd.model.startsWith('odd') && odd.model.endsWith('model')).toBe(true);
    }, 60_000);

    it('keeps price changes by id, newest first, for one provider or all', async () => {
      await store.saveProvider(record('p'));
      await store.saveProvider(record('q'));
      const change = (id: string, upstreamId: string, at: string, to = 2): StoredPriceChange => ({ id, upstreamId, foundAt: at, at, group: 'g', model: null, change: { kind: 'multiplier', from: 1, to }, evidence: ['logs'], silent: false, note: 'First request at the new multiplier.' });
      await store.savePriceChanges('p', [change('p1', 'p', T(1)), change('p2', 'p', T(3))]);
      await store.savePriceChanges('q', [change('q1', 'q', T(2))]);
      await store.savePriceChanges('p', [change('p1', 'p', T(1), 3)]);
      expect((await store.listPriceChanges('p')).map(item => [item.id, item.change.kind === 'multiplier' && item.change.to])).toEqual([['p2', 2], ['p1', 3]]);
      expect(ids(await store.listPriceChanges())).toEqual(['p2', 'q1', 'p1']);
    });

    it('saves settings only from the revision they were read at, one save at a time', async () => {
      const { revision, ...values } = await store.readSettings();
      expect(revision).toBe(0);
      const results = await Promise.allSettled([store.saveSettings({ ...values, usdPerCny: 7.2 }, 0), store.saveSettings({ ...values, usdPerCny: 7.4 }, 0)]);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { status: 409, code: 'SETTINGS_CHANGED' } });
      const saved = await store.readSettings();
      expect(saved.revision).toBe(1);
      const next: DashboardSettings = await store.saveSettings({ ...values, usdPerCny: 6.9, mappings: { 'claude-x': 'anthropic/claude-x' } }, 1);
      expect(next).toMatchObject({ revision: 2, usdPerCny: 6.9, mappings: { 'claude-x': 'anthropic/claude-x' } });
      expect(await store.readSettings()).toEqual(next);
      await expect(store.saveSettings(values, 1)).rejects.toMatchObject({ status: 409, code: 'SETTINGS_CHANGED' });
    });

    it('keeps your choices', async () => {
      expect(await store.readChoices()).toBeUndefined();
      await store.saveChoices({ accountGroups: { 107: { upstreamId: 'p', group: 'vip' } }, groupSplits: {} });
      expect(await store.readChoices()).toEqual({ accountGroups: { 107: { upstreamId: 'p', group: 'vip' } }, groupSplits: {} });
    });

    it('keeps everything a provider’s pages need through the services: create, sync, edit, speed test and settings', async () => {
      const service = new UpstreamService(store, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
      const input: UpstreamInput = {
        name: 'Fresh Relay', platform: 'newapi', baseUrl: 'https://fresh-relay.example', website: '', routes: [{ url: 'https://cf.fresh-relay.example', label: 'CF' }], preferredRoute: null,
        auth: { method: 'access_token', userId: '7', accessToken: 'fixture-token-1234' },
        funding: { unit: 'CNY', unitsPerRawUnit: 1, basis: 'average', purchases: [{ paid: { amount: 73, currency: 'CNY' }, received: 10 }] }, notes: '',
      };
      const created = await service.create(input);
      // Create starts a sync, an icon look-up and a free speed test; each must be kept.
      await vi.waitFor(async () => {
        const detail = await service.detail(created.id);
        expect(detail.upstream.lastSync.status).toBe('ok');
        expect((await store.getProvider(created.id))!.iconCheckedAt).not.toBeNull();
        expect(detail.upstream.routes.every(route => route.test)).toBe(true);
      }, { timeout: 15_000 });
      const synced = await service.sync(created.id);
      expect(synced.prices.length).toBeGreaterThan(0);
      await service.update(created.id, { ...input, name: 'Fresh Relay 2', auth: { method: 'access_token', userId: '7', accessToken: 'fixture-token-5678' }, notes: 'Edited' });
      await service.testRoutes(created.id, 'quick');
      const { revision, ...values } = await store.readSettings();
      await store.saveSettings({ ...values, usdPerCny: 7 }, revision);

      // A second service on the same store, as after a restart, shows the same.
      const second = open();
      const again = new UpstreamService(second, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
      const detail = await again.detail(created.id);
      expect(detail).toEqual(await service.detail(created.id));
      expect(detail.upstream).toMatchObject({ name: 'Fresh Relay 2', notes: 'Edited', auth: { method: 'access_token', userId: '7', tokenHint: '…5678' } });
      expect(detail.upstream.usdPerUnit).toBeCloseTo(73 / 7 / 10, 4);
      expect(detail.upstream.routes.map(route => route.test?.mode)).toEqual(['quick', 'quick']);
      expect(await again.list()).toEqual(await service.list());
      expect(await again.logs(created.id, {})).toEqual(await service.logs(created.id, {}));
      expect(await again.changes()).toEqual(await service.changes());
      const stored = await store.readCredentials(created.id);
      expect(stored).toMatch(/^v1\./);
      expect(stored).not.toContain('fixture-token');
      if (second !== store) await second.close();
    }, 60_000);

    it('gives the demo the same pages as the memory store', async () => {
      const now = Date.UTC(2026, 10, 30, 18);
      const make = (on: UpstreamStore) => new UpstreamService(on, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
      const here = make(store), reference = make(new MemoryUpstreamStore());
      await here.seed(now);
      await reference.seed(now);
      expect(timeless(await here.list())).toEqual(timeless(await reference.list()));
      expect(await here.changes()).toEqual(await reference.changes());
      expect(await here.errorPanels()).toEqual(await reference.errorPanels());
      for (const { id } of await reference.list()) {
        const detail = await reference.detail(id);
        expect(timeless(await here.detail(id))).toEqual(timeless(detail));
        expect(await here.logs(id, {})).toEqual(await reference.logs(id, {}));
        for (const price of detail.prices.slice(0, 3)) expect(await here.priceHistory(id, price.group, price.model)).toEqual(await reference.priceHistory(id, price.group, price.model));
      }
    }, 120_000);

    it('keeps your choices, what was made here and the change log through OwnService and the change service', async () => {
      const now = Date.UTC(2026, 10, 30, 18);
      // The demo's parts on this store; a change made the way the dashboard makes it (executor, sample Sub2API and panels).
      const w = await changesWorld(now, { store });
      await w.own.setAccountGroup('107', { upstreamId: 'lumen-api', group: 'vip' });
      const groupId = (await w.own.platform()).groups.find(group => group.name === 'claude-max')!.id;
      const change = await w.apply({ kind: 'setup', upstreamId: 'lumen-api', group: 'svip', groupId, models: ['claude-sonnet-5-5'], start: 'shared' });
      expect(change.state).toBe('applied');
      // A second BFF (another store connection) on the same Sub2API sees all of it.
      const second = open();
      const again = new OwnService(new UpstreamService(second, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0)), () => 0, { gateway: () => new DemoOwnGateway(w.fake), demo: true, now: w.now });
      await again.refresh(now, true);
      const accounts = (await again.platform()).accounts;
      expect(accounts.find(account => account.id === '107')!.match).toMatchObject({ upstreamId: 'lumen-api', group: 'vip', groupSource: 'manual' });
      expect(accounts.find(account => account.name.startsWith('lumen-api-svip-claude-max-'))!.madeHere).toMatchObject({ models: ['claude-sonnet-5-5'] });
      expect((await second.listChanges()).map(item => item.id)).toEqual([change.id]);
      expect((await second.listMadeItems()).filter(item => item.state === 'account')).toHaveLength(1);
      expect((await w.undo(change.id)).state).toBe('undone');
      expect((await second.listMadeItems()).filter(item => item.state !== 'removed')).toEqual([]);
      expect((await second.getChange(change.id))!.state).toBe('undone');
      if (second !== store) await second.close();
    }, 120_000);

    it('keeps what the review fixes write: a set-up key after its account went, a change nothing is left of, a late test key left over', async () => {
      const now = Date.UTC(2026, 10, 30, 18);
      const w = await changesWorld(now, { store });
      // The provider's Check again after the set-up's account was deleted by hand: the key stays, as a key.
      const setup = await w.apply({ kind: 'setup', upstreamId: 'lumen-api', group: 'svip', groupId: '12', models: ['claude-sonnet-5-5'], start: 'main' });
      const item = (await store.listMadeItems()).find(entry => entry.changeId === setup.id)!;
      await w.fake.request('DELETE', `admin/accounts/${item.accountId}`);
      expect((await w.changes.checkMade(w.scope, 'lumen-api')).map(entry => entry.kind)).toEqual(['key', 'change']);
      expect((await store.listMadeItems()).find(entry => entry.id === item.id)).toMatchObject({ state: 'key', keyId: item.keyId });
      expect((await w.undo(setup.id)).state).toBe('undone');
      // An address switch whose account was deleted by hand: finished by Check again.
      const moved = await w.apply({ kind: 'accounts_route', accountIds: ['102'], url: 'https://hk.harbor-relay.example' });
      await w.fake.request('DELETE', 'admin/accounts/102');
      expect(await w.changes.checkMade(w.scope, 'harbor-relay')).toEqual([]);
      expect(await store.getChange(moved.id)).toMatchObject({ state: 'undone', message: expect.stringMatching(/^Nothing was left to undo/) });
      // A price test whose key showed up after its reply was lost: left over once Check again finds it.
      const plan = await w.service.probePlan('orbit-gate');
      const items = plan.candidates.filter(entry => entry.reason === 'missing').slice(0, 1).map(({ group, model }) => ({ group, model }));
      const preview = await w.changes.testPlan(w.scope, 'price_test', 'orbit-gate', { items, maxSpendUsd: 0.5 });
      w.panels.failNext({ upstreamId: 'orbit-gate', method: 'POST', path: '/api/token/', as: 'timeout', applied: true, appearAfterMs: 30_000 });
      const result = await w.changes.test(w.scope, 'price_test', 'orbit-gate', { items, maxSpendUsd: 0.5, planHash: preview.hash, clientToken: w.token() }) as { changeId: string };
      w.tick(31_000);
      expect(await w.changes.check(w.scope, result.changeId, { clientToken: w.token() })).toMatchObject({ state: 'final', actions: expect.objectContaining({ cleanUp: true }) });
      expect((await store.listMadeItems()).filter(entry => entry.changeId === result.changeId)).toEqual([expect.objectContaining({ state: 'leftover', hasSealedKey: false })]);
      expect((await w.undo(result.changeId)).state).toBe('undone');
      expect((await store.listMadeItems()).filter(entry => entry.state !== 'removed')).toEqual([]);
    }, 120_000);

    // ------------------------------------------------ Stage 3 (design 10)

    const stage3Change = (id: string, extra: Partial<ChangeRecord> = {}): ChangeRecord => ({
      id, runId: 'run-a', clientToken: null, adminId: '1', adminName: 'Admin', kind: 'model_routing', state: 'applying', at: T(4), updatedAt: T(4),
      title: `Change ${id}`, detail: '', request: { kind: 'model_routing' }, hash: '0'.repeat(64), warnings: [], upstreamIds: ['p'], groupIds: ['11'], targets: [], undoneAt: null,
      steps: [{ position: 0, op: { kind: 'own.setSchedulable', accountId: '7', accountName: 'a', before: true, after: false, groupIds: ['11'] }, state: 'planned', updatedAt: T(4), run: 'apply', attempt: 1 }],
      ...extra,
    });
    const made = (id: string, changeId: string, extra: Partial<MadeItem> = {}): MadeItem => ({
      id, changeId, upstreamId: 'p', purpose: 'setup', accountId: null, keyId: 'k1', state: 'key', data: { keyName: 'kr-x', keyHint: 'sk-…ab12', createdAt: T(4) }, ...extra,
    });

    it('reads only the tab counts, ongoing changes, unfinished changes and cleanup alerts for Overview', async () => {
      for (const state of ['applied', 'applying', 'stopped', 'unknown', 'undo_stopped', 'undoing', 'final'] as const) {
        await store.createChange(stage3Change(state, { state, runId: 'r', message: state === 'stopped' ? 'Review' : null }));
      }
      const item = made('final:0', 'final', { state: 'leftover', purpose: 'price_test' });
      await store.saveStep('final', 'r', 'apply', 1, 0, stage3Change('x').steps[0]!, { item, keySealed: 'fixture' });
      expect(await store.changeSummary()).toEqual({ total: 7, unfinished: ['stopped', 'unknown', 'undo_stopped'] });
      const alerts = await store.changeAlerts();
      expect(alerts.map(row => row.id)).toEqual(['final', 'undoing', 'undo_stopped', 'unknown', 'stopped', 'applying']);
      expect(alerts[0]).toEqual({ id: 'final', state: 'final', title: expect.any(String), message: null, leftover: [{ upstreamId: 'p', name: 'kr-x' }] });
      expect(alerts[4]).toMatchObject({ message: 'Review', leftover: [] });
    });

    it('keeps Stage 3 changes with their steps, writes only for the run that holds them, and keeps a click’s token once', async () => {
      await store.createChange(stage3Change('c-one', { clientToken: 'click-000000000001' }));
      await expect(store.createChange(stage3Change('c-one'))).rejects.toMatchObject({ status: 409, code: 'CHANGE_EXISTS' });
      await expect(store.createChange(stage3Change('c-two', { clientToken: 'click-000000000001' }))).rejects.toMatchObject({ status: 409, code: 'CLIENT_TOKEN_USED' });
      const step = (state: 'sent' | 'done') => ({ position: 0, op: stage3Change('x').steps[0]!.op, state, updatedAt: T(4, 1), ...(state === 'sent' ? { sentAt: T(4, 1) } : { result: { id: '7' } }) });
      expect(await store.saveStep('c-one', 'run-a', 'apply', 1, 0, step('sent'))).toBe(true);
      // Another run id writes nothing.
      expect(await store.saveStep('c-one', 'run-b', 'apply', 1, 0, step('done'))).toBe(false);
      expect(await store.saveChange({ ...stage3Change('c-one'), state: 'applied' }, 'run-b')).toBe(false);
      const loaded = (await store.getChange('c-one'))!;
      expect(loaded).toMatchObject({ state: 'applying', clientToken: 'click-000000000001' });
      expect(loaded.steps).toEqual([expect.objectContaining({ position: 0, run: 'apply', attempt: 1, state: 'sent', sentAt: T(4, 1) })]);
      // A new run takes it over from the run that holds it; the old one can no longer write.
      expect(await store.saveChange({ ...loaded, runId: 'run-c', state: 'undoing' }, 'run-a')).toBe(true);
      expect(await store.saveStep('c-one', 'run-a', 'apply', 1, 0, step('done'))).toBe(false);
      expect(await store.saveStep('c-one', 'run-c', 'undo', 1, 0, step('done'))).toBe(true);
      expect((await store.getChange('c-one'))!.steps.map(item => `${item.run}:${item.attempt}:${item.state}`)).toEqual(['apply:1:sent', 'undo:1:done']);
      expect((await store.listOpenChanges()).map(item => item.id)).toEqual(['c-one']);
      expect((await store.changeByClientToken('1', 'click-000000000001'))?.id).toBe('c-one');
      expect(await store.changeByClientToken('2', 'click-000000000001')).toBeUndefined();
      expect((await store.listChanges()).map(item => item.id)).toEqual(['c-one']);
    });

    it('keeps a made item’s sealed key in a column of its own, out of every list, until it is cleared', async () => {
      await store.createChange(stage3Change('c-made'));
      const step = { position: 0, op: stage3Change('x').steps[0]!.op, state: 'done' as const, updatedAt: T(4, 1) };
      expect(await store.saveStep('c-made', 'run-a', 'apply', 1, 0, step, { item: made('c-made:0', 'c-made'), keySealed: 'k1.sealed-secret' })).toBe(true);
      // Left out, the sealed key is kept; the item's fields change.
      await store.saveStep('c-made', 'run-a', 'apply', 1, 0, step, { item: made('c-made:0', 'c-made', { accountId: '700', state: 'account' }) });
      expect(await store.listMadeItems()).toEqual([expect.objectContaining({ id: 'c-made:0', accountId: '700', state: 'account', hasSealedKey: true })]);
      expect(JSON.stringify(await store.listMadeItems())).not.toContain('k1.sealed');
      expect(JSON.stringify(await store.listChanges())).not.toContain('k1.sealed');
      expect(await store.readMadeKey('c-made:0')).toBe('k1.sealed-secret');
      await store.clearMadeKey('c-made:0');
      expect(await store.readMadeKey('c-made:0')).toBeUndefined();
      // Null clears it too.
      await store.saveStep('c-made', 'run-a', 'apply', 1, 0, step, { item: made('c-made:1', 'c-made'), keySealed: 'k1.other' });
      await store.saveStep('c-made', 'run-a', 'apply', 1, 0, step, { item: made('c-made:1', 'c-made'), keySealed: null });
      expect(await store.readMadeKey('c-made:1')).toBeUndefined();
    });

    it('sets one account’s chosen key without touching the others', async () => {
      await store.saveChoices({ accountGroups: { '9': { upstreamId: 'p', group: 'g' } }, groupSplits: {}, accountKeys: { '1': { upstreamId: 'p', key: 'k-1', name: 'one', at: T(1) } } });
      await store.setAccountKeyChoice('2', { upstreamId: 'p', key: 'k-2', name: 'two', at: T(2) });
      await store.setAccountKeyChoice('1', null);
      expect(await store.readChoices()).toEqual({ accountGroups: { '9': { upstreamId: 'p', group: 'g' } }, groupSplits: {}, accountKeys: { '2': { upstreamId: 'p', key: 'k-2', name: 'two', at: T(2) } } });
    });

    it('starts the choices from the fallback when none were saved', async () => {
      await store.setAccountKeyChoice('2', { upstreamId: 'p', key: 'k-2', name: null, at: T(2) }, { accountGroups: { '9': { upstreamId: 'p', group: 'g' } }, groupSplits: {} });
      expect(await store.readChoices()).toEqual({ accountGroups: { '9': { upstreamId: 'p', group: 'g' } }, groupSplits: {}, accountKeys: { '2': { upstreamId: 'p', key: 'k-2', name: null, at: T(2) } } });
    });

    it('reserves a test’s whole cap against today’s budgets, refuses what does not fit, and settles to what was spent', async () => {
      const reserve = (changeId: string, upstreamId: string, wantUsd: number, day = '2026-12-04') => store.reserveSpend({ changeId, upstreamId, day, wantUsd, minUsd: 0.05, perProviderDayUsd: 2, globalDayUsd: 3, at: T(4) });
      expect(await reserve('t1', 'p', 1.5)).toEqual({ ok: true, capUsd: 1.5 });
      // The provider has $0.50 left today: the cap is cut to it.
      expect(await reserve('t2', 'p', 1)).toEqual({ ok: true, capUsd: 0.5 });
      expect(await reserve('t3', 'p', 1)).toEqual({ ok: false, providerLeftUsd: 0, globalLeftUsd: 1 });
      await store.settleSpend('t1', 'p', 0.25);
      expect(await store.spendToday('2026-12-04')).toEqual({ globalUsd: 0.75, byProvider: { p: 0.75 } });
      // The global budget: $2.25 left; another provider gets at most that.
      expect(await reserve('t4', 'q', 5)).toEqual({ ok: true, capUsd: 2 });
      expect(await reserve('t5', 'r', 1)).toEqual({ ok: true, capUsd: 0.25 });
      expect(await reserve('t6', 'r', 1)).toEqual({ ok: false, providerLeftUsd: 1.75, globalLeftUsd: 0 });
      // Another day starts again.
      expect(await reserve('t7', 'p', 1, '2026-12-05')).toEqual({ ok: true, capUsd: 1 });
      expect((await store.spendToday('2026-12-05')).globalUsd).toBe(1);
    });

    it('settles a test to what the panel showed; a charge not known yet counts only what is known, and is listed until settled', async () => {
      expect(await store.reserveSpend({ changeId: 'p1', upstreamId: 'p', day: '2026-12-04', wantUsd: 0.5, minUsd: 0.01, perProviderDayUsd: 2, globalDayUsd: 3, at: T(4) })).toEqual({ ok: true, capUsd: 0.5 });
      expect(await store.openReservations()).toEqual([expect.objectContaining({ changeId: 'p1', upstreamId: 'p', state: 'reserved', reservedUsd: 0.5, pending: false })]);
      await store.settleSpend('p1', 'p', 0.01, true);
      // The cap no longer counts: only the $0.01 the panel showed.
      expect(await store.spendToday('2026-12-04')).toEqual({ globalUsd: 0.01, byProvider: { p: 0.01 } });
      expect(await store.openReservations()).toEqual([]);
      expect(await store.pendingSpend('p', '2026-12-01')).toEqual([expect.objectContaining({ changeId: 'p1', day: '2026-12-04', spentUsd: 0.01, state: 'settled', pending: true })]);
      expect(await store.pendingSpend('p', '2026-12-05')).toEqual([]);
      expect(await store.pendingSpend('q', '2026-12-01')).toEqual([]);
      await store.settleSpend('p1', 'p', 0.03);
      expect(await store.pendingSpend('p', '2026-12-01')).toEqual([]);
      expect((await store.spendToday('2026-12-04')).globalUsd).toBeCloseTo(0.03, 10);
    });

    it('holds one write lock, names its holder, and gives it up on release', async () => {
      const holder = { adminId: '1', adminName: 'Admin', title: 'A change', since: T(4) };
      const lease = (await store.tryWriteLock(holder))!;
      expect(lease).toBeTruthy();
      expect(await lease.alive()).toBe(true);
      expect(await store.tryWriteLock({ ...holder, adminName: 'Other' })).toBeNull();
      expect(await store.writeLockHolder()).toEqual(holder);
      await lease.release();
      await lease.release();
      expect(await lease.alive()).toBe(false);
      expect(await store.writeLockHolder()).toBeUndefined();
      const again = (await store.tryWriteLock({ ...holder, adminName: 'Other' }))!;
      expect(again).toBeTruthy();
      await again.release();
    });

    it.skipIf(kind !== 'postgres')('shares the write lock between stores, lets 4 other calls through while it is held, and marks it lost when its connection drops', async () => {
      const holder = { adminId: '1', adminName: 'Admin', title: 'A change', since: T(4) };
      const other = open() as PostgresUpstreamStore;
      try {
        const lease = (await store.tryWriteLock(holder))!;
        expect(await other.tryWriteLock(holder)).toBeNull();
        expect(await other.writeLockHolder()).toEqual(holder);
        // The lock holds one of the store's 4 connections: other calls still run, 4 at once.
        await Promise.all([store.listChanges(), store.listMadeItems(), store.readSettings(), store.spendToday('2026-12-04')]);
        // Its connection is ended from outside: the lease turns lost, without crashing anything, and release does not throw.
        await root!.query(`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND objid = ${WRITE_LOCK} AND granted`);
        await vi.waitFor(async () => expect(await lease.alive()).toBe(false));
        expect(lease.lost).toBe(true);
        await lease.release();
        const next = (await other.tryWriteLock({ ...holder, adminName: 'Other' }))!;
        expect(next).toBeTruthy();
        await next.release();
      } finally { await other.close(); }
    }, 30_000);

    // ------------------------------------------------ Stage 4: background work (design 3.0, 3.4, 3.5)

    const runner = (pid: number) => ({ pid, host: `host-${pid}`, startedAt: T(5) });

    it('holds one runner lock, shared by every store on the database, and gives it up on release', async () => {
      const other = open();
      try {
        const lease = (await store.tryRunnerLock(runner(1)))!;
        expect(lease.holder).toEqual(runner(1));
        expect(await lease.alive()).toBe(true);
        // Another scheduler, on this store or another one on the same database, gets no lease.
        expect(await store.tryRunnerLock(runner(2))).toBeNull();
        expect(await other.tryRunnerLock(runner(3))).toBeNull();
        await lease.release();
        await lease.release();
        expect(await lease.alive()).toBe(false);
        expect(lease.lost).toBe(false);
        const next = (await other.tryRunnerLock(runner(3)))!;
        expect(next.holder.pid).toBe(3);
        expect(await next.alive()).toBe(true);
        expect(await store.tryRunnerLock(runner(1))).toBeNull();
        await next.release();
      } finally { if (other !== store) await other.close(); }
    }, 30_000);

    it.skipIf(kind !== 'memory')('marks the memory runner lock lost on request, and lets another take it', async () => {
      const memory = store as MemoryUpstreamStore;
      const lease = (await memory.tryRunnerLock(runner(1)))!;
      memory.loseRunnerLock();
      expect(lease.lost).toBe(true);
      expect(await lease.alive()).toBe(false);
      const next = (await memory.tryRunnerLock(runner(2)))!;
      expect(next).toBeTruthy();
      // The lost lease's release does not free the new one.
      await lease.release();
      expect(await next.alive()).toBe(true);
      await next.release();
    });

    it.skipIf(kind !== 'postgres')('holds the runner lock on a connection of its own, outside the pool and its 4 slots, and marks it lost when that connection drops', async () => {
      const postgres = store as PostgresUpstreamStore;
      const other = open() as PostgresUpstreamStore;
      let otherClosed = false;
      try {
        const pooled = postgres.pool.totalCount;
        const lease = (await postgres.tryRunnerLock(runner(1)))!;
        // Not a pool connection, and no slot of the gate is taken while it is held.
        expect(postgres.pool.totalCount).toBe(pooled);
        expect((postgres as unknown as { gate: { active: number } }).gate.active).toBe(0);
        const holders = await root!.query<{ application_name: string }>(`SELECT activity.application_name FROM pg_locks AS lock JOIN pg_stat_activity AS activity ON activity.pid = lock.pid
          WHERE lock.locktype = 'advisory' AND lock.objid = ${RUNNER_LOCK} AND lock.granted`);
        expect(holders.rows.map(row => row.application_name)).toEqual(['kineticrouter-upstreams-runner']);
        // With the write lock holding one slot too, 4 other calls still run at once.
        const write = (await postgres.tryWriteLock({ adminId: '1', adminName: 'Admin', title: 'A change', since: T(5) }))!;
        await Promise.all([postgres.listChanges(), postgres.listMadeItems(), postgres.readSettings(), postgres.readBackgroundStatus()]);
        await write.release();
        // Its connection is ended from outside: the lease turns lost, nothing crashes, and release does not throw.
        await root!.query(`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND objid = ${RUNNER_LOCK} AND granted`);
        await vi.waitFor(async () => expect(await lease.alive()).toBe(false));
        expect(lease.lost).toBe(true);
        await lease.release();
        // Closing a store ends a runner lock it still holds, so another BFF can take it.
        const held = (await other.tryRunnerLock(runner(2)))!;
        expect(held).toBeTruthy();
        await other.close();
        otherClosed = true;
        await vi.waitFor(async () => {
          const next = await postgres.tryRunnerLock(runner(1));
          expect(next).not.toBeNull();
          await next!.release();
        });
        expect(held.lost).toBe(true);
      } finally { if (!otherClosed) await other.close(); }
    }, 30_000);

    it.skipIf(kind !== 'postgres')('accepts the background state key after moving on from the Stage 3 constraint, keeping what was saved', async () => {
      const legacy = `kr_upstreams_test_${randomUUID().replaceAll('-', '')}`;
      await root!.query(`CREATE SCHEMA ${legacy}`);
      const old = new PostgresUpstreamStore(database!, { searchPath: legacy });
      try {
        // The table as Stage 3 made it, with saved settings.
        await root!.query(`CREATE TABLE ${legacy}.kr_upstreams_state (
          key text PRIMARY KEY CHECK (key IN ('settings','choices','write_lock')), revision integer NOT NULL, data jsonb NOT NULL)`);
        const values = { usdPerCny: 7, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
        await root!.query(`INSERT INTO ${legacy}.kr_upstreams_state(key,revision,data) VALUES('settings',3,$1::jsonb)`, [JSON.stringify(values)]);
        await expect(root!.query(`INSERT INTO ${legacy}.kr_upstreams_state(key,revision,data) VALUES('background',0,'{}')`)).rejects.toMatchObject({ code: '23514' });
        await old.saveBackgroundStatus({ runnerAt: T(5) });
        expect(await old.readBackgroundStatus()).toMatchObject({ runnerAt: T(5) });
        expect(await old.readSettings()).toEqual({ ...values, revision: 3 });
        const check = await root!.query<{ definition: string }>(`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
          WHERE conname = 'kr_upstreams_state_key_check' AND conrelid = '${legacy}.kr_upstreams_state'::regclass`);
        expect(check.rows.map(row => row.definition)).toEqual([expect.stringContaining('background')]);
        // Still only the known keys.
        await expect(root!.query(`INSERT INTO ${legacy}.kr_upstreams_state(key,revision,data) VALUES('other',0,'{}')`)).rejects.toMatchObject({ code: '23514' });
        // A second start leaves the constraint as it is.
        const again = new PostgresUpstreamStore(database!, { searchPath: legacy });
        try { await again.health(); expect(await again.readBackgroundStatus()).toMatchObject({ runnerAt: T(5) }); } finally { await again.close(); }
      } finally {
        await old.close();
        if (!/^kr_upstreams_test_[a-f0-9]{32}$/.test(legacy)) throw new Error('Unsafe test schema');
        await root!.query(`DROP SCHEMA IF EXISTS ${legacy} CASCADE`);
      }
    }, 30_000);

    it('keeps the background status for the pages, merging the fields each write gives', async () => {
      expect(await store.readBackgroundStatus()).toEqual(emptyBackgroundStatus());
      await store.saveBackgroundStatus({ runnerAt: T(5) });
      const own = { lastOkAt: T(5), failingSince: null, failure: null, opsRefused: { requestErrors: 403, upstreamErrors: null } };
      await store.saveBackgroundStatus({ own });
      await store.saveBackgroundStatus({ runnerAt: T(5, 0, 1), lastRetentionAt: T(5) });
      const read = await store.readBackgroundStatus();
      expect(read).toEqual({ runnerAt: T(5, 0, 1), lastRetentionAt: T(5), own });
      read.own.lastOkAt = 'changed, not saved';
      expect((await store.readBackgroundStatus()).own.lastOkAt).toBe(T(5));
      // `own` is replaced as a whole; the other fields stay.
      const failing = { lastOkAt: T(5), failingSince: T(6), failure: { kind: 'key_refused' as const, status: 401 }, opsRefused: { requestErrors: null, upstreamErrors: null } };
      await store.saveBackgroundStatus({ own: failing });
      expect(await store.readBackgroundStatus()).toEqual({ runnerAt: T(5, 0, 1), lastRetentionAt: T(5), own: failing });
      // Every BFF on the database reads the same status.
      const other = open();
      try { expect((await other.readBackgroundStatus()).own.failingSince).toBe(T(6)); } finally { if (other !== store) await other.close(); }
    });

    it('drops your Sub2API’s traffic older than 7 days with no read in between, and moves no cursor', async () => {
      const MINUTE = 60_000, DAY = 86_400_000;
      const t0 = Date.UTC(2026, 10, 30, 18);
      const at = (time: number) => new Date(time).toISOString();
      const request = (id: string, time: number): OwnUsage => ({ id, at: at(time), groupId: '11', accountId: '101', model: 'claude-x', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 0.01 });
      const error = (id: string, time: number): OwnError => ({ id, at: at(time), groupId: '11', accountId: '101', model: 'claude-x', status: 502, type: 'upstream_error', message: 'x' });
      const cursors = await store.ingestOwnTraffic({
        now: at(t0), usage: { rows: [request('old', t0 - 2 * DAY), request('new', t0 - 5 * MINUTE)], from: at(t0 - 7 * DAY), complete: true },
        requestErrors: { rows: [error('e-old', t0 - 2 * DAY), error('e-new', t0 - 5 * MINUTE)], from: at(t0 - 7 * DAY), complete: true },
      });
      expect(await store.pruneOwnTraffic(t0)).toBe(0);
      // 6 days on, nobody read: the total and the failure of 2 days before go; the raw request kept stays (it tells a request read again).
      expect(await store.pruneOwnTraffic(t0 + 6 * DAY)).toBe(2);
      const traffic = await store.readOwnTraffic('');
      expect(traffic.totals.map(total => total.lastAt)).toEqual([at(t0 - 5 * MINUTE)]);
      expect(traffic.requests.map(item => item.id)).toEqual(['new']);
      expect(traffic.requestErrors.map(item => item.id)).toEqual(['e-new']);
      expect(traffic.cursors).toEqual(cursors);
      // So a later read that brings it again still counts it once.
      await store.ingestOwnTraffic({ now: at(t0 + MINUTE), usage: { rows: [request('new', t0 - 5 * MINUTE)], from: at(t0 - 14 * MINUTE), complete: true } });
      expect((await store.readOwnTraffic('')).totals.reduce((sum, total) => sum + total.requests, 0)).toBe(1);
      expect(await store.pruneOwnTraffic(t0 + 8 * DAY)).toBe(2);
      expect(await store.readOwnTraffic('')).toMatchObject({ totals: [], requestErrors: [], upstreamErrors: [] });
    });

    it('drops price changes before a time, of every provider', async () => {
      await store.saveProvider(record('p'));
      await store.saveProvider(record('q'));
      const change = (id: string, upstreamId: string, at: string): StoredPriceChange => ({ id, upstreamId, foundAt: at, at, group: 'g', model: null, change: { kind: 'multiplier', from: 1, to: 2 }, evidence: ['sync'], silent: false });
      await store.savePriceChanges('p', [change('p-old', 'p', T(1)), change('p-new', 'p', T(10))]);
      await store.savePriceChanges('q', [change('q-old', 'q', T(2))]);
      expect(await store.prunePriceChanges(T(5))).toBe(2);
      expect(ids(await store.listPriceChanges())).toEqual(['p-new']);
      expect(await store.prunePriceChanges(T(5))).toBe(0);
    });

    it('drops only test spend settled in full before a day, never a reservation or spend still pending', async () => {
      const reserve = (changeId: string, day: string) => store.reserveSpend({ changeId, upstreamId: 'p', day, wantUsd: 0.1, minUsd: 0.01, perProviderDayUsd: 100, globalDayUsd: 100, at: T(1) });
      for (const [changeId, day] of [['settled-old', '2026-08-01'], ['pending-old', '2026-08-01'], ['reserved-old', '2026-08-01'], ['settled-new', '2026-11-30']] as const) {
        expect(await reserve(changeId, day)).toMatchObject({ ok: true });
      }
      await store.settleSpend('settled-old', 'p', 0.05);
      await store.settleSpend('pending-old', 'p', 0.02, true);
      await store.settleSpend('settled-new', 'p', 0.03);
      expect(await store.pruneSpend('2026-09-01')).toBe(1);
      // What is left of that day: the pending charge and the running reservation.
      expect((await store.spendToday('2026-08-01')).globalUsd).toBeCloseTo(0.12, 10);
      expect(await store.pendingSpend('p', '2026-01-01')).toEqual([expect.objectContaining({ changeId: 'pending-old' })]);
      expect(await store.openReservations()).toEqual([expect.objectContaining({ changeId: 'reserved-old' })]);
      expect((await store.spendToday('2026-11-30')).globalUsd).toBeCloseTo(0.03, 10);
      expect(await store.pruneSpend('2026-09-01')).toBe(0);
    });

    it('trims the oldest finished changes beyond the newest CHANGE_LOG_KEPT, never one that can be undone or is unfinished', async () => {
      await store.createChange(stage3Change('keep-applied', { state: 'applied', runId: 'r' }));
      await store.createChange(stage3Change('keep-stopped', { state: 'stopped', runId: 'r' }));
      await store.createChange(stage3Change('trim-failed', { state: 'failed', runId: 'r' }));
      await store.createChange(stage3Change('keep-final', { state: 'final', runId: 'r', kind: 'price_test' }));
      // A finished test whose key was left over is kept until it is cleaned up.
      await store.saveStep('keep-final', 'r', 'apply', 1, 0, stage3Change('x').steps[0]!, { item: made('keep-final:0', 'keep-final', { state: 'leftover', purpose: 'price_test' }) });
      for (let index = 0; index < CHANGE_LOG_KEPT; index++) await store.createChange(stage3Change(`n${String(index).padStart(4, '0')}`, { state: 'undone', runId: 'r' }));
      const ids = (await store.listChanges()).map(item => item.id);
      expect(ids.slice(0, 3)).toEqual(['keep-applied', 'keep-stopped', 'keep-final']);
      expect(ids).not.toContain('trim-failed');
      expect(ids).toHaveLength(CHANGE_LOG_KEPT);
    }, 120_000);
  });
}

describe('the PostgreSQL store without a database', () => {
  it('answers 503 with what to set when no database is configured, and starts nothing', async () => {
    const store = new PostgresUpstreamStore('');
    expect(store.configured).toBe(false);
    await expect(store.listProviders()).rejects.toMatchObject({ status: 503, code: 'UPSTREAMS_DATABASE_MISSING', message: expect.stringContaining('UPSTREAMS_DATABASE_URL') });
    await expect(store.saveSettings({ usdPerCny: 7, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} }, 0)).rejects.toMatchObject({ status: 503 });
    await store.close();
  });

  it('answers 503 when the database cannot be reached, without saying why', async () => {
    // Nothing listens on port 1 of this machine.
    const store = new PostgresUpstreamStore('postgresql://upstreams@127.0.0.1:1/none');
    await expect(store.health()).rejects.toMatchObject({ status: 503, code: 'UPSTREAMS_STORAGE_UNAVAILABLE', message: 'The provider dashboard’s storage is unavailable. Try again shortly.' });
    await store.close();
  }, 15_000);
});
