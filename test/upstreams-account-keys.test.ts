import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCapabilities, Sub2ApiClient } from '@kineticrouter/sub2api-client';
import type { GroupModelPrice, OwnAccount, OwnPlatform, PriceChange, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { assemble, newApiAdapter, originOf, providerKeys, type KeyEvidence } from '@kineticrouter/upstream-client';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { createSession } from '../apps/bff/src/session-store';
import { authSummary } from '../apps/bff/src/upstreams/connection';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import type { UpstreamParts } from '../apps/bff/src/upstreams/index';
import { OwnService } from '../apps/bff/src/upstreams/own';
import type { OwnGateway } from '../apps/bff/src/upstreams/own-gateway';
import { PostgresUpstreamStore } from '../apps/bff/src/upstreams/postgres-store';
import { USAGE_LOG_BOUNDS } from '../apps/bff/src/upstreams/price-history';
import { createCredentialBox } from '../apps/bff/src/upstreams/secrets';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type StoredAuth, type UpstreamRecord, type UpstreamStore } from '../apps/bff/src/upstreams/store';
import { runSync } from '../apps/bff/src/upstreams/sync';
import type { UpstreamTransport } from '../apps/bff/src/upstreams/transport';

/**
 * The BFF side of marketplace providers (a6api) and real 4-hour costs, decided
 * on 3 Dec 2026: what a sync keeps, the price changes it records, which
 * provider key each of your Sub2API accounts uses (matched automatically and
 * kept, or chosen by you), and the routes. Every part is a fake: the a6api
 * replies are the cleaned fixture, nothing is contacted.
 */

vi.mock('@hono/node-server/conninfo', () => ({ getConnInfo: () => ({ remote: { address: '127.0.0.1' } }) }));

const database = process.env.TEST_UPSTREAMS_DATABASE_URL || process.env.TEST_ANALYTICS_DATABASE_URL;
const KEY = 'k'.repeat(24) + '-account-keys-sealing-key';
const HOUR = 3_600_000;
const OBSERVED = Date.parse('2026-12-03T16:45:00.000Z');
const iso = (time: number) => new Date(time).toISOString();
const token: StoredAuth = { method: 'access_token', userId: '1', accessToken: 'token-for-tests-1234' };
const BASE_URL = 'https://a6api.example';

type Item = { id: number; request_id: string; created_at: number };
const raw = JSON.parse(readFileSync(new URL('./fixtures/a6api-marketplace.json', import.meta.url), 'utf8'));
/** The panel's replies, with only the requests made by `until`. */
function payloads(until = Infinity) {
  const replies = structuredClone({ status: raw.status, self: raw.self, groups: raw.groups, pricing: raw.pricing, logs: raw.logs, errors: raw.errors });
  replies.logs.data.items = (replies.logs.data.items as Item[]).filter(item => item.created_at * 1000 <= until);
  replies.logs.data.total = replies.logs.data.items.length;
  return replies;
}
/** The fixture as the engine reads it, for provider `id`. */
const read = (id = 'a6') => newApiAdapter.normalize(payloads(), id);
const priceOf = (prices: GroupModelPrice[], model: string) => prices.find(price => price.group === 'default' && price.model === model)!;

/** a6api as a fake panel: it answers with every request made by `until`. */
class A6Panel {
  until = Infinity;
  reads = 0;
  transport: UpstreamTransport = { readAll: async () => { this.reads++; return payloads(this.until); } };
}

const record = (id = 'a6'): UpstreamRecord => ({
  id, name: 'a6api', platform: 'newapi', baseUrl: BASE_URL, website: '', icon: null, iconCheckedAt: null, routes: [], routeTests: [], preferredRoute: null,
  errorLogRead: false, auth: authSummary(token), funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [{ paid: { amount: 10, currency: 'USD' }, received: 10 }] },
  notes: '', createdAt: '2026-12-01T00:00:00.000Z', lastSync: { status: 'never', at: null, message: null, dataFrom: null }, credentialsRejected: false,
});

