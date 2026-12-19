import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { logger } from '../apps/bff/src/logger';
import { BACKGROUND_ENDPOINTS, createBackgroundReader, isKeyRefusal, type BackgroundEndpoint, type BackgroundOutcome } from '../apps/bff/src/upstreams/background-reader';
import { MemoryUpstreamStore } from '../apps/bff/src/upstreams/store';

// Stage 4 design, section 7 item 2: the background reader. A fake fetch stands in for your Sub2API; nothing is contacted.

const KEY = 'adm_sc_' + 'k'.repeat(32);
const BASE = 'https://sub2api.example/api/v1';
const now = Date.UTC(2026, 11, 6, 12);
const ago = (minutes: number, from = now) => new Date(from - minutes * 60_000).toISOString();

type Call = { url: URL; method: string; headers: Headers; signal: AbortSignal | null | undefined };
type Reply = { status: number; body: unknown } | Error;
const PATHS: Record<BackgroundEndpoint, string> = {
  usage: '/api/v1/admin/usage',
  requestErrors: '/api/v1/admin/ops/request-errors',
  upstreamErrors: '/api/v1/admin/ops/upstream-errors',
};
const page = (items: unknown[]) => ({ status: 200, body: { code: 0, message: 'success', data: { items, total: items.length, page: 1, page_size: 1000, pages: 1 } } });
const refused = (status: number) => ({ status, body: { code: status, message: `Key ${KEY} is not allowed here`, reason: 'refused' } });

