import { describe, expect, it } from 'vitest';
import type { LiveTraffic, LiveTrafficError, LiveTrafficRequest } from '@kineticrouter/portal-contract';
import { LiveTrafficEngine } from './live-traffic-engine';

const base = Date.parse('2026-11-15T10:00:00Z');
const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
const finished = (id: string, model: string, createdAt: string): LiveTrafficRequest => ({
  id, createdAt, apiKeyName: 'Ds2', model, inputTokens: 900, outputTokens: 400, cacheReadTokens: 3000, cacheCreationTokens: 0, firstTokenMs: 700, durationMs: 5200, stream: true,
});
const snapshot = (seconds: number, running: number, requests: LiveTrafficRequest[], errors: LiveTrafficError[] = []): LiveTraffic => ({
  generatedAt: at(seconds), pollMs: 6000, limited: false, keys: running ? [{ id: '1', name: 'Ds2', running }] : [], requests, errors,
});
const failed = (id: string, statusCode: number, createdAt: string, category = 'upstream'): LiveTrafficError => ({ id, createdAt, apiKeyName: 'Ds2', model: 'deepseek-flash', statusCode, category });
type Inside = {
  threads: Array<{ kind: string; provider: string | null; atRouter: boolean; link: number; tRoute0: number; tArrive: number; tFirst: number; tFail: number; delivered: number; out: number; beads: Array<{ te: number }> }>;
  t: number; step(dt: number): void; stageOf(thread: unknown, t: number): [string, number];
};
const inside = (engine: LiveTrafficEngine) => engine as unknown as Inside;
const advance = (engine: LiveTrafficEngine, seconds: number) => { for (let i = 0; i < Math.round(seconds * 10); i++) inside(engine).step(.1); };
const stage = (engine: LiveTrafficEngine, thread: unknown) => inside(engine).stageOf(thread, inside(engine).t)[0];
/** Where a bead is on its thread: 1 at the provider, 0 at the API key. Beads take 4.6 s end to end. */
const place = (engine: LiveTrafficEngine, bead: { te: number }) => 1 - (inside(engine).t - bead.te) / 4.6;