const box = createCredentialBox({ mode: 'live', encryptionKey: KEY });
async function addProvider(store: UpstreamStore): Promise<void> {
  await store.saveProvider(record(), box.seal({ providerId: 'a6', origin: originOf(BASE_URL), auth: token }));
}
/** Live mode's composition on a store: no sample panels, so reads are incremental. */
const servicesOn = (store: UpstreamStore, panel: A6Panel) => new UpstreamService(store, panel.transport, new FixtureIconFetcher(() => 0), new FixtureRouteProber(0), { credentials: box });

// ---------------------------------------------------------------- Your Sub2API, as a fake

type OwnRow = Record<string, unknown> & { created_at: string };
/** Your Sub2API's record of the request a provider logged as `log`, through `accountId`: started 4 s before, the same tokens. */
function mirror(log: UsageLog, accountId: number, id: number): OwnRow {
  return {
    id, created_at: iso(Date.parse(log.at) - 4000), account_id: accountId, group_id: 1, model: log.model,
    input_tokens: log.inputTokens, output_tokens: log.outputTokens, cache_read_tokens: log.cacheReadTokens, cache_creation_tokens: log.cacheWriteTokens,
    total_cost: 0.05, actual_cost: 0.05, rate_multiplier: 1, billing_mode: 'token', stream: true, first_token_ms: 900, duration_ms: 3500,
  };
}
/** A Sub2API with one group and three accounts: two buy from a6api, one from a panel this dashboard does not know. */
function sub2api(rows: () => OwnRow[], baseUrl = BASE_URL): OwnGateway {
  const reply = (data: unknown) => ({ code: 0, message: 'success', data });
  const page = (items: unknown[]) => reply({ items, total: items.length, page: 1, page_size: 1000, pages: 1 });
  const account = (id: number, name: string, base: string) => ({
    id, name, platform: 'openai', type: 'apikey', credentials: { base_url: base, model_mapping: {} }, credentials_status: { has_api_key: true },
    status: 'active', schedulable: true, priority: 1, concurrency: 5, rate_multiplier: null, group_ids: [1],
  });
  return {
    async read(endpoint, params = {}) {
      switch (endpoint) {
        case 'groups': return reply([{
          id: 1, name: 'open-models', description: 'Kimi and DeepSeek.', platform: 'openai', rate_multiplier: 1, is_exclusive: false, model_pricing: [],
          status: 'active', subscription_type: 'standard', model_routing: {}, model_routing_enabled: false,
        }]);
        case 'accounts': return page([account(501, 'a6-main', baseUrl), account(502, 'a6-second', baseUrl), account(503, 'elsewhere', 'https://elsewhere.example')]);
        case 'usage': return page(rows()
          .filter(row => Date.parse(row.created_at) >= (params.since ?? -Infinity) && Date.parse(row.created_at) <= (params.until ?? Infinity))
          .sort((left, right) => right.created_at.localeCompare(left.created_at)));
        case 'billingRates': case 'compositeRoutes': return reply([]);
        case 'catalogue': return reply({ found: false });
        default: return page([]);
      }
    },
  };
}
/** key-A's kimi-k3 requests through account 501, key-D's through 502. */
function ownRows(): OwnRow[] {
  const logs = new Map(read().logs.map(log => [log.id, log]));
  let id = 900;
  return [...['a6:r:req-12', 'a6:r:req-13', 'a6:r:req-14'].map(log => mirror(logs.get(log)!, 501, id++)), ...['a6:r:req-40', 'a6:r:req-41'].map(log => mirror(logs.get(log)!, 502, id++))];
}
const accountOf = (platform: OwnPlatform, id: string) => platform.accounts.find(account => account.id === id)!;

// ---------------------------------------------------------------- Stores

