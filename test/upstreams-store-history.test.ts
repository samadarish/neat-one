import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Platform } from '@kineticrouter/portal-contract/upstreams';
import { originOf } from '@kineticrouter/upstream-client';
import { authSummary } from '../apps/bff/src/upstreams/connection';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import { PostgresUpstreamStore } from '../apps/bff/src/upstreams/postgres-store';
import { USAGE_LOGS_NEWEST } from '../apps/bff/src/upstreams/price-history';
import { createCredentialBox, openCredentials, sealCredentials, type CredentialBox } from '../apps/bff/src/upstreams/secrets';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type StoredAuth, type UpstreamRecord, type UpstreamStore } from '../apps/bff/src/upstreams/store';
import { runSync } from '../apps/bff/src/upstreams/sync';
import { TransportError, type ReadOptions, type TransportTarget, type UpstreamTransport } from '../apps/bff/src/upstreams/transport';

/**
 * Price changes and history survive real syncing, where each read brings only
 * what is new, and sealed sign-ins. Live code runs against fake panels that
 * answer like New API and One API and honour `since`; nothing is contacted.
 */
const database = process.env.TEST_UPSTREAMS_DATABASE_URL || process.env.TEST_ANALYTICS_DATABASE_URL;
const KEY = 'k'.repeat(24) + '-current-key-for-tests';
const OLD_KEY = 'o'.repeat(24) + '-previous-key-for-tests';
const HOUR = 3_600_000;
const day = (date: number, hour = 0) => Date.UTC(2026, 10, date, hour);
const iso = (time: number) => new Date(time).toISOString();
const token: StoredAuth = { method: 'access_token', userId: '1', accessToken: 'token-for-tests-1234' };

type Row = { id: number; at: number; group: string; model: string; ratio: number; groupRatio: number; factors: boolean; key?: string };

/** A panel whose requests the test writes, answering a read only with what is newer than `since` (and the request at `since` itself). */
abstract class FakePanel {
  rows: Row[] = [];
  reads: ReadOptions[] = [];
  groupRatio = 1;
  private nextId = 1;
  log(at: number, ratio: number, options: Partial<Pick<Row, 'model' | 'group' | 'factors' | 'key'>> = {}) {
    this.rows.push({ id: this.nextId++, at, group: options.group ?? this.group, model: options.model ?? 'm', ratio, groupRatio: this.groupRatio, factors: options.factors ?? true, ...(options.key ? { key: options.key } : {}) });
  }
  abstract group: string;
  abstract payloads(rows: Row[]): Record<string, unknown>;
  /** Only rows strictly newer than `since`, instead of from `since` on. */
  strict = false;
  transport: UpstreamTransport = {
    readAll: async (_target, _adapter, now, options = {}) => {
      this.reads.push(structuredClone(options));
      const since = typeof options.since?.logs === 'string' ? Date.parse(options.since.logs) : -Infinity;
      return this.payloads(this.rows.filter(row => row.at <= now && (this.strict ? row.at > since : row.at >= since)).sort((left, right) => right.at - left.at));
    },
  };
}

/** New API: groups and prices listed (`listed`: model m's ratio, or not listed), factors in every log. */
class NewApiPanel extends FakePanel {
  group = 'default';
  listed: number | null = null;
  payloads(rows: Row[]) {
    const items = rows.map(row => ({
      id: row.id, request_id: `req-${row.id}`, type: 2, created_at: Math.floor(row.at / 1000), group: row.group, model_name: row.model,
      quota: Math.round((1000 + 100 * 5) * row.ratio * row.groupRatio), prompt_tokens: 1000, completion_tokens: 100,
      other: JSON.stringify({ model_ratio: row.ratio, group_ratio: row.groupRatio, completion_ratio: 5, model_price: -1 }),
      ...(row.key ? { token_name: row.key } : {}),
    }));
    return {
      status: { success: true, data: { version: 'v0.9.0', quota_per_unit: 500_000, quota_display_type: 'USD' } },
      self: { success: true, data: { quota: 5_000_000 } },
      groups: { success: true, data: { default: { ratio: this.groupRatio, desc: 'Default' } } },
      pricing: { success: true, group_ratio: { default: this.groupRatio }, data: this.listed === null ? [] : [{ model_name: 'm', quota_type: 0, model_ratio: this.listed, completion_ratio: 5, enable_groups: ['default'] }] },
      logs: { success: true, data: { items, total: items.length } },
    };
  }
}

