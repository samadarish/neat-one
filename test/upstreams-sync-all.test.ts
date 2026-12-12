import { describe, expect, it, vi } from 'vitest';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import type { RouteProber } from '../apps/bff/src/upstreams/latency';
import { SYNC_ALL_IN_FLIGHT, UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type UpstreamRecord } from '../apps/bff/src/upstreams/store';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';

const DAY = 86_400_000;
const iso = (time: number) => new Date(time).toISOString();
const record = (id: string, extra: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id, name: id, platform: 'sub2api', baseUrl: `https://${id}.example`, website: '', icon: null, iconCheckedAt: null,
  routes: [], routeTests: [], preferredRoute: null, errorLogRead: false, auth: { method: 'password', login: 'ops@example.com' },
  funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [] }, notes: '', createdAt: iso(Date.now() - 30 * DAY),
  lastSync: { status: 'error', at: iso(Date.now() - DAY), message: 'Connect it.', dataFrom: null }, credentialsRejected: false, ...extra,
});
const notConnected = { method: 'browser_session', account: null, connectedAt: null, state: 'needs_connect', reason: null } as const;

/** The sample panels, held at the gate until `release`: counts the reads in flight. */
class GatedTransport extends FixtureTransport {
  reads: string[] = [];
  inFlight = 0;
  most = 0;
  open = true;
  private waiting: Array<() => void> = [];
  constructor() { super(() => 0); }
  release() { this.open = true; for (const go of this.waiting.splice(0)) go(); }
  override async readAll(...args: Parameters<FixtureTransport['readAll']>): ReturnType<FixtureTransport['readAll']> {
    this.reads.push(args[0].record.id);
    this.inFlight++;
    this.most = Math.max(this.most, this.inFlight);
    try {
      if (!this.open) await new Promise<void>(go => this.waiting.push(go));
      return await super.readAll(...args);
    } finally {
      this.inFlight--;
    }
  }
}

async function seeded() {
  const store = new MemoryUpstreamStore();
  const transport = new GatedTransport();
  const prober: RouteProber = { ping: async () => ({ ok: true, ms: 80 }) };
  const service = new UpstreamService(store, transport, new FixtureIconFetcher(() => 0), prober, { now: Date.now });
  await service.seed(Date.now());
  await store.saveProvider(record('connect-me', { auth: notConnected }));
  transport.reads.splice(0);
  transport.most = 0;
  return { store, transport, service };
}

describe('Sync all', () => {
  it('syncs every provider it can, two at a time, each shown as syncing until its own sync ends', async () => {
    const { transport, service } = await seeded();
    const before = await service.list();
    const syncable = before.filter(upstream => !['pine-proxy', 'connect-me'].includes(upstream.id)).map(upstream => upstream.id);
    expect(syncable.length).toBeGreaterThan(SYNC_ALL_IN_FLIGHT);
    transport.open = false;

    const result = await service.syncAll();
    expect(result.started).toBe(syncable.length);
    expect(result.already).toBe(0);
    // A refused sign-in and a browser sign-in that is not connected are left out, each with why; nothing signs in with them.
    expect(result.skipped).toEqual(expect.arrayContaining([
      { id: 'pine-proxy', name: expect.any(String), why: 'the panel refused its sign-in: enter it again first' },
      { id: 'connect-me', name: 'connect-me', why: 'it is not connected: press Connect first' },
    ]));
    expect(result.skipped).toHaveLength(2);
    // Every started provider shows as syncing at once, also those waiting for their turn.
    const during = await service.list();
    expect(during.filter(upstream => upstream.syncing).map(upstream => upstream.id).sort()).toEqual([...syncable].sort());
    // A second Sync all, or a Sync now of a provider waiting its turn, is refused while it runs.
    await expect(service.syncAll()).rejects.toMatchObject({ status: 409, code: 'SYNC_ALL_RUNNING' });
    await expect(service.sync(syncable.at(-1)!)).rejects.toMatchObject({ status: 409, code: 'SYNC_RUNNING' });

    await vi.waitFor(() => expect(transport.inFlight).toBe(SYNC_ALL_IN_FLIGHT));
    transport.release();
    await vi.waitFor(async () => expect((await service.list()).some(upstream => upstream.syncing)).toBe(false));

    expect(transport.most).toBe(SYNC_ALL_IN_FLIGHT);
    expect([...transport.reads].sort()).toEqual([...syncable].sort());
    const after = await service.list();
    for (const id of syncable) {
      const was = before.find(upstream => upstream.id === id)!;
      const now = after.find(upstream => upstream.id === id)!;
      expect(now.lastSync.at, id).not.toBe(was.lastSync.at);
    }
    // The ones left out keep their last real sync.
    for (const id of ['pine-proxy', 'connect-me']) {
      expect(after.find(upstream => upstream.id === id)!.lastSync).toEqual(before.find(upstream => upstream.id === id)!.lastSync);
    }
    // Over, so Sync all can run again.
    const again = await service.syncAll();
    expect(again.started).toBe(syncable.length);
    await vi.waitFor(async () => expect((await service.list()).some(upstream => upstream.syncing)).toBe(false));
  });

  it('does not sync twice a provider already syncing, and answers with nothing started when nothing can be', async () => {
    const { transport, service } = await seeded();
    const first = (await service.list()).find(upstream => !['pine-proxy', 'connect-me'].includes(upstream.id))!;
    transport.open = false;
    const syncNow = service.sync(first.id);
    await vi.waitFor(() => expect(transport.inFlight).toBe(1));
    const result = await service.syncAll();
    expect(result.already).toBe(1);
    transport.release();
    await syncNow;
    await vi.waitFor(async () => expect((await service.list()).some(upstream => upstream.syncing)).toBe(false));
    expect(transport.reads.filter(id => id === first.id)).toHaveLength(1);

    const empty = new UpstreamService(new MemoryUpstreamStore(), new GatedTransport(), new FixtureIconFetcher(() => 0), { ping: async () => ({ ok: true, ms: 80 }) }, { now: Date.now });
    expect(await empty.syncAll()).toEqual({ started: 0, already: 0, skipped: [] });
    expect(await empty.syncAll()).toEqual({ started: 0, already: 0, skipped: [] });
  });
});
