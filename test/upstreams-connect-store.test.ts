import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PostgresUpstreamStore } from '../apps/bff/src/upstreams/postgres-store';
import { MemoryUpstreamStore, type StoredConnectTicket, type UpstreamRecord, type UpstreamStore } from '../apps/bff/src/upstreams/store';

/**
 * Connect tickets, and removing a stored sign-in, in both stores:
 * MemoryUpstreamStore and PostgresUpstreamStore. The PostgreSQL run needs
 * `node scripts/analytics-test-db.mjs` and TEST_UPSTREAMS_DATABASE_URL (or
 * TEST_ANALYTICS_DATABASE_URL); each test gets its own schema, dropped after.
 */
const database = process.env.TEST_UPSTREAMS_DATABASE_URL || process.env.TEST_ANALYTICS_DATABASE_URL;

const T = (minute: number) => new Date(Date.UTC(2026, 11, 2, 12, minute)).toISOString();
const record = (id: string): UpstreamRecord => ({
  id, name: id, platform: 'sub2api', baseUrl: `https://${id}.example`, website: '', icon: null, iconCheckedAt: null, routes: [], routeTests: [], preferredRoute: null,
  errorLogRead: false, auth: { method: 'browser_session', account: null, connectedAt: null, state: 'needs_connect', reason: 'Not connected yet.' },
  funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [{ paid: { amount: 1, currency: 'USD' }, received: 1 }] },
  notes: '', createdAt: T(0), lastSync: { status: 'never', at: null, message: null, dataFrom: null }, credentialsRejected: false,
});
const ticket = (id: string, upstreamId = 'p', extra: Partial<StoredConnectTicket> = {}): StoredConnectTicket => ({
  id, upstreamId, adminId: '42', secretHash: 'ab'.repeat(32), panelOrigin: `https://${upstreamId}.example`,
  createdAt: T(0), expiresAt: T(10), usedAt: null, state: 'waiting', account: null, message: null, ...extra,
});
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

for (const kind of ['memory', 'postgres'] as const) {
  describe.skipIf(kind === 'postgres' && !database)(`${kind} store: Connect tickets`, () => {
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
      await store.saveProvider(record('p'));
      await store.saveProvider(record('q'));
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

    it('keeps a ticket as saved, and needs its provider', async () => {
      await store.saveConnectTicket(ticket(ID(1)));
      expect(await store.readConnectTicket(ID(1))).toEqual(ticket(ID(1)));
      expect(await store.readConnectTicket(ID(2))).toBeUndefined();
      await expect(store.saveConnectTicket(ticket(ID(3), 'missing'))).rejects.toMatchObject({ status: 404, code: 'UPSTREAM_NOT_FOUND' });
    });

    it('claims a waiting ticket once, and never one that expired', async () => {
      await store.saveConnectTicket(ticket(ID(1)));
      await store.saveConnectTicket(ticket(ID(2)));
      const claims = await Promise.all([store.claimConnectTicket(ID(1), T(5)), store.claimConnectTicket(ID(1), T(5))]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(claims.find(Boolean)).toMatchObject({ id: ID(1), state: 'working', usedAt: T(5) });
      expect(await store.claimConnectTicket(ID(1), T(6))).toBeUndefined();
      expect(await store.claimConnectTicket(ID(2), T(10))).toBeUndefined();
      expect(await store.readConnectTicket(ID(2))).toMatchObject({ state: 'waiting', usedAt: null });
      expect(await store.claimConnectTicket(ID(9), T(1))).toBeUndefined();
    });

    it('records how a claimed ticket ended, and leaves any other as it is', async () => {
      await store.saveConnectTicket(ticket(ID(1)));
      await store.saveConnectTicket(ticket(ID(2)));
      await store.claimConnectTicket(ID(1), T(2));
      await store.finishConnectTicket(ID(1), { state: 'connected', account: 'owner@example.com', message: 'Connected as owner@example.com.' });
      expect(await store.readConnectTicket(ID(1))).toMatchObject({ state: 'connected', account: 'owner@example.com', message: 'Connected as owner@example.com.', usedAt: T(2) });
      await store.finishConnectTicket(ID(1), { state: 'failed', account: null, message: 'Too late.' });
      await store.finishConnectTicket(ID(2), { state: 'failed', account: null, message: 'Never claimed.' });
      expect(await store.readConnectTicket(ID(1))).toMatchObject({ state: 'connected' });
      expect(await store.readConnectTicket(ID(2))).toMatchObject({ state: 'waiting', message: null });
    });

    it('removes tickets that expired before a time, and a provider’s tickets with it', async () => {
      await store.saveConnectTicket(ticket(ID(1), 'p', { expiresAt: T(10) }));
      await store.saveConnectTicket(ticket(ID(2), 'p', { expiresAt: T(30) }));
      await store.saveConnectTicket(ticket(ID(3), 'q', { expiresAt: T(30) }));
      await store.pruneConnectTickets(T(20));
      expect(await store.readConnectTicket(ID(1))).toBeUndefined();
      expect(await store.readConnectTicket(ID(2))).toBeDefined();
      await store.deleteProvider('p');
      expect(await store.readConnectTicket(ID(2))).toBeUndefined();
      expect(await store.readConnectTicket(ID(3))).toBeDefined();
    });

    it('removes a stored sign-in when saved with null, and keeps it when left out', async () => {
      await store.saveProvider(record('p'), 'v1.sealed');
      await store.saveProvider({ ...record('p'), name: 'Renamed' });
      expect(await store.readCredentials('p')).toBe('v1.sealed');
      await store.saveProvider(record('p'), null);
      expect(await store.readCredentials('p')).toBeUndefined();
      expect((await store.getProvider('p'))!.name).toBe('p');
      await store.saveProvider(record('r'), null);
      expect(await store.readCredentials('r')).toBeUndefined();
    });
  });
}
