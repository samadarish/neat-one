import { describe, expect, it } from 'vitest';
import type { LiveTraffic, LiveTrafficRequest } from '@kineticrouter/portal-contract';
import { LiveTrafficEngine } from './live-traffic-engine';

const base = Date.parse('2026-11-15T10:00:00Z');
const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
const finished = (id: string, model: string, createdAt: string): LiveTrafficRequest => ({
  id, createdAt, apiKeyName: 'Ds2', model, inputTokens: 900, outputTokens: 400, cacheReadTokens: 3000, cacheCreationTokens: 0, firstTokenMs: 700, durationMs: 5200, stream: true,
});
const snapshot = (seconds: number, running: number, requests: LiveTrafficRequest[]): LiveTraffic => ({
  generatedAt: at(seconds), pollMs: 6000, limited: false, keys: running ? [{ id: '1', name: 'Ds2', running }] : [], requests, errors: [],
});
type Inside = {
  threads: Array<{ kind: string; provider: string | null; tRoute0: number; tArrive: number; tFirst: number; delivered: number; out: number; beads: Array<{ te: number }> }>;
  t: number; step(dt: number): void; stageOf(thread: unknown, t: number): [string, number];
};
const inside = (engine: LiveTrafficEngine) => engine as unknown as Inside;
const advance = (engine: LiveTrafficEngine, seconds: number) => { for (let i = 0; i < Math.round(seconds * 10); i++) inside(engine).step(.1); };
const stage = (engine: LiveTrafficEngine, thread: unknown) => inside(engine).stageOf(thread, inside(engine).t)[0];
/** Where a bead is on its thread: 1 at the provider, 0 at the API key. Beads take 4.6 s end to end. */
const place = (engine: LiveTrafficEngine, bead: { te: number }) => 1 - (inside(engine).t - bead.te) / 4.6;

describe('running requests', () => {
  it('pass through kineticRouter and wait at the provider the key used last, not at the router', () => {
    const engine = new LiveTrafficEngine();
    engine.ingest(snapshot(0, 1, [finished('old', 'deepseek-flash', at(-120))]));
    const [thread] = inside(engine).threads;
    expect(thread).toMatchObject({ kind: 'running', provider: 'deepseek' });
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

  it('carry on from the provider when the finished record confirms it, and re-route when it names another', () => {
    const engine = new LiveTrafficEngine();
    engine.ingest(snapshot(0, 2, [finished('old', 'deepseek-flash', at(-120))]));
    advance(engine, 8);
    const [first, second] = inside(engine).threads;
    const arrived = first!.tArrive;
    engine.ingest(snapshot(8, 0, [finished('same', 'deepseek-flash', at(7)), finished('other', 'claude-sonnet-5-5', at(7.5)), finished('old', 'deepseek-flash', at(-120))]));
    expect(first).toMatchObject({ kind: 'request', provider: 'deepseek', tArrive: arrived });
    expect(second).toMatchObject({ kind: 'request', provider: 'anthropic' });
    expect(second!.tRoute0).toBeGreaterThanOrEqual(inside(engine).t);
  });
});