for (const kind of ['memory', 'postgres'] as const) {
  describe.skipIf(kind === 'postgres' && !database)(`a ${kind} store, for prices and keys`, () => {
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

    it('keeps every log of the hours before the newest, at most the newest so many, besides the other bounds', async () => {
      await store.saveProvider(record('p'), null);
      const at = (hour: number) => iso(Date.UTC(2026, 11, 2, hour));
      const log = (id: string, time: string): UsageLog => ({ id, upstreamId: 'p', at: time, group: 'g', model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0.001 });
      const logs = [log('old', iso(Date.UTC(2026, 11, 1))), ...[0, 1, 2, 3, 4, 5].map(hour => log(`h${hour}`, at(hour)))];
      const kept = async () => (await store.readLogs('p', 'usage')).map(item => item.id);
      await store.mergeLogs('p', 'usage', logs, { keep: { perPair: 1, newest: 1, recent: { ms: 10 * HOUR, max: 100 } } });
      expect(await kept()).toEqual(['h0', 'h1', 'h2', 'h3', 'h4', 'h5']);
      // From 3 hours before the newest (02:00, kept: the bound is inclusive), at most the newest 3.
      await store.mergeLogs('p', 'usage', [], { keep: { perPair: 1, newest: 1, recent: { ms: 3 * HOUR, max: 100 } } });
      expect(await kept()).toEqual(['h2', 'h3', 'h4', 'h5']);
      await store.mergeLogs('p', 'usage', [], { keep: { perPair: 1, newest: 1, recent: { ms: 3 * HOUR, max: 3 } } });
      expect(await kept()).toEqual(['h3', 'h4', 'h5']);
      // Without `recent`, the other bounds as before.
      await store.mergeLogs('p', 'usage', [], { keep: { perPair: 1, newest: 2 } });
      expect(await kept()).toEqual(['h4', 'h5']);
      expect(USAGE_LOG_BOUNDS.recent).toEqual({ ms: 8 * HOUR, max: 30_000 });
    });

    it('keeps what matching gathered, one entry per account, and forgets what it is told to', async () => {
      const entry = (accountId: string, key: string): KeyEvidence => ({ accountId, upstreamId: 'a6', rows: [{ id: `r-${accountId}`, key, at: iso(OBSERVED) }], names: { [key]: `name of ${key}` }, ambiguous: 0, seen: [`r-${accountId}`] });
      expect(await store.readKeyEvidence()).toEqual([]);
      await store.saveKeyEvidence([entry('502', '9004'), entry('501', '9001')]);
      expect(await store.readKeyEvidence()).toEqual([entry('501', '9001'), entry('502', '9004')]);
      const copy = await store.readKeyEvidence();
      copy[0]!.rows.push({ id: 'x', key: 'y', at: iso(OBSERVED) });
      expect(await store.readKeyEvidence()).toEqual([entry('501', '9001'), entry('502', '9004')]);
      await store.saveKeyEvidence([{ ...entry('501', '9002'), ambiguous: 2 }], ['502']);
      expect(await store.readKeyEvidence()).toEqual([{ ...entry('501', '9002'), ambiguous: 2 }]);
      await store.saveKeyEvidence([], ['501', 'never-there']);
      expect(await store.readKeyEvidence()).toEqual([]);
      // The keys you chose are kept with your other choices.
      const choices = { accountGroups: {}, groupSplits: {}, accountKeys: { 501: { upstreamId: 'a6', key: '9001', name: 'key-A', at: iso(OBSERVED) } } };
      await store.saveChoices(choices);
      expect(await store.readChoices()).toEqual(choices);
    });

    it('keeps a marketplace’s channels, keys and seller prices through a sync, and prices them as the engine prices the read', async () => {
      const panel = new A6Panel();
      await addProvider(store);
      const service = servicesOn(store, panel);
      await runSync(service, panel.transport, 'a6', OBSERVED);
      expect((await store.readSnapshot('a6'))!.sync.accountGroup).toBe('default');
      const engine = assemble({ upstreamId: 'a6', sync: read(), usdPerRawUnit: 1, mappings: {}, observedAt: iso(OBSERVED) });
      const detail = await service.detail('a6');
      expect(detail.groups.map(group => group.name)).toEqual(['default']);
      expect(priceOf(detail.prices, 'kimi-k3')).toEqual(priceOf(engine.prices, 'kimi-k3'));
      expect(priceOf(detail.prices, 'kimi-k3')).toMatchObject({ window: { stale: false, requests: 19 }, seller: { min: 0.016, max: 0.02 }, byKey: [{ key: '9001' }, { key: '9004' }] });
      // Two keys: each key's move is its own, none of the whole price. One key: its move is the price's.
      expect(priceOf(detail.prices, 'kimi-k3').move).toBeUndefined();
      expect(priceOf(detail.prices, 'deepseek-v4.1-flash-1017').move).toMatchObject({ at: '2026-12-03T16:00:00.000Z', changePct: 19.2 });
      // A placeholder list price nobody has paid is no cost on a marketplace.
      expect(priceOf(detail.prices, 'gemini-3.5-flash')).toMatchObject({ listedOnly: true, real: null });
      const logs = await service.logs('a6', { model: 'kimi-k3' });
      expect(logs.items.find(log => log.id === 'a6:r:req-14')).toMatchObject({ group: 'default', channel: { id: '5760' }, key: { id: '9001', name: 'key-A' }, marketplace: { multiplier: 0.016 } });
    });
  });
}

