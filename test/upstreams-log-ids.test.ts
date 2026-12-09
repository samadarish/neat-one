import { describe, expect, it, vi } from 'vitest';
import type { UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { newApiErrorKey, newApiErrors, newApiLogs, newApiRowKey, originOf } from '@kineticrouter/upstream-client';
import { authSummary } from '../apps/bff/src/upstreams/connection';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import { findOldLogs } from '../apps/bff/src/upstreams/price-history';
import { testPrompt } from '../apps/bff/src/upstreams/probe-live';
import { createCredentialBox } from '../apps/bff/src/upstreams/secrets';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type StoredAuth, type UpstreamRecord, type UpstreamStore } from '../apps/bff/src/upstreams/store';
import { runSync } from '../apps/bff/src/upstreams/sync';
import type { ReadOptions, UpstreamTransport } from '../apps/bff/src/upstreams/transport';

/**
 * New API log rows are told apart by `request_id`, never by the row's `id`:
 * a6api (a New API fork, read on 6 Dec 2026) numbers its log rows by their
 * position in each reply, 1 = newest, so every new request moves every id on
 * by one. Fake panels only; nothing is contacted.
 */

const KEY = 'k'.repeat(24) + '-current-key-for-tests';
const HOUR = 3_600_000;
const day = (date: number, hour = 0) => Date.UTC(2026, 11, date, hour);
const iso = (time: number) => new Date(time).toISOString();
const token: StoredAuth = { method: 'access_token', userId: '1', accessToken: 'token-for-tests-1234' };
const TEST_KEY = 'kr-pt-abcde12345-1';

type Row = { seq: number; at: number; type: 2 | 5; model: string; key: string; keyId: number; request: number; channel?: number };

/** A New API panel like a6api: each reply numbers its rows by position, 1 = newest; every request has its own request_id. */
class PositionalPanel {
  rows: Row[] = [];
  reads: ReadOptions[] = [];
  private seq = 0;
  /** `retryOf`: another failed attempt of that request, with its request_id (New API writes one error row per channel tried). */
  add(at: number, options: { model?: string; key?: string; keyId?: number; error?: boolean; channel?: number; retryOf?: Row } = {}): Row {
    const seq = ++this.seq;
    const row: Row = { seq, at, type: options.error ? 5 : 2, model: options.model ?? 'm', key: options.key ?? 'kr-pool-1', keyId: options.keyId ?? 7, request: options.retryOf?.request ?? seq, ...(options.channel ? { channel: options.channel } : {}) };
    this.rows.push(row);
    return row;
  }
  /** A row as the panel shows it at `position` of a reply. */
  raw(row: Row, position: number): Record<string, unknown> {
    const common = { id: position, request_id: `20261206${String(row.request).padStart(6, '0')}abcdefghijklmnopqrstuv`, created_at: Math.floor(row.at / 1000), type: row.type, group: 'default', model_name: row.model, token_name: row.key, token_id: row.keyId };
    return row.type === 5
      ? { ...common, channel: row.channel ?? 0, content: 'No available channel', other: JSON.stringify({ status_code: 503, error_type: 'new_api_error' }) }
      : { ...common, quota: 1500, prompt_tokens: 1000, completion_tokens: 100, use_time: 2, is_stream: true, channel: 0, other: JSON.stringify({ model_ratio: 1, group_ratio: 1, completion_ratio: 5, model_price: -1 }) };
  }
  /** One query's reply: rows of `type` from `from` on, newest first, numbered by position. */
  reply(type: 2 | 5, now: number, from: number) {
    return this.rows.filter(row => row.type === type && row.at <= now && row.at >= from).sort((left, right) => right.at - left.at || right.seq - left.seq).map((row, index) => this.raw(row, index + 1));
  }
  /** The id a row is kept under: never its position. */
  id(row: Row) {
    const raw = this.raw(row, 0);
    return row.type === 5 ? `p:err:${newApiErrorKey(raw)}` : `p:${newApiRowKey(raw)}`;
  }
  transport: UpstreamTransport = {
    readAll: async (_target, _adapter, now, options = {}) => {
      this.reads.push(structuredClone(options));
      const since = (value: string | number | undefined) => typeof value === 'string' ? Date.parse(value) : -Infinity;
      const logs = this.reply(2, now, since(options.since?.logs)), errors = this.reply(5, now, since(options.since?.errors));
      return {
        status: { success: true, data: { version: 'v0.9.0', quota_per_unit: 500_000, quota_display_type: 'USD' } },
        self: { success: true, data: { quota: 5_000_000, group: 'default' } },
        groups: { success: true, data: { default: { ratio: 1, desc: 'Default' } } },
        pricing: { success: true, group_ratio: { default: 1 }, data: [] },
        logs: { success: true, data: { items: logs, total: logs.length } },
        errors: { success: true, data: { items: errors, total: errors.length } },
      };
    },
  };
}