/** One API: no ids and no groups; the factors only in each log's text. */
class OneApiPanel extends FakePanel {
  group = 'vip';
  payloads(rows: Row[]) {
    return {
      self: { success: true, data: { group: 'vip', quota: 5_000_000 } },
      models: { success: true, data: ['m'] },
      logs: {
        success: true, data: rows.map(row => ({
          created_at: Math.floor(row.at / 1000), type: 2, model_name: row.model, quota: Math.ceil((1000 + 100 * 5) * row.ratio * row.groupRatio), prompt_tokens: 1000, completion_tokens: 100,
          content: row.factors ? `倍率：${row.ratio.toFixed(2)} × ${row.groupRatio.toFixed(2)} × 5.00` : '',
        })),
      },
    };
  }
}

async function addProvider(store: UpstreamStore, box: CredentialBox, platform: Platform = 'newapi', auth: StoredAuth = token): Promise<UpstreamRecord> {
  const record: UpstreamRecord = {
    id: 'p', name: 'Panel', platform, baseUrl: 'https://panel.example', website: '', icon: null, iconCheckedAt: null, routes: [], routeTests: [], preferredRoute: null,
    errorLogRead: false, auth: authSummary(auth), funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [{ paid: { amount: 10, currency: 'USD' }, received: 10 }] },
    notes: '', createdAt: iso(day(1)), lastSync: { status: 'never', at: null, message: null, dataFrom: null }, credentialsRejected: false,
  };
  await store.saveProvider(record, box.seal({ providerId: 'p', origin: originOf(record.baseUrl), auth }));
  return record;
}

/** Live mode's composition on a store: no sample panels, so reads are incremental. */
const servicesOn = (store: UpstreamStore, transport: UpstreamTransport, box: CredentialBox) => new UpstreamService(store, transport, new FixtureIconFetcher(() => 0), new FixtureRouteProber(0), { credentials: box });

describe('sealed sign-ins', () => {
  const target = { providerId: 'p', origin: 'https://panel.example' };
  const auth: StoredAuth = { method: 'password', login: 'ops@example.test', password: 'hunter2-secret' };
  const unreadable = { status: 409, code: 'CREDENTIALS_UNREADABLE', message: 'Stored login unreadable: enter it again.' };

  it('opens a sign-in for the provider and panel origin it was sealed for, and for no other', () => {
    const box = createCredentialBox({ mode: 'live', encryptionKey: KEY });
    const sealed = box.seal({ ...target, auth });
    expect(sealed.startsWith('v1.')).toBe(true);
    expect(sealed).not.toContain('hunter2');
    expect(box.open(sealed, target)).toEqual(auth);
    expect(box.openChecked(sealed, target)).toEqual({ auth, reseal: false });
    expect(() => box.open(sealed, { ...target, providerId: 'q' })).toThrow(expect.objectContaining(unreadable));
    expect(() => box.open(sealed, { ...target, origin: 'https://panel.example:8443' })).toThrow(expect.objectContaining(unreadable));
    expect(() => box.open(sealed, { ...target, origin: 'http://panel.example' })).toThrow(expect.objectContaining(unreadable));
  });

  it('opens with the previous key and says to seal again, until it is sealed with the current one', () => {
    const sealed = sealCredentials({ ...target, auth }, OLD_KEY);
    const rotated = createCredentialBox({ mode: 'live', encryptionKey: KEY, encryptionKeyPrevious: OLD_KEY });
    expect(rotated.openChecked(sealed, target)).toEqual({ auth, reseal: true });
    const again = rotated.seal({ ...target, auth });
    expect(rotated.openChecked(again, target)).toEqual({ auth, reseal: false });
    expect(openCredentials(again, target, [KEY])).toEqual(auth);
    expect(() => createCredentialBox({ mode: 'live', encryptionKey: KEY }).open(sealed, target)).toThrow(expect.objectContaining(unreadable));
  });

  it('refuses anything that is not a sign-in it sealed, with the same answer', () => {
    const box = createCredentialBox({ mode: 'live', encryptionKey: KEY });
    const sealed = box.seal({ ...target, auth });
    const tampered = `${sealed.slice(0, -4)}${sealed.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'}`;
    const wrongShape = sealCredentials({ ...target, auth: { method: 'password', login: 'x' } as unknown as StoredAuth }, KEY);
    for (const value of ['', 'not sealed', 'v1.', 'v1.garbage', 'v1.a.b.c', `v2.${sealed.slice(3)}`, tampered, wrongShape]) {
      expect(() => box.open(value, target)).toThrow(expect.objectContaining(unreadable));
    }
  });

  it('needs a key in live mode; demo mode seals with its own, so every demo box opens the others’ sample sign-ins', () => {
    expect(() => createCredentialBox({ mode: 'live' })).toThrow(expect.objectContaining({ status: 503 }));
    const first = createCredentialBox({ mode: 'demo' }), second = createCredentialBox({ mode: 'demo' });
    const sealed = first.seal({ ...target, auth });
    expect(second.open(sealed, target)).toEqual(auth);
    expect(() => createCredentialBox({ mode: 'live', encryptionKey: KEY }).open(sealed, target)).toThrow(expect.objectContaining(unreadable));
  });
});