// ---------------------------------------------------------------- What a sync keeps

describe('a marketplace provider through its syncs', () => {
  it('counts logs kept from before, with the seller channel as their group, for the account’s group; its own errors too', async () => {
    const store = new MemoryUpstreamStore();
    await addProvider(store);
    const sync = read();
    // As an earlier version kept them: no channel, key or seller fields, and the channel where the group goes.
    const labels = new Map((raw.logs.data.items as Array<Item & { group: string }>).map(item => [`a6:r:${item.request_id}`, item.group]));
    const before = sync.logs.map(({ channel: _channel, key: _key, marketplace: _marketplace, ...log }) => ({ ...log, group: labels.get(log.id)! }));
    expect(new Set(before.map(log => log.group))).toEqual(new Set(['Channel ID 5760', 'Channel ID 5761', 'Channel ID 6001', 'Channel ID 7465', 'Channel unavailable']));
    await store.mergeLogs('a6', 'usage', before, { replaceFrom: '' });
    await store.mergeLogs('a6', 'error', sync.errors!.map(({ channel: _channel, key: _key, ...error }) => ({ ...error, group: 'Channel ID 6165' })));
    await store.saveSnapshot('a6', { sync: { ...sync, logs: [], errors: undefined }, observedAt: iso(OBSERVED) });
    await store.saveProvider({ ...record(), errorLogRead: true, lastSync: { status: 'ok', at: iso(OBSERVED), message: null, dataFrom: iso(OBSERVED) } });
    const service = servicesOn(store, new A6Panel());
    const detail = await service.detail('a6');
    expect(new Set(detail.prices.map(price => price.group))).toEqual(new Set(['default']));
    const kimi = priceOf(detail.prices, 'kimi-k3');
    // What each request paid still gives the cost; nothing in these rows says it is a marketplace.
    expect(kimi.real).toEqual(priceOf(assemble({ upstreamId: 'a6', sync, usdPerRawUnit: 1, mappings: {}, observedAt: iso(OBSERVED) }).prices, 'kimi-k3').real);
    expect(kimi.seller).toBeUndefined();
    expect((await service.logs('a6', {})).items.find(log => log.id === 'a6:r:req-25')).toMatchObject({ group: 'default', channel: { name: 'Channel unavailable' } });
    const panel = (await service.errorPanels()).find(item => item.upstreamId === 'a6')!;
    expect(panel.state).toBe('read');
    expect(panel.errors.every(error => error.group === 'default' && error.channel?.name === 'Channel ID 6165')).toBe(true);
  });

  it('records only moves of the 4-hour average as its price changes, each once its 4 hours are over, and as it was kept', async () => {
    const store = new MemoryUpstreamStore();
    const panel = new A6Panel();
    await addProvider(store);
    const service = servicesOn(store, panel);
    await runSync(service, panel.transport, 'a6', OBSERVED);
    const shown = await service.changes('a6');
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.every(change => change.change.kind === 'price' && change.average && change.evidence.join() === 'logs')).toBe(true);
    // Each key's requests on their own: key-A's kimi-k3 moved at 12:00; key-D's has no 4 hours before to move against.
    expect(shown.filter(change => change.model === 'kimi-k3').map(change => change.at).sort()).toEqual(['2026-12-03T12:00:00.000Z']);
    expect(shown.find(change => change.model === 'kimi-k3' && change.at === '2026-12-03T12:00:00.000Z')).toMatchObject({ average: { requests: { before: 5, after: 12 }, multiplier: { from: 0.024 }, key: { key: '9001', name: 'key-A' } } });
    // At 16:45 the 4 hours from 16:00 are not over: more requests can still move that average, so only the earlier moves are kept.
    const kept = async () => (await store.listPriceChanges('a6')).map(row => `${row.model} ${row.at}`).sort();
    const over = shown.filter(change => Date.parse(change.at) + 4 * HOUR <= OBSERVED).map(change => `${change.model} ${change.at}`).sort();
    expect(over).toContain('kimi-k3 2026-12-03T12:00:00.000Z');
    expect(await kept()).toEqual(over);
    expect((await store.listPriceChanges('a6')).every(row => row.average)).toBe(true);
    // At 20:05 they are.
    await runSync(service, panel.transport, 'a6', Date.parse('2026-12-03T20:05:00.000Z'));
    const later = await service.changes('a6');
    expect(await kept()).toEqual(later.map(change => `${change.model} ${change.at}`).sort());
    // Once the older requests are no longer kept, each change is still shown as it was kept.
    await store.mergeLogs('a6', 'usage', [], { dropBefore: '2026-12-03T13:30:00.000Z' });
    const byId = (changes: PriceChange[]) => [...changes].sort((left, right) => left.id.localeCompare(right.id));
    expect(byId(await servicesOn(store, panel).changes('a6'))).toEqual(byId(later));
  });
});