const box = createCredentialBox({ mode: 'live', encryptionKey: KEY });

async function setUp(panel: PositionalPanel): Promise<{ store: UpstreamStore; service: UpstreamService }> {
  const store = new MemoryUpstreamStore();
  const record: UpstreamRecord = {
    id: 'p', name: 'Panel', platform: 'newapi', baseUrl: 'https://panel.example', website: '', icon: null, iconCheckedAt: null, routes: [], routeTests: [], preferredRoute: null,
    errorLogRead: false, auth: authSummary(token), funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [{ paid: { amount: 10, currency: 'USD' }, received: 10 }] },
    notes: '', createdAt: iso(day(1)), lastSync: { status: 'never', at: null, message: null, dataFrom: null }, credentialsRejected: false,
  };
  await store.saveProvider(record, box.seal({ providerId: 'p', origin: originOf(record.baseUrl), auth: token }));
  // Live mode's composition: no sample panels, so reads are incremental.
  const service = new UpstreamService(store, panel.transport, new FixtureIconFetcher(() => 0), new FixtureRouteProber(0), { credentials: box });
  return { store, service };
}

const all = { limit: Number.MAX_SAFE_INTEGER };
const ids = (logs: Array<{ id: string }>) => logs.map(log => log.id).sort();

describe('New API log rows', () => {
  const row = (extra: Record<string, unknown>) => ({
    created_at: 1_764_900_000, type: 2, model_name: 'm', group: 'default', token_id: 7, token_name: 'kr-pool-1', quota: 1500, prompt_tokens: 1000, completion_tokens: 100,
    use_time: 2, is_stream: true, channel: 3, other: JSON.stringify({ model_ratio: 1, group_ratio: 1, completion_ratio: 5, model_price: -1 }), ...extra,
  });
  const read = (items: unknown[]) => newApiLogs({ success: true, data: { items } }, 'p');

  it('are kept by their request_id, never by the panel’s id', () => {
    expect(read([row({ id: 5, request_id: 'req-abc' })])[0]!.id).toBe('p:r:req-abc');
    expect(read([row({ id: 6, request_id: 'req-abc' })])[0]!.id).toBe('p:r:req-abc');
    const [error] = newApiErrors({ success: true, data: { items: [{ id: 2, request_id: 'req-err', type: 5, created_at: 1_764_900_000, content: 'No available channel' }] } }, 'p');
    expect(error!.id).toMatch(/^p:err:r:req-err:[0-9a-f]{14}$/);
  });

  it('keep each failed attempt of one request: New API writes an error row per channel tried, all with its request_id', () => {
    const attempt = (extra: Record<string, unknown>) => ({ request_id: 'req-same', type: 5, created_at: 1_764_900_000, model_name: 'm', channel: 11, content: 'No available channel', other: '{"status_code":503}', ...extra });
    const errors = (items: unknown[]) => newApiErrors({ success: true, data: { items } }, 'p').map(log => log.id);
    const first = errors([attempt({ id: 1 }), attempt({ id: 2, channel: 12 }), attempt({ id: 3, created_at: 1_764_900_001 }), attempt({ id: 4, content: 'Too many requests', other: '{"status_code":429}' })]);
    expect(new Set(first).size).toBe(4);
    expect(first.every(id => id.startsWith('p:err:r:req-same:'))).toBe(true);
    // The same attempts read again at other positions keep their ids.
    expect(errors([attempt({ id: 9, channel: 12 }), attempt({ id: 8 })])).toEqual([first[1], first[0]]);
  });

  it('without a request_id, keep the same id across reads in which the panel’s id changed, and differ by what they say', () => {
    const first = read([row({ id: 1 }), row({ id: 2, created_at: 1_764_899_990 })]);
    // A new request arrived: every row moved on by one.
    const second = read([row({ id: 1, created_at: 1_764_900_010 }), row({ id: 2 }), row({ id: 3, created_at: 1_764_899_990 })]);
    expect(first.map(log => log.id)).toEqual([second[1]!.id, second[2]!.id]);
    expect(new Set(second.map(log => log.id)).size).toBe(3);
    expect(second[1]!.id).toMatch(/^p:f:[0-9a-f]{14}$/);
    // An empty request_id counts as none.
    expect(read([row({ id: 9, request_id: '  ' })])[0]!.id).toBe(first[0]!.id);
    // Every field that tells two requests apart counts, the raw `other` too.
    for (const change of [{ quota: 1501 }, { token_id: 8 }, { completion_tokens: 101 }, { channel: 4 }, { other: '{}' }]) expect(read([row(change)])[0]!.id).not.toBe(first[0]!.id);
    const errors = (id: number) => newApiErrors({ success: true, data: { items: [{ id, type: 5, created_at: 1_764_900_000, content: 'No available channel', model_name: 'm' }] } }, 'p');
    expect(errors(1)[0]!.id).toBe(errors(4)[0]!.id);
    expect(errors(1)[0]!.id).toMatch(/^p:err:f:[0-9a-f]{14}$/);
    expect(newApiRowKey(row({ request_id: 'x' }))).toBe('r:x');
  });
});