/** A fake Sub2API: each list answers what `replies` says for it (a page of rows by default) and every call is recorded. */
function fakeSub2Api(replies: Partial<Record<BackgroundEndpoint, Reply | ((call: Call) => Promise<Response>)>> = {}, rows: Partial<Record<BackgroundEndpoint, unknown[]>> = {}) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const call: Call = { url, method: (init.method ?? 'GET').toUpperCase(), headers: new Headers(init.headers), signal: init.signal };
    calls.push(call);
    const endpoint = (Object.keys(PATHS) as BackgroundEndpoint[]).find(key => PATHS[key] === url.pathname);
    if (!endpoint) return new Response(JSON.stringify({ code: 404, message: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    const reply = replies[endpoint] ?? page(rows[endpoint] ?? []);
    if (typeof reply === 'function') return reply(call);
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const usageRow = (id: number, at: string) => ({ id, created_at: at, group_id: 7, account_id: 3, model: 'claude-x', input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0, actual_cost: 0.01, first_token_ms: 400, duration_ms: 900, stream: true });
const errorRow = (id: number, at: string) => ({ id, created_at: at, group_id: 7, account_id: 3, model: 'claude-x', status_code: 529, message: 'overloaded' });
const sample = {
  usage: [usageRow(3, ago(1)), usageRow(2, ago(5)), usageRow(1, ago(30))],
  requestErrors: [errorRow(11, ago(2)), errorRow(10, ago(20))],
  upstreamErrors: [errorRow(21, ago(3))],
};

function reader(fake: ReturnType<typeof fakeSub2Api>, store = new MemoryUpstreamStore(), controller = new AbortController()) {
  return { reader: createBackgroundReader({ baseUrl: BASE, key: KEY, signal: controller.signal, store, fetch: fake.fetch }), store, controller };
}

const target = logger as unknown as Record<symbol, unknown>;
const originalStream = target[pino.symbols.streamSym];
const originalLevel = logger.level;
afterEach(() => {
  target[pino.symbols.streamSym] = originalStream;
  logger.level = originalLevel;
});
/** Every line the BFF's logger writes from now on (a destination spy). */
function captureLogs() {
  const lines: string[] = [];
  target[pino.symbols.streamSym] = { write: (line: string) => { lines.push(line); } };
  logger.level = 'debug';
  return lines;
}

describe('the background reader', () => {
  it('reads only the three traffic lists, GET only, with the key in x-api-key and nothing else', async () => {
    const fake = fakeSub2Api({}, sample);
    const { reader: background, store } = reader(fake);
    const outcome = await background.ingest(now);
    expect(outcome).toEqual({ ok: true, opsRefused: { requestErrors: null, upstreamErrors: null }, counts: { usage: 3, requestErrors: 2, upstreamErrors: 1 }, complete: true });

    expect(fake.calls.map(call => call.url.pathname).sort()).toEqual(Object.values(PATHS).sort());
    for (const call of fake.calls) {
      expect(call.method).toBe('GET');
      expect(call.url.origin).toBe('https://sub2api.example');
      expect(call.url.searchParams.get('timezone')).toBe('UTC');
      expect(call.headers.get('x-api-key')).toBe(KEY);
      for (const header of ['authorization', 'x-admin-ui-request', 'x-user-ui-request', 'x-forwarded-for', 'cookie']) expect(call.headers.has(header), header).toBe(false);
      // The stop signal is combined with a timeout, never passed alone.
      expect(call.signal).toBeInstanceOf(AbortSignal);
      expect(call.signal!.aborted).toBe(false);
    }

    const stored = await store.readOwnTraffic(ago(7 * 24 * 60));
    expect(stored.requests.map(row => row.id).sort()).toEqual(['1', '2', '3']);
    expect(stored.requests.find(row => row.id === '3')).toMatchObject({ groupId: '7', accountId: '3', model: 'claude-x', inputTokens: 100, firstTokenMs: 400, durationMs: 900, stream: true });
    expect(stored.requestErrors.map(row => row.id).sort()).toEqual(['10', '11']);
    expect(stored.upstreamErrors.map(row => row.id)).toEqual(['21']);
    const cursors = await store.readOwnCursors();
    expect(cursors.usage?.through).toBe(new Date(now).toISOString());
    expect(cursors.requestErrors?.through).toBe(new Date(now).toISOString());
    expect(cursors.upstreamErrors?.through).toBe(new Date(now).toISOString());
  });

  it('reads from the stored cursors less the overlap, and counts nothing twice', async () => {
    const fake = fakeSub2Api({}, sample);
    const { reader: background, store } = reader(fake);
    await background.ingest(now);
    fake.calls.length = 0;
    const later = now + 60_000;
    const outcome = await background.ingest(later);
    expect(outcome.ok).toBe(true);
    const since = fake.calls.find(call => call.url.pathname === PATHS.requestErrors)!.url.searchParams.get('start_time');
    expect(since).toBe(new Date(now - 15 * 60_000).toISOString());
    const stored = await store.readOwnTraffic(ago(7 * 24 * 60));
    expect(stored.requests).toHaveLength(3);
    expect(stored.totals.reduce((sum, total) => sum + total.requests, 0)).toBe(3);
    expect(stored.requestErrors).toHaveLength(2);
  });

  it('refuses any other read before anything is sent', async () => {
    const fake = fakeSub2Api();
    const { reader: background } = reader(fake);
    // @ts-expect-error The background reader cannot read groups.
    await expect(background.read('groups', {})).rejects.toThrow(TypeError);
    for (const name of ['accounts', 'me', 'adminSettings', 'catalogue', '__proto__', 'toString']) {
      await expect(background.read(name as BackgroundEndpoint, {})).rejects.toThrow(TypeError);
    }
    expect(fake.calls).toHaveLength(0);
    expect(BACKGROUND_ENDPOINTS).toEqual(['usage', 'requestErrors', 'upstreamErrors']);
  });

  it('sends only a time range and a page, whatever else the parameters carry', async () => {
    const fake = fakeSub2Api({}, sample);
    const { reader: background } = reader(fake);
    await background.read('usage', { since: now - 3_600_000, until: now, page: 2, pageSize: 50, groupId: 'x', search: 'y', model: 'z' } as never);
    const url = fake.calls[0]!.url;
    expect(url.pathname).toBe(PATHS.usage);
    expect([...url.searchParams.keys()].sort()).toEqual(['end_date', 'page', 'page_size', 'sort_by', 'sort_order', 'start_date', 'timezone']);
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('page_size')).toBe('50');
  });

  it.each([
    [401, 'key_refused', true],
    [403, 'key_not_allowed', true],
    [404, 'key_not_allowed', true],
    [423, 'compliance', true],
    [500, 'unreachable', false],
    [502, 'unreachable', false],
    [503, 'unreachable', false],
  ] as const)('turns a %i on the requests into %s: nothing thrown, nothing added, no cursor moved', async (status, kind, refusal) => {
    const fake = fakeSub2Api({ usage: refused(status) }, sample);
    const { reader: background, store } = reader(fake);
    const outcome = await background.ingest(now);
    expect(outcome).toEqual({ ok: false, failure: { kind, status } });
    expect(isKeyRefusal((outcome as Extract<BackgroundOutcome, { ok: false }>).failure)).toBe(refusal);
    expect(JSON.stringify(outcome)).not.toContain(KEY);
    expect(await store.readOwnCursors()).toEqual({});
    expect((await store.readOwnTraffic(ago(7 * 24 * 60))).requests).toEqual([]);
    // The failure lists are not read after the requests fail.
    expect(fake.calls.every(call => call.url.pathname === PATHS.usage)).toBe(true);
  });

  it('turns a timeout (504) and an unreachable Sub2API (502) into unreachable', async () => {
    const timeout = fakeSub2Api({ usage: new DOMException('The operation was aborted due to timeout', 'TimeoutError') });
    expect(await reader(timeout).reader.ingest(now)).toEqual({ ok: false, failure: { kind: 'unreachable', status: 504 } });
    const down = fakeSub2Api({ usage: new TypeError('fetch failed') });
    expect(await reader(down).reader.ingest(now)).toEqual({ ok: false, failure: { kind: 'unreachable', status: 502 } });
    const html = fakeSub2Api({ usage: async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }) });
    expect(await reader(html).reader.ingest(now)).toEqual({ ok: false, failure: { kind: 'unreachable', status: 502 } });
  });

  it('keeps a failure list it may not read out, as the signed-in read does: the requests are added and that cursor stays', async () => {
    const fake = fakeSub2Api({}, sample);
    const { reader: background, store } = reader(fake);
    await background.ingest(now);
    const before = await store.readOwnCursors();

    const newer = { ...sample, usage: [usageRow(4, ago(0.5, now + 60_000)), ...sample.usage], requestErrors: [errorRow(12, ago(0.5, now + 60_000)), ...sample.requestErrors] };
    const refusing = fakeSub2Api({ requestErrors: refused(403) }, newer);
    const second = createBackgroundReader({ baseUrl: BASE, key: KEY, signal: new AbortController().signal, store, fetch: refusing.fetch });
    const outcome = await second.ingest(now + 60_000);
    // Requests are read from the cursor less 15 minutes: the 30-minute-old one is not read again.
    expect(outcome).toEqual({ ok: true, opsRefused: { requestErrors: 403, upstreamErrors: null }, counts: { usage: 3, requestErrors: 0, upstreamErrors: 1 }, complete: true });

    const after = await store.readOwnCursors();
    expect(after.requestErrors).toEqual(before.requestErrors);
    expect(after.usage!.through).toBe(new Date(now + 60_000).toISOString());
    expect(after.upstreamErrors!.through).toBe(new Date(now + 60_000).toISOString());
    const stored = await store.readOwnTraffic(ago(7 * 24 * 60));
    expect(stored.requests.map(row => row.id).sort()).toEqual(['1', '2', '3', '4']);
    expect(stored.requestErrors.map(row => row.id).sort()).toEqual(['10', '11']);
  });

  it('turns both failure lists refused into a read of the requests only', async () => {
    const fake = fakeSub2Api({ requestErrors: refused(404), upstreamErrors: refused(500) }, sample);
    const { reader: background, store } = reader(fake);
    expect(await background.ingest(now)).toEqual({ ok: true, opsRefused: { requestErrors: 404, upstreamErrors: 500 }, counts: { usage: 3, requestErrors: 0, upstreamErrors: 0 }, complete: true });
    const cursors = await store.readOwnCursors();
    expect(cursors.usage).toBeDefined();
    expect(cursors.requestErrors).toBeUndefined();
    expect(cursors.upstreamErrors).toBeUndefined();
  });

  it('stops when the scheduler stops: the read is aborted and nothing is added', async () => {
    const controller = new AbortController();
    const fake = fakeSub2Api({
      usage: call => new Promise<Response>((_, reject) => {
        call.signal!.addEventListener('abort', () => reject(call.signal!.reason), { once: true });
        queueMicrotask(() => controller.abort());
      }),
    }, sample);
    const { reader: background, store } = reader(fake, new MemoryUpstreamStore(), controller);
    expect(await background.ingest(now)).toEqual({ ok: false, failure: { kind: 'unreachable', status: null }, stopped: true });
    expect(await store.readOwnCursors()).toEqual({});
  });

  it('reports a storage failure as storage, logged without the key', async () => {
    const lines = captureLogs();
    const broken = new MemoryUpstreamStore();
    broken.readOwnCursors = async () => { throw Object.assign(new Error('database down'), { code: 'ECONNREFUSED' }); };
    const fake = fakeSub2Api({}, sample);
    expect(await reader(fake, broken).reader.ingest(now)).toEqual({ ok: false, failure: { kind: 'storage', status: null } });
    expect(fake.calls).toHaveLength(0);

    const failing = new MemoryUpstreamStore();
    failing.ingestOwnTraffic = async () => { throw new Error('database down'); };
    expect(await reader(fakeSub2Api({}, sample), failing).reader.ingest(now)).toEqual({ ok: false, failure: { kind: 'storage', status: null } });

    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.parse(lines[0]!)).toMatchObject({ scope: 'upstreams-background', failure: { name: 'Error', errorCode: 'ECONNREFUSED' } });
    expect(lines.join('')).not.toContain('database down');
    for (const line of lines) expect(line).not.toContain(KEY);
  });

  it('never puts the key in a log line or an outcome, even when Sub2API quotes it back', async () => {
    const lines = captureLogs();
    const outcomes: unknown[] = [];
    for (const replies of [{ usage: refused(401) }, { usage: refused(423) }, { requestErrors: refused(403), upstreamErrors: refused(403) }, {}]) {
      outcomes.push(await reader(fakeSub2Api(replies, sample)).reader.ingest(now));
    }
    expect(JSON.stringify(outcomes)).not.toContain(KEY);
    for (const line of lines) expect(line).not.toContain(KEY);
  });
});