// ---------------------------------------------------------------- Which key each account uses

describe('which provider key each of your accounts uses', () => {
  async function setUp(options: { syncUntil?: number } = {}) {
    const store = new MemoryUpstreamStore();
    const panel = new A6Panel();
    await addProvider(store);
    const service = servicesOn(store, panel);
    panel.until = options.syncUntil ?? Infinity;
    await runSync(service, panel.transport, 'a6', options.syncUntil ?? OBSERVED + 60_000);
    let clock = Date.parse('2026-12-03T16:15:00.000Z');
    let rows = ownRows;
    const own = new OwnService(service, () => 0, { gateway: () => sub2api(() => rows()), demo: false, now: () => clock });
    return {
      store, panel, service, own,
      at: (time: string) => { clock = Date.parse(time); },
      usage: (next: () => OwnRow[]) => { rows = next; },
    };
  }

  it('matches an account to its key from requests seen in both logs, gathering them over reads, and keeps the match', async () => {
    const f = await setUp();
    // 16:15: one request of each account so far, and Sub2API keeps requests one by one for half an hour.
    let platform = await f.own.platform();
    expect(accountOf(platform, '501').key).toBeNull();
    expect(accountOf(platform, '502').key).toBeNull();
    expect((await f.store.readKeyEvidence()).map(entry => [entry.accountId, entry.rows.map(row => row.key)])).toEqual([['501', ['9001']], ['502', ['9004']]]);
    // 16:52: Sub2API no longer has the 16:10 request one by one; with the two since, 501 has 3 of key-A's requests.
    f.at('2026-12-03T16:52:00.000Z');
    platform = await f.own.platform();
    expect(accountOf(platform, '501').key).toEqual({ key: '9001', name: 'key-A', source: 'auto', matched: 3, total: 3, at: iso(Date.parse('2026-12-03T16:43:53.000Z') - 4000) });
    // 502 has 2 of key-D's: not enough yet.
    expect(accountOf(platform, '502').key).toBeNull();
    expect(accountOf(platform, '503').key).toBeNull();
    // The keys each provider's logs show, to choose from.
    expect(platform.providers.find(provider => provider.upstreamId === 'a6')!.keys).toEqual(providerKeys(read().logs));

    // After a restart, with nothing new on your Sub2API, the kept evidence still says so.
    const again = new OwnService(servicesOn(f.store, f.panel), () => 0, { gateway: () => sub2api(() => []), demo: false, now: () => Date.parse('2026-12-03T19:00:00.000Z') });
    const restarted = await again.platform();
    expect(accountOf(restarted, '501').key).toMatchObject({ key: '9001', source: 'auto', matched: 3 });
  });

  it('puts the key you choose first, never changes it by matching, and goes back to the match when you clear it', async () => {
    const f = await setUp();
    await f.own.platform();
    f.at('2026-12-03T16:52:00.000Z');
    await f.own.platform();
    const chosenAt = Date.parse('2026-12-03T16:55:00.000Z');
    let platform = await f.own.setAccountKey('502', { upstreamId: 'a6', key: '9004' }, chosenAt);
    expect(accountOf(platform, '502').key).toEqual({ key: '9004', name: 'key-D', source: 'manual', matched: 0, total: 0, at: iso(chosenAt) });
    platform = await f.own.setAccountKey('501', { upstreamId: 'a6', key: '9004' }, chosenAt);
    expect(accountOf(platform, '501').key).toMatchObject({ key: '9004', source: 'manual' });
    // Another read matches 501 to key-A again, and your choice still stands.
    f.at('2026-12-03T17:00:00.000Z');
    platform = await f.own.platform();
    expect(accountOf(platform, '501').key).toMatchObject({ key: '9004', source: 'manual' });
    expect((await f.store.readKeyEvidence()).find(entry => entry.accountId === '501')!.rows.every(row => row.key === '9001')).toBe(true);
    // Choosing the same key again changes nothing, not even when it was chosen.
    platform = await f.own.setAccountKey('502', { upstreamId: 'a6', key: '9004' }, chosenAt + HOUR);
    expect(accountOf(platform, '502').key!.at).toBe(iso(chosenAt));
    platform = await f.own.setAccountKey('501', { upstreamId: 'a6', key: null });
    expect(accountOf(platform, '501').key).toMatchObject({ key: '9001', source: 'auto' });
    expect((await f.store.readChoices())!.accountKeys).toEqual({ 502: { upstreamId: 'a6', key: '9004', name: 'key-D', at: iso(chosenAt) } });

    const refused = async (accountId: string, input: { upstreamId: string; key: string | null }) => f.own.setAccountKey(accountId, input).then(() => null, (error: { status: number; code: string }) => [error.status, error.code]);
    expect(await refused('999', { upstreamId: 'a6', key: '9001' })).toEqual([404, 'ACCOUNT_NOT_FOUND']);
    expect(await refused('501', { upstreamId: 'nowhere', key: '9001' })).toEqual([400, 'UPSTREAM_NOT_FOUND']);
    expect(await refused('503', { upstreamId: 'a6', key: '9001' })).toEqual([400, 'ACCOUNT_UNMATCHED']);
    expect(await refused('501', { upstreamId: 'a6', key: 'no-such-key' })).toEqual([400, 'KEY_NOT_FOUND']);
  });

  it('costs each account at its own key’s price in margins', async () => {
    const f = await setUp();
    await f.own.platform();
    f.at('2026-12-03T16:52:00.000Z');
    const prices = (await f.service.detail('a6')).prices;
    const kimi = priceOf(prices, 'kimi-k3');
    const [keyA, keyD] = kimi.byKey!;
    expect(keyA!.real!.input).toBeLessThan(keyD!.real!.input!);
    // 501 uses key-A (matched), 502 key-D (chosen).
    await f.own.setAccountKey('502', { upstreamId: 'a6', key: '9004' });
    const matched = await f.own.margins(new Date('2026-12-03T16:52:00.000Z'));
    // Choosing key-D for 501 as well costs its requests at key-D's higher price.
    await f.own.setAccountKey('501', { upstreamId: 'a6', key: '9004' });
    const dearer = await f.own.margins(new Date('2026-12-03T16:52:00.000Z'));
    expect(matched.total.cost).toBeGreaterThan(0);
    expect(dearer.total.cost).toBeGreaterThan(matched.total.cost);
  });

  it('looks at a request only once the provider was read after it, and keeps the provider logs it matched', async () => {
    // The provider was read at 16:46. 502 sends a request like key-A's last one (16:43:53) at 16:44:30: its own log
    // is not among those read yet, so it waits rather than being matched to key-A's.
    const f = await setUp();
    const late: OwnRow = { ...mirror(read().logs.find(log => log.id === 'a6:r:req-14')!, 502, 950), created_at: '2026-12-03T16:44:30.000Z' };
    f.usage(() => [...ownRows().filter(row => row.id !== 902), late]);
    f.at('2026-12-03T16:52:00.000Z');
    await f.own.platform();
    const evidence = await f.store.readKeyEvidence();
    const second = evidence.find(entry => entry.accountId === '502')!;
    expect(second.rows.map(row => row.key)).toEqual(['9004']);
    expect(second.seen).not.toContain('950');
    expect(evidence.find(entry => entry.accountId === '501')!.credited).toEqual(['a6:r:req-13']);
  });

  it('matches again after a provider sync, with the read of your Sub2API in hand', async () => {
    // The provider was last read at 16:00, before any of the requests your Sub2API holds one by one at 16:52.
    const f = await setUp({ syncUntil: Date.parse('2026-12-03T16:00:00.000Z') });
    f.at('2026-12-03T16:52:00.000Z');
    expect(accountOf(await f.own.platform(), '501').key).toBeNull();
    expect(await f.store.readKeyEvidence()).toEqual([]);
    // A sync brings the provider's newer logs: matching runs without reading your Sub2API again.
    f.panel.until = Infinity;
    f.usage(() => { throw new Error('Your Sub2API is not read again.'); });
    await f.service.sync('a6');
    await vi.waitFor(async () => expect((await f.store.readKeyEvidence()).map(entry => [entry.accountId, entry.rows.length])).toEqual([['501', 2], ['502', 1]]));
  });
});