describe('a sync of a New API panel that numbers its rows by position', () => {
  it('loses no earlier row and keeps none twice when new requests arrive between syncs, and keeps a test key’s row as a test row the pages show', async () => {
    const panel = new PositionalPanel();
    const { store, service } = await setUp(panel);
    for (const hour of [1, 2, 3]) panel.add(day(1, hour));
    const firstTest = panel.add(day(1, 2) + 30 * 60_000, { model: 'tm', key: TEST_KEY, keyId: 41 });
    panel.add(day(1, 1) + 30 * 60_000, { error: true });
    await runSync(service, panel.transport, 'p', day(1, 12));
    for (const hour of [1, 2]) panel.add(day(2, hour));
    // The test row's position in the next read is an id an earlier usage row had.
    const secondTest = panel.add(day(2, 3), { model: 'tm', key: TEST_KEY, keyId: 41 });
    panel.add(day(2, 4));
    panel.add(day(2, 4) + 60_000, { error: true });
    await runSync(service, panel.transport, 'p', day(2, 12));
    expect(panel.reads[1]).toEqual({ since: { logs: iso(day(1, 3)), errors: iso(day(1, 1) + 30 * 60_000) } });

    const usage = panel.rows.filter(row => row.type === 2 && row.key !== TEST_KEY);
    expect(ids(await store.readLogs('p', 'usage', all))).toEqual(usage.map(row => panel.id(row)).sort());
    expect(ids(await store.readLogs('p', 'error', all))).toEqual(panel.rows.filter(row => row.type === 5).map(row => panel.id(row)).sort());
    const tests = await store.readLogs('p', 'test', all);
    expect(ids(tests)).toEqual([panel.id(firstTest), panel.id(secondTest)].sort());
    expect(tests.every(log => log.test && log.key?.name === TEST_KEY)).toBe(true);
    // Shown with the usage rows, and its price is learned from the test.
    const shown = await service.logs('p', {});
    expect(shown.total).toBe(usage.length + 2);
    expect(ids(shown.items.filter(log => log.test))).toEqual(ids(tests));
    expect((await service.detail('p')).prices.find(price => price.model === 'tm')).toMatchObject({ source: 'usage_logs', derivation: { fromTest: true } });
  });

  it('keeps each failed attempt of one request, on both sides of a sync', async () => {
    const panel = new PositionalPanel();
    const { store, service } = await setUp(panel);
    panel.add(day(1, 2));
    const failed = panel.add(day(1, 3), { error: true, channel: 11 });
    panel.add(day(1, 3) + 1_000, { error: true, channel: 12, retryOf: failed });
    await runSync(service, panel.transport, 'p', day(1, 12));
    // Read again from the newest kept error: the second attempt of the earlier request comes back with two new ones.
    const later = panel.add(day(2, 1), { error: true, channel: 11 });
    panel.add(day(2, 1), { error: true, channel: 12, retryOf: later });
    await runSync(service, panel.transport, 'p', day(2, 12));
    const errors = await store.readLogs('p', 'error', all);
    expect(ids(errors)).toEqual(panel.rows.filter(row => row.type === 5).map(row => panel.id(row)).sort());
    expect(errors).toHaveLength(4);
    expect(errors.map(log => log.channel?.id).sort()).toEqual(['11', '11', '12', '12']);
  });
});