describe('running requests', () => {
  it('pass through kineticRouter towards the providers without naming one, even when the key has used one before', () => {
    const engine = new LiveTrafficEngine();
    engine.ingest(snapshot(0, 1, [finished('old', 'deepseek-flash', at(-120))]));
    const [thread] = inside(engine).threads;
    expect(thread).toMatchObject({ kind: 'running', provider: null });
    expect(Number.isFinite(thread!.tRoute0)).toBe(true);
    advance(engine, thread!.tArrive + .2);
    expect(stage(engine, thread)).toBe('wait');
  });

  it('stream back all the way to the key once the account usually has its first token', () => {
    const engine = new LiveTrafficEngine();
    engine.ingest(snapshot(0, 1, [{ ...finished('old', 'deepseek-flash', at(-60)), firstTokenMs: 9000 }]));
    const [thread] = inside(engine).threads;
    advance(engine, 8);
    expect(stage(engine, thread)).toBe('wait');
    advance(engine, 9);
    expect(stage(engine, thread)).toBe('stream');
    // The oldest dot still on its way has passed kineticRouter and is close to the key, not stopped at the router.
    expect(thread!.beads.length).toBeGreaterThan(0);
    expect(place(engine, thread!.beads[0]!)).toBeLessThan(.2);
    // Its token count is not known while it runs, so nothing is added at the key.
    expect(thread!.delivered).toBe(0);
  });

  it('carry straight on when the record arrives mid-stream, then deliver its real tokens', () => {
    const engine = new LiveTrafficEngine();
    engine.ingest(snapshot(0, 1, [finished('old', 'deepseek-flash', at(-120))]));
    advance(engine, 9);
    const [thread] = inside(engine).threads;
    expect(stage(engine, thread)).toBe('stream');
    engine.ingest(snapshot(9, 0, [finished('done', 'deepseek-flash', at(8)), finished('old', 'deepseek-flash', at(-120))]));
    expect(thread).toMatchObject({ kind: 'request' });
    const stages = new Set<string>();
    for (let i = 0; i < 30; i++) { inside(engine).step(.1); stages.add(stage(engine, thread)); }
    expect(stages.has('wait')).toBe(false);
    advance(engine, 9);
    expect(thread!.delivered).toBe(thread!.out);
  });

  it('still leave the router when the key has no history yet', () => {
    const engine = new LiveTrafficEngine();
    engine.ingest(snapshot(0, 1, []));
    const [thread] = inside(engine).threads;
    expect(thread).toMatchObject({ kind: 'running', provider: null });
    expect(Number.isFinite(thread!.tRoute0)).toBe(true);
  });

  it('do not draw a request that starts while another is running to the provider of the other', () => {
    const engine = new LiveTrafficEngine();
    engine.ingest(snapshot(0, 1, [finished('old', 'deepseek-flash', at(-120))]));
    advance(engine, 6);
    engine.ingest(snapshot(6, 2, [finished('old', 'deepseek-flash', at(-120))]));
    expect(inside(engine).threads.map(thread => [thread.kind, thread.provider])).toEqual([['running', null], ['running', null]]);
    // The newer one finishes at Anthropic: one thread moves over there, the other stays unnamed.
    advance(engine, 6);
    engine.ingest(snapshot(12, 1, [finished('new', 'claude-sonnet-5-5', at(5)), finished('old', 'deepseek-flash', at(-120))]));
    expect(inside(engine).threads.map(thread => [thread.kind, thread.provider])).toEqual([['request', 'anthropic'], ['running', null]]);
  });

  it('move over to the provider each record names, carrying on from where they are', () => {
    const engine = new LiveTrafficEngine();
    engine.ingest(snapshot(0, 2, [finished('old', 'deepseek-flash', at(-120))]));
    advance(engine, 8);
    const [first, second] = inside(engine).threads;
    const arrived = [first!.tArrive, second!.tArrive], now = inside(engine).t;
    engine.ingest(snapshot(8, 0, [finished('same', 'deepseek-flash', at(7)), finished('other', 'claude-sonnet-5-5', at(7.5)), finished('old', 'deepseek-flash', at(-120))]));
    expect(first).toMatchObject({ kind: 'request', provider: 'deepseek', tArrive: arrived[0], link: now });
    expect(second).toMatchObject({ kind: 'request', provider: 'anthropic', tArrive: arrived[1], link: now });
    // Neither goes back through kineticRouter: both keep streaming while they move over.
    const stages = new Set<string>();
    for (let i = 0; i < 30; i++) { inside(engine).step(.1); stages.add(stage(engine, first)); stages.add(stage(engine, second)); }
    expect([...stages].filter(name => ['connect', 'hold', 'route', 'dispatch', 'wait'].includes(name))).toEqual([]);
  });

  it('turn red at the provider only once they have moved over to it', () => {
    const engine = new LiveTrafficEngine();
    engine.ingest(snapshot(0, 1, []));
    advance(engine, 8);
    const [thread] = inside(engine).threads, now = inside(engine).t;
    engine.ingest(snapshot(8, 0, [], [failed('boom', 502, at(7))]));
    expect(thread).toMatchObject({ kind: 'error', provider: 'deepseek', atRouter: false, link: now });
    expect(thread!.tFail).toBeGreaterThanOrEqual(now + 1.6);
  });

  it('are not taken over by a request kineticRouter turned away, which never ran', () => {
    const engine = new LiveTrafficEngine();
    engine.ingest(snapshot(0, 1, []));
    advance(engine, 3);
    engine.ingest(snapshot(3, 1, [], [failed('denied', 401, at(2), 'auth')]));
    const threads = inside(engine).threads;
    expect(threads.map(thread => [thread.kind, thread.atRouter])).toEqual([['running', false], ['error', true]]);
  });
});