// ---------------------------------------------------------------- Routes

const base = '/portal/v1/admin/upstreams';
const profile = { id: '42', role: 'admin', status: 'active', username: 'Administrator', email: 'admin@example.test', avatarUrl: null, balance: '0', concurrency: 1 };
const instances: Array<ReturnType<typeof createApp>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const instance of instances.splice(0)) {
    await Promise.all([instance.store.close(), instance.analytics.close(), instance.websiteSettings.close(), instance.playgroundSettings.close(), instance.conversations.close(), instance.authFlows.close(), instance.upstreams.close()]);
  }
});
const dataOf = async <T = any>(response: Response) => ((await response.json()) as { data: T }).data; // eslint-disable-line @typescript-eslint/no-explicit-any
const errorOf = async (response: Response) => ((await response.json()) as { error: { code: string } }).error;

/** A BFF with the dashboard on, every part a fake. Live mode: a6api as its only provider, and a Sub2API with no traffic. */
async function server(mode: 'live' | 'demo') {
  const client = new Sub2ApiClient('https://account.test/api/v1', async input => {
    const path = new URL(String(input)).pathname.replace('/api/v1/', '');
    if (path !== 'user/profile' && !path.startsWith('admin/')) throw new Error(`Unexpected request to Sub2API: ${path}`);
    return new Response(JSON.stringify({ code: 0, data: path === 'user/profile' ? profile : {} }), { headers: { 'content-type': 'application/json' } });
  });
  const gateway = sub2api(() => []);
  const parts: Partial<UpstreamParts> = {
    transport: { async readAll() { return payloads(); } },
    icons: { async get(url) { return { status: 404, contentType: 'text/plain', body: new Uint8Array(), url }; } },
    prober: { async ping() { return { ok: true, ms: 40 }; } },
    gateway: read => ({ async read(endpoint, params) { if (read) await read(`admin/${endpoint}`); return gateway.read(endpoint, params); } }),
  };
  const instance = createApp(undefined, {
    client, analyticsEnabled: false,
    upstreams: mode === 'live' ? { enabled: true, mode, writes: false, encryptionKey: KEY, parts } : { enabled: true, mode, writes: false, instant: true },
  });
  instances.push(instance);
  const session = createSession({
    user: profile, tokens: { accessToken: 'admin-token', refreshToken: 'admin-refresh', expiresAt: Date.now() + HOUR },
    capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
  });
  await instance.store.set(session);
  const headers = { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' };
  const request = (path: string, init: RequestInit = {}) => instance.app.request(`${base}${path}`, { ...init, headers: { ...headers, ...init.headers as Record<string, string> } });
  const put = (path: string, body: unknown) => request(path, { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { request, put };
}

async function liveWithA6() {
  const f = await server('live');
  const created = await f.request('', {
    method: 'POST',
    body: JSON.stringify({ name: 'a6api', platform: 'newapi', baseUrl: BASE_URL, auth: { method: 'access_token', userId: '7', accessToken: 'fixture-token-5678' }, funding: { unit: 'USD', purchases: [{ paid: { amount: 10, currency: 'USD' }, received: 10 }] } }),
  });
  expect(created.status).toBe(201);
  const { id } = await dataOf<{ id: string }>(created);
  await vi.waitFor(async () => expect((await dataOf(await f.request(`/${id}`))).upstream.lastSync.status).toBe('ok'), { timeout: 10_000 });
  return { ...f, id };
}

describe('the account key routes', () => {
  it('read and change which key an account uses in live mode with changes off: only the dashboard’s own data changes', async () => {
    const f = await liveWithA6();
    expect((await dataOf(await f.request('/meta'))).writes).toBe(false);
    const view = await dataOf<{ accounts: Array<{ accountId: string; upstreamId: string | null; key: unknown }>; providers: Array<{ upstreamId: string; keys: Array<{ key: string }> }> }>(await f.request('/own/account-keys'));
    expect(view.accounts.find(account => account.accountId === '501')).toEqual({ accountId: '501', accountName: 'a6-main', upstreamId: f.id, key: null });
    expect(view.providers.find(provider => provider.upstreamId === f.id)!.keys.map(key => key.key)).toEqual(['9001', '9002', '9004']);

    const chosen = await f.put('/own/accounts/501/key', { upstreamId: f.id, key: '9004' });
    expect(chosen.status).toBe(200);
    expect(accountOf(await dataOf<OwnPlatform>(chosen), '501').key).toMatchObject({ key: '9004', name: 'key-D', source: 'manual' });
    const own = await dataOf<OwnPlatform>(await f.request('/own'));
    expect(accountOf(own, '501').key).toMatchObject({ key: '9004', source: 'manual' });
    expect(own.providers.find(provider => provider.upstreamId === f.id)!.keys!.map(key => key.name)).toEqual(['key-A', 'key-B', 'key-D']);
    const cleared = await f.put('/own/accounts/501/key', { upstreamId: f.id, key: null });
    expect(accountOf(await dataOf<OwnPlatform>(cleared), '501').key).toBeNull();

    expect((await f.put('/own/accounts/501/key', { upstreamId: f.id, key: '' })).status).toBe(400);
    expect((await f.put('/own/accounts/501/key', '{"upstreamId":')).status).toBe(400);
    const missing = await f.put('/own/accounts/999/key', { upstreamId: f.id, key: '9001' });
    expect([missing.status, (await errorOf(missing)).code]).toEqual([404, 'ACCOUNT_NOT_FOUND']);
  }, 20_000);

  it('limits how often a key can be chosen', async () => {
    const f = await liveWithA6();
    for (let index = 0; index < 60; index++) expect((await f.put('/own/accounts/501/key', { upstreamId: f.id, key: index % 2 ? '9001' : '9004' })).status).toBe(200);
    const limited = await f.put('/own/accounts/501/key', { upstreamId: f.id, key: '9001' });
    expect([limited.status, (await errorOf(limited)).code]).toEqual([429, 'RATE_LIMITED']);
  }, 30_000);

  it('works in demo mode, with the keys the sample panels’ logs show', async () => {
    const f = await server('demo');
    const view = await dataOf<{ accounts: Array<{ accountId: string; upstreamId: string | null; key: OwnAccount['key'] }>; providers: Array<{ upstreamId: string; keys: Array<{ key: string; name: string | null }> }> }>(await f.request('/own/account-keys'));
    const withKeys = view.providers.filter(provider => provider.keys.length);
    expect(withKeys.length).toBeGreaterThan(0);
    const account = view.accounts.find(item => withKeys.some(provider => provider.upstreamId === item.upstreamId))!;
    const provider = withKeys.find(item => item.upstreamId === account.upstreamId)!;
    const chosen = await f.put(`/own/accounts/${account.accountId}/key`, { upstreamId: provider.upstreamId, key: provider.keys[0]!.key });
    expect(chosen.status).toBe(200);
    expect(accountOf(await dataOf<OwnPlatform>(chosen), account.accountId).key).toMatchObject({ key: provider.keys[0]!.key, source: 'manual' });
  }, 30_000);
});