describe('rows kept under the old ids', () => {
  /** What the old sync kept: each row under `p:<its position in the read>` (`p:err:<n>` for errors). */
  const oldStyle = (panel: PositionalPanel, now: number): { usage: UsageLog[]; errors: ReturnType<typeof newApiErrors> } => ({
    usage: newApiLogs({ success: true, data: { items: panel.reply(2, now, -Infinity) } }, 'p').map((log, index) => ({ ...log, id: `p:${index + 1}` })),
    errors: newApiErrors({ success: true, data: { items: panel.reply(5, now, -Infinity) } }, 'p').map((log, index) => ({ ...log, id: `p:err:${index + 1}` })),
  });

  it('are read again from the oldest one and kept under their new ids by the next sync, once; one the panel no longer has stays', async () => {
    const panel = new PositionalPanel();
    const { store, service } = await setUp(panel);
    for (const hour of [2, 3, 4, 5]) panel.add(day(1, hour));
    const test = panel.add(day(1, 4) + 60_000, { model: 'tm', key: TEST_KEY, keyId: 41 });
    for (const hour of [3, 6]) panel.add(day(1, hour) + 30 * 60_000, { error: true, channel: 11 });
    // A second failed attempt of the newest failed request: its own old id then, and its own new one after.
    panel.add(day(1, 6) + 31 * 60_000, { error: true, channel: 12, retryOf: panel.rows.at(-1) });
    const before = oldStyle(panel, day(1, 12));
    const usage = before.usage.filter(log => log.key?.name !== TEST_KEY), tested = before.usage.filter(log => log.key?.name === TEST_KEY);
    // An older request the panel no longer gives, and the test row kept under the id a usage row also had.
    const gone: UsageLog = { ...usage[0]!, id: 'p:9', at: iso(day(1, 1)), outputTokens: 120 };
    await store.mergeLogs('p', 'usage', [...usage, gone]);
    await store.mergeLogs('p', 'test', tested.map(log => ({ ...log, id: usage[0]!.id, test: true })));
    await store.mergeLogs('p', 'error', before.errors);
    expect(await findOldLogs(store, 'p')).toMatchObject({ options: { since: { logs: iso(day(1, 1)), errors: iso(day(1, 3) + 30 * 60_000) } } });

    panel.add(day(1, 13));
    await runSync(service, panel.transport, 'p', day(1, 14));
    expect(panel.reads[0]).toEqual({ since: { logs: iso(day(1, 1)), errors: iso(day(1, 3) + 30 * 60_000) } });
    const kept = await store.readLogs('p', 'usage', all);
    const onPanel = panel.rows.filter(row => row.type === 2 && row.key !== TEST_KEY);
    expect(ids(kept.filter(log => log.id.startsWith('p:r:')))).toEqual(onPanel.map(row => panel.id(row)).sort());
    // The request the panel no longer gives keeps its place under an id of what it says.
    expect(kept).toHaveLength(onPanel.length + 1);
    expect(kept.find(log => log.at === gone.at)).toMatchObject({ id: expect.stringMatching(/^p:k:[0-9a-f]{14}$/), outputTokens: 120 });
    expect(before.errors).toHaveLength(3);
    expect(ids(await store.readLogs('p', 'error', all))).toEqual(panel.rows.filter(row => row.type === 5).map(row => panel.id(row)).sort());
    expect(await store.readLogs('p', 'error', all)).toHaveLength(3);
    // The test row is kept once, under an id no usage row has; the panel's copy of it was not added again.
    const tests = await store.readLogs('p', 'test', all);
    expect(tests).toHaveLength(1);
    expect(tests[0]).toMatchObject({ id: expect.stringMatching(/^p:k:[0-9a-f]{14}$/), test: true, at: iso(test.at) });
    expect((await service.logs('p', {})).items.filter(log => log.test)).toHaveLength(1);
    expect(await findOldLogs(store, 'p')).toBeUndefined();

    // The next sync reads only what is newer, as usual.
    panel.add(day(1, 15));
    await runSync(service, panel.transport, 'p', day(1, 16));
    expect(panel.reads[1]).toEqual({ since: { logs: iso(day(1, 13)), errors: iso(day(1, 6) + 31 * 60_000) } });
    expect(await store.readLogs('p', 'usage', all)).toHaveLength(onPanel.length + 2);
  });

  it('are looked for with a cheap check first, so a provider without them is not read in full on every sync', async () => {
    const panel = new PositionalPanel();
    const { store } = await setUp(panel);
    panel.add(day(1, 2));
    await store.mergeLogs('p', 'usage', newApiLogs({ success: true, data: { items: panel.reply(2, day(1, 12), -Infinity) } }, 'p'));
    const reads = vi.spyOn(store, 'readLogs');
    expect(await findOldLogs(store, 'p')).toBeUndefined();
    expect(reads).not.toHaveBeenCalled();
  });

  it('a kind with no old rows is read from its newest kept row', async () => {
    const panel = new PositionalPanel();
    const { store } = await setUp(panel);
    panel.add(day(1, 2));
    panel.add(day(1, 3), { error: true });
    const before = oldStyle(panel, day(1, 12));
    await store.mergeLogs('p', 'usage', before.usage.map(log => ({ ...log, id: `p:r:fresh-${log.at}` })));
    await store.mergeLogs('p', 'error', before.errors);
    expect((await findOldLogs(store, 'p'))!.options).toEqual({ since: { logs: iso(day(1, 2)), errors: iso(day(1, 3)) } });
    expect((await findOldLogs(store, 'p'))!.usage).toEqual([]);
  });
});

describe('the test prompt', () => {
  const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

  it('asks for a set number of short lines sized to max_tokens, then to stop, never to keep going', () => {
    const prompt = testPrompt(1_200, 60);
    expect(prompt).toMatch(/^Write exactly 8 numbered lines\b/);
    expect(prompt).toContain('Then stop');
    expect(prompt).not.toMatch(/keep going|until you are stopped/);
    expect(testPrompt(0, 400)).toMatch(/^Write exactly 50 numbered lines\b/);
    expect(testPrompt(0, 21)).toMatch(/^Write exactly 3 numbered lines\b/);
    expect(testPrompt(0, 12)).toBe('Reply with the single word: ok.');
  });

  it('is still padded to about the input asked for', () => {
    expect(words(testPrompt(1_200, 60))).toBeGreaterThan(1_150);
    expect(words(testPrompt(1_200, 60))).toBeLessThan(1_250);
    expect(words(testPrompt(30, 60))).toBeLessThan(40);
    expect(words(testPrompt(500, 1)) - words(testPrompt(0, 1))).toBe(470);
  });
});
