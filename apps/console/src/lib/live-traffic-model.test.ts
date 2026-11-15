import { describe, expect, it } from 'vitest';
import type { LiveTraffic, LiveTrafficRequest } from '@kineticrouter/portal-contract';
import { calculateCacheHitRate } from '@kineticrouter/sub2api-client';
import { ageOf, cacheShare, errorReason, failedAtRouter, initials, liveStats, providerOf, providerStats } from './live-traffic-model';

const now = '2026-11-15T10:00:00Z';
const ago = (seconds: number) => new Date(Date.parse(now) - seconds * 1000).toISOString();
const request = (overrides: Partial<LiveTrafficRequest> = {}): LiveTrafficRequest => ({
  id: '1', createdAt: ago(10), apiKeyName: 'laptop', model: 'deepseek-flash', inputTokens: 1000, outputTokens: 600,
  cacheReadTokens: 3000, cacheCreationTokens: 0, firstTokenMs: 500, durationMs: 4000, stream: true, ...overrides,
});
const snapshot = (overrides: Partial<LiveTraffic> = {}): LiveTraffic => ({ generatedAt: now, pollMs: 6000, limited: false, keys: [], requests: [], errors: [], ...overrides });

describe('live traffic figures', () => {
  it('counts concurrency from the gateway and everything else from the requests themselves', () => {
    const stats = liveStats(snapshot({
      keys: [{ id: '1', name: 'laptop', running: 2 }, { id: '2', name: 'ci', running: 1 }],
      requests: [request({ id: 'a' }), request({ id: 'b', createdAt: ago(40), firstTokenMs: 1500, durationMs: 8000, outputTokens: 300 }), request({ id: 'old', createdAt: ago(200), firstTokenMs: 1000, durationMs: 6000 })],
      errors: [{ id: 'e', createdAt: ago(20), apiKeyName: 'laptop', model: 'gemini-3.8-flash', statusCode: 429, category: 'rate_limit' }],
    }));
    expect(stats.concurrent).toBe(3);
    expect(stats.requestsPerMinute).toBe(3);
    expect(stats.firstTokenMs).toBe(1000);
    expect(stats.latencyMs).toBe(6000);
    expect(stats.outputPerSecond).toBeCloseTo(900 / 60);
    expect(stats.errors).toBe(1);
  });

  it('uses the Usage page formula for cache hit rate', () => {
    const requests = [request({ inputTokens: 1200, cacheReadTokens: 9000, cacheCreationTokens: 300 }), request({ id: '2', inputTokens: 500, cacheReadTokens: 0, cacheCreationTokens: 0 })];
    expect(liveStats(snapshot({ requests })).cacheHitRate).toBeCloseTo(calculateCacheHitRate(1700, 9000, 300));
    expect(liveStats(snapshot()).cacheHitRate).toBeNull();
  });

  it('reports no error figure when the account cannot see failed requests', () => {
    expect(liveStats(snapshot({ errors: null })).errors).toBeNull();
  });

  it('ignores records outside the windows and records with unreadable times', () => {
    const stats = liveStats(snapshot({ requests: [request({ createdAt: ago(600) }), request({ id: 'bad', createdAt: 'not a date' })] }));
    expect(stats).toMatchObject({ requestsPerMinute: 0, firstTokenMs: null, latencyMs: null, outputPerSecond: 0 });
    expect(ageOf('not a date', snapshot())).toBe(Infinity);
  });

  it('gives each provider its own speed and first token', () => {
    const data = snapshot({ requests: [request({ outputTokens: 1200 }), request({ id: '2', model: 'claude-sonnet-5-5', outputTokens: 60, firstTokenMs: 900 })] });
    expect(providerStats(data, 'deepseek')).toEqual({ outputPerSecond: 20, firstTokenMs: 500 });
    expect(providerStats(data, 'anthropic')).toEqual({ outputPerSecond: 1, firstTokenMs: 900 });
  });
});

describe('live traffic labels', () => {
  it('groups models under their provider, as the console icons do', () => {
    expect(providerOf('claude-opus-5-5')).toBe('anthropic');
    expect(providerOf('glm-5.3-flash')).toBe('zhipu');
    expect(providerOf('kimi-k2.7-code')).toBe('moonshot');
    expect(providerOf('gpt-6.1-sol')).toBe('openai');
    expect(providerOf('deepseek-v4-pro')).toBe('deepseek');
    expect(providerOf('something-new')).toBe('other');
  });

  it('names failures plainly and places router rejections at the router', () => {
    expect(errorReason({ statusCode: 429 })).toBe('Rate limited');
    expect(errorReason({ statusCode: 504 })).toBe('Timed out');
    expect(errorReason({ statusCode: 502 })).toBe('Upstream error');
    expect(errorReason({ statusCode: 401 })).toBe('Invalid API key');
    expect(errorReason({ statusCode: 400 })).toBe('Rejected');
    expect(failedAtRouter({ statusCode: 402, category: 'billing' })).toBe(true);
    expect(failedAtRouter({ statusCode: 429, category: 'concurrency_limit' })).toBe(true);
    expect(failedAtRouter({ statusCode: 429, category: 'upstream_rate_limit' })).toBe(false);
    expect(failedAtRouter({ statusCode: 502, category: 'upstream' })).toBe(false);
  });

  it('makes two-letter tiles from key names', () => {
    expect(initials('cursor-work')).toBe('CW');
    expect(initials('laptop')).toBe('LA');
    expect(initials('---')).toBe('?');
  });

  it('measures cache share against the whole prompt', () => {
    expect(cacheShare(request({ inputTokens: 1000, cacheReadTokens: 3000, cacheCreationTokens: 0 }))).toBe(.75);
    expect(cacheShare(request({ inputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }))).toBe(0);
  });
});