for (const kind of ['memory', 'postgres'] as const) {
  describe.skipIf(kind === 'postgres' && !database)(`syncing keeps what pages need (${kind} store)`, () => {
    let store: UpstreamStore;
    let root: Pool | undefined;
    let schema: string | undefined;
    const box = createCredentialBox({ mode: 'live', encryptionKey: KEY });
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

    it('asks a panel only for logs newer than the newest kept, and keeps what earlier reads brought', async () => {
      const panel = new NewApiPanel();
      await addProvider(store, box);
      const service = servicesOn(store, panel.transport, box);
      for (const hour of [1, 2, 3]) panel.log(day(1, hour), 1);
      await runSync(service, panel.transport, 'p', day(1, 12));
      for (const hour of [1, 2]) panel.log(day(2, hour), 1);
      await runSync(service, panel.transport, 'p', day(2, 12));
      await runSync(service, panel.transport, 'p', day(3, 12));
      expect(panel.reads).toEqual([{}, { since: { logs: iso(day(1, 3)) } }, { since: { logs: iso(day(2, 2)) } }]);
      // The request at `since` came back with each read: kept once.
      expect((await store.readLogs('p', 'usage')).map(log => log.at)).toEqual([day(1, 1), day(1, 2), day(1, 3), day(2, 1), day(2, 2)].map(iso));
      expect((await service.logs('p', {})).total).toBe(5);
      // The snapshot keeps no logs of its own.
      expect((await store.readSnapshot('p'))!.sync.logs).toEqual([]);
    });

    it('keeps the requests of the dashboard’s test keys as test rows, never as usage, and once', async () => {
      const panel = new NewApiPanel();
      await addProvider(store, box);
      const service = servicesOn(store, panel.transport, box);
      for (const hour of [1, 2]) panel.log(day(1, hour), 1, { key: 'kr-pool-1' });
      panel.log(day(1, 3), 1, { key: 'kr-pt-abcde12345-1' });
      await runSync(service, panel.transport, 'p', day(1, 12));
      panel.log(day(2, 1), 1, { key: 'kr-pool-1' });
      await runSync(service, panel.transport, 'p', day(2, 12));
      expect((await store.readLogs('p', 'usage')).map(log => log.key?.name)).toEqual(['kr-pool-1', 'kr-pool-1', 'kr-pool-1']);
      const tests = await store.readLogs('p', 'test');
      expect(tests).toHaveLength(1);
      expect(tests[0]).toMatchObject({ id: 'p:r:req-3', test: true, key: { name: 'kr-pt-abcde12345-1' } });
      // Never offered as a key an account could use.
      expect((await service.providers())[0]!.keys.map(key => key.key)).toEqual(['kr-pool-1']);
    });

    it('keeps the newest requests of each model, the newest overall and the last 8 hours, nothing more', async () => {
      const panel = new NewApiPanel();
      await addProvider(store, box);
      const service = servicesOn(store, panel.transport, box);
      for (let index = 0; index < 10; index++) panel.log(day(1, index), 1, { model: 'quiet' });
      // 10 hours of one request a minute: the 8 hours before the newest are kept, for the 4-hour average and the 4 hours before it.
      for (let index = 0; index < 600; index++) panel.log(day(2) + index * 60_000, 1, { model: 'busy' });
      await runSync(service, panel.transport, 'p', day(3));
      const kept = await store.readLogs('p', 'usage', { limit: Number.MAX_SAFE_INTEGER });
      expect(kept.filter(log => log.model === 'quiet')).toHaveLength(10);
      const busy = kept.filter(log => log.model === 'busy');
      expect(busy).toHaveLength(481);
      expect(busy.length).toBeGreaterThan(USAGE_LOGS_NEWEST);
      expect(busy[0]!.at).toBe(iso(day(2) + 599 * 60_000 - 8 * HOUR));
    }, 30_000);

    it('still lists a change, and its history, after the requests that showed it are no longer kept', async () => {
      const panel = new NewApiPanel();
      await addProvider(store, box);
      const service = servicesOn(store, panel.transport, box);
      // The panel lists no price for m, so it is worked out from the logs, and only the logs show it change.
      for (let hour = 0; hour < 10; hour++) panel.log(day(1, hour), 1);
      for (let hour = 0; hour < 5; hour++) panel.log(day(2, hour), 1.25);
      await runSync(service, panel.transport, 'p', day(2, 12));
      const found = await service.changes('p');
      expect(found).toEqual([expect.objectContaining({ group: 'default', model: 'm', at: iso(day(2, 0)), evidence: ['logs'], change: { kind: 'price', from: { input: 2, output: 10 }, to: { input: 2.5, output: 12.5 }, unit: 'USD' } })]);
      // 250 more requests at the new price push every request at the old one out: they are the newest, and the last 8 hours.
      for (let index = 0; index < 250; index++) panel.log(day(3) + index * 60_000, 1.25);
      await runSync(service, panel.transport, 'p', day(4));
      const kept = await store.readLogs('p', 'usage');
      expect(kept).toHaveLength(250);
      expect(kept.every(log => log.ratios?.model === 1.25)).toBe(true);
      expect(await service.changes('p')).toEqual(found);
      const history = await service.priceHistory('p', 'default', 'm');
      expect(history.changes).toEqual(found);
      const versions = history.steps.filter((step, index) => !index || step.listed?.input !== history.steps[index - 1]!.listed?.input);
      expect(versions.map(step => [step.listed?.input, step.multiplier])).toEqual([[2, 1], [2.5, 1]]);
      expect(versions[1]!.at).toBe(iso(day(2, 0)));
      // And its price is still worked out from the requests that are kept.
      expect((await service.detail('p')).prices.find(price => price.model === 'm')).toMatchObject({ source: 'usage_logs', listed: { input: 2.5, output: 12.5 } });
    }, 30_000);

    it('keeps one sync point for many identical syncs, and still flags a change only the logs show as silent', async () => {
      const panel = new NewApiPanel();
      panel.listed = 1;
      await addProvider(store, box);
      const service = servicesOn(store, panel.transport, box);
      for (let hour = 0; hour < 6; hour++) panel.log(day(1, hour), 1);
      await runSync(service, panel.transport, 'p', day(1, 12));
      // The panel charges more than its price list says, and keeps listing the old price.
      for (let hour = 0; hour < 6; hour++) panel.log(day(2, hour), 1.2);
      for (let sync = 0; sync < 40; sync++) await runSync(service, panel.transport, 'p', day(2, 6) + sync * HOUR);
      expect(await store.listSyncPoints('p')).toEqual([expect.objectContaining({ at: iso(day(1, 12)), lastSeenAt: iso(day(2, 6) + 39 * HOUR) })]);
      const changes = await service.changes('p');
      expect(changes).toEqual([expect.objectContaining({ model: 'm', at: iso(day(2, 0)), evidence: ['logs'], silent: true })]);
      expect(changes[0]!.note).toMatch(/still shows the old price/);
      // Once the list shows the new price, the change is seen both ways and is no longer silent.
      panel.listed = 1.2;
      await runSync(service, panel.transport, 'p', day(5));
      expect(await service.changes('p')).toEqual([expect.objectContaining({ model: 'm', at: iso(day(2, 0)), evidence: ['sync', 'logs'], silent: false })]);
      expect(await store.listSyncPoints('p')).toHaveLength(2);
    }, 60_000);

    it('finds a change between the two syncs that saw each value, however many identical syncs came before', async () => {
      const panel = new NewApiPanel();
      panel.listed = 1;
      await addProvider(store, box);
      const service = servicesOn(store, panel.transport, box);
      for (const date of [1, 2, 3]) await runSync(service, panel.transport, 'p', day(date));
      panel.groupRatio = 1.5;
      for (const date of [4, 5]) await runSync(service, panel.transport, 'p', day(date));
      expect((await store.listSyncPoints('p')).map(point => [point.at, point.lastSeenAt])).toEqual([[iso(day(1)), iso(day(3))], [iso(day(4)), iso(day(5))]]);
      expect(await service.changes('p')).toEqual([expect.objectContaining({
        group: 'default', model: null, at: iso(day(4)), evidence: ['sync'], change: { kind: 'multiplier', from: 1, to: 1.5 },
        note: 'Seen between the syncs of 2026-11-03 00:00 and 2026-11-04 00:00.',
      })]);
      const history = await service.priceHistory('p', 'default', 'm');
      expect(history.steps.map(step => [step.at, step.multiplier, step.listed?.input])).toEqual([[iso(day(1)), 1, 2], [iso(day(4)), 1.5, 3], [iso(day(5)), 1.5, 3]]);
    }, 30_000);

    it('keeps a One API request once when a later read brings it back under another id, and its group’s multiplier when no new log carries it', async () => {
      const panel = new OneApiPanel();
      panel.groupRatio = 0.75;
      await addProvider(store, box, 'oneapi', { method: 'access_token', accessToken: 'oneapi-token-1234' });
      const service = servicesOn(store, panel.transport, box);
      for (const hour of [1, 2, 3]) panel.log(day(1, hour), 1);
      await runSync(service, panel.transport, 'p', day(1, 12));
      for (const hour of [1, 2]) panel.log(day(2, hour), 1);
      await runSync(service, panel.transport, 'p', day(2, 12));
      const kept = await store.readLogs('p', 'usage');
      expect(kept.map(log => log.at)).toEqual([day(1, 1), day(1, 2), day(1, 3), day(2, 1), day(2, 2)].map(iso));
      // Newer requests without factors: the group keeps the multiplier its earlier logs showed.
      panel.strict = true;
      panel.log(day(3, 1), 1, { factors: false });
      await runSync(service, panel.transport, 'p', day(3, 12));
      expect((await service.detail('p')).groups).toEqual([expect.objectContaining({ name: 'vip', multiplier: 0.75, source: 'usage_logs' })]);
    }, 30_000);

    it('seals a sign-in again with the current key, and never over one saved meanwhile', async () => {
      const panel = new NewApiPanel();
      await addProvider(store, createCredentialBox({ mode: 'live', encryptionKey: OLD_KEY }));
      const rotated = createCredentialBox({ mode: 'live', encryptionKey: KEY, encryptionKeyPrevious: OLD_KEY });
      const target = { providerId: 'p', origin: 'https://panel.example' };
      // A failed sync opened it too.
      const failing: UpstreamTransport = { async readAll() { throw new TransportError('UNREACHABLE', 'The panel did not answer.'); } };
      await runSync(servicesOn(store, failing, rotated), failing, 'p', day(1));
      expect(openCredentials((await store.readCredentials('p'))!, target, [KEY])).toEqual(token);
      expect((await store.getProvider('p'))!.lastSync).toMatchObject({ status: 'error', message: 'The panel did not answer.' });

      // A renewed sign-in the transport hands back is kept...
      const renewing: UpstreamTransport = {
        async readAll(target_: TransportTarget, adapter, now, options) {
          await target_.saveAuth!({ ...token, accessToken: 'renewed-token-0000' });
          return panel.transport.readAll(target_, adapter, now, options);
        },
      };
      await runSync(servicesOn(store, renewing, rotated), renewing, 'p', day(2));
      expect(rotated.open((await store.readCredentials('p'))!, target)).toEqual({ ...token, accessToken: 'renewed-token-0000' });
      // ...unless a new secret was saved while the sync ran.
      const typed: StoredAuth = { ...token, accessToken: 'typed-by-the-owner-9999' };
      const racing: UpstreamTransport = {
        async readAll(target_: TransportTarget, adapter, now, options) {
          await store.saveProvider((await store.getProvider('p'))!, rotated.seal({ ...target, auth: typed }));
          await target_.saveAuth!({ ...token, accessToken: 'renewed-token-1111' });
          return panel.transport.readAll(target_, adapter, now, options);
        },
      };
      await runSync(servicesOn(store, racing, rotated), racing, 'p', day(3));
      expect(rotated.open((await store.readCredentials('p'))!, target)).toEqual(typed);
    });

    it('finds a change only the logs show when one sync brings more requests than a default read of the store', async () => {
      const panel = new NewApiPanel();
      await addProvider(store, box);
      const service = servicesOn(store, panel.transport, box);
      for (let hour = 0; hour < 10; hour++) panel.log(day(1, hour), 1);
      await runSync(service, panel.transport, 'p', day(1, 12));
      // A day of 6,000 requests at a new price the panel does not list, brought by one sync.
      for (let index = 0; index < 6_000; index++) panel.log(day(2) + index * 10_000, 1.25);
      await runSync(service, panel.transport, 'p', day(3));
      expect(await service.changes('p')).toEqual([expect.objectContaining({ group: 'default', model: 'm', at: iso(day(2)), evidence: ['logs'], change: { kind: 'price', from: { input: 2, output: 10 }, to: { input: 2.5, output: 12.5 }, unit: 'USD' } })]);
      // The requests at the old price are gone, and the change is still listed.
      expect((await store.readLogs('p', 'usage')).every(log => log.ratios?.model === 1.25)).toBe(true);
    }, 60_000);

    it('keeps a price for every model in use, however many (group, model) pairs a provider has', async () => {
      const panel = new NewApiPanel();
      await addProvider(store, box);
      const service = servicesOn(store, panel.transport, box);
      // 120 models used one after another, 50 requests each and a sync after each 20: more kept logs than a default read of the store.
      for (let model = 0; model < 120; model++) {
        for (let index = 0; index < 50; index++) panel.log(day(1) + (model * 50 + index) * 1_000, 1, { model: `m${model}` });
        if (model % 20 === 19) await runSync(service, panel.transport, 'p', day(1) + (model + 1) * 50_000);
      }
      expect(await store.readLogs('p', 'usage', { limit: Number.MAX_SAFE_INTEGER })).toHaveLength(6_000);
      const prices = (await service.detail('p')).prices;
      expect(prices).toHaveLength(120);
      expect(prices.every(price => price.source === 'usage_logs')).toBe(true);
      expect(prices.find(price => price.model === 'm0')).toMatchObject({ listed: { input: 2, output: 10 } });
    }, 60_000);

    it('marks a refused sign-in only while it is still the stored one', async () => {
      await addProvider(store, box);
      const target = { providerId: 'p', origin: 'https://panel.example' };
      const typed: StoredAuth = { ...token, accessToken: 'typed-by-the-owner-9999' };
      // The panel refuses the old token while the owner saves a new one.
      const racing: UpstreamTransport = {
        async readAll() {
          await store.saveProvider({ ...(await store.getProvider('p'))!, credentialsRejected: false }, box.seal({ ...target, auth: typed }));
          throw new TransportError('AUTH_REJECTED', 'Access token rejected: it may have expired or lack the needed scopes.');
        },
      };
      await runSync(servicesOn(store, racing, box), racing, 'p', day(1));
      expect((await store.getProvider('p'))!).toMatchObject({ credentialsRejected: false, lastSync: { status: 'error' } });
      expect(box.open((await store.readCredentials('p'))!, target)).toEqual(typed);
      // Refusing the token that is stored still marks it.
      const refusing: UpstreamTransport = { async readAll() { throw new TransportError('AUTH_REJECTED', 'Access token rejected.'); } };
      await runSync(servicesOn(store, refusing, box), refusing, 'p', day(2));
      expect((await store.getProvider('p'))!.credentialsRejected).toBe(true);
    });
  });
}
