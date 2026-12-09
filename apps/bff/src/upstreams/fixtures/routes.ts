import type { RouteTestMode } from '@kineticrouter/portal-contract/upstreams';
import type { Ping, RouteProber } from '../latency.js';
import { seeded } from './random.js';

/**
 * How fast each demo address answers, in ms, so a route test has something to
 * find. Harbor's Cloudflare route is fastest and its Hong Kong one drops every
 * fourth request; Lumen's CDN is fastest and its Cloudflare route is down.
 * Addresses not listed get a steady time from their name; fail. and offline.
 * hosts never answer.
 */
type Profile = { base: number; jitter: number; failEvery?: number; down?: string; firstToken?: number };

const profiles: Record<string, Profile> = {
  'api.harbor-relay.example': { base: 380, jitter: 50 },
  'cf.harbor-relay.example': { base: 150, jitter: 22 },
  'hk.harbor-relay.example': { base: 235, jitter: 70, failEvery: 4 },
  'edge.harbor-relay.example': { base: 205, jitter: 35 },
  'lumenapi.example': { base: 310, jitter: 45 },
  'api.lumenapi.example': { base: 300, jitter: 40 },
  'cdn.lumenapi.example': { base: 118, jitter: 16 },
  'cf.lumenapi.example': { base: 0, jitter: 0, down: 'Cloudflare 522: the provider’s server did not answer' },
  'orbitgate.example': { base: 540, jitter: 110, firstToken: 900 },
  'cobalt-hub.example': { base: 265, jitter: 35 },
  'cdd.cobalt-hub.example': { base: 182, jitter: 26 },
  'pine-proxy.example': { base: 345, jitter: 60 },
};

function profileFor(host: string): Profile {
  if (/(^|\.)(fail|offline)\./.test(host)) return { base: 0, jitter: 0, down: 'Could not connect: the host did not answer' };
  let hash = 0;
  for (const char of host) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return { base: 140 + (hash % 360), jitter: 30 };
}

export class FixtureRouteProber implements RouteProber {
  private readonly calls = new Map<string, number>();

  /** `scale` 1 waits as long as each request takes (capped), 0 answers at once. `salt` keeps the seeded history apart from live tests. */
  constructor(private readonly scale = 1, private readonly salt = 'live') {}

  async ping(url: string, mode: RouteTestMode, attempt: number): Promise<Ping> {
    const host = new URL(url).hostname.toLowerCase();
    const call = (this.calls.get(host) ?? 0) + 1;
    this.calls.set(host, call);
    const profile = profiles[host] ?? profileFor(host);
    const wait = (ms: number) => this.scale > 0 ? new Promise(resolve => setTimeout(resolve, Math.min(ms * this.scale, 900))) : Promise.resolve();
    if (profile.down) { await wait(450); return { ok: false, ms: null, error: profile.down }; }
    if (profile.failEvery && (attempt + 1) % profile.failEvery === 0) { await wait(700); return { ok: false, ms: null, error: 'Timed out after 8 s' }; }
    const random = seeded(`${this.salt}|${host}|${mode}|${call}`);
    const network = profile.base + (random() - 0.5) * 2 * profile.jitter;
    const ms = Math.round(mode === 'model' ? network + (profile.firstToken ?? 420) + random() * 120 : network);
    await wait(ms);
    return { ok: true, ms };
  }
}

/**
 * Demo mode's model speed test (Stage 3): how long each sample address takes
 * to the first byte of a one-token streamed reply, from the same profiles as
 * the quick test, plus the model's first token. A down address answers
 * slowly rather than not at all (the sample panel still serves the request).
 */
export function demoFirstByteMs(): (url: string) => number {
  const calls = new Map<string, number>();
  return url => {
    const host = new URL(url).hostname.toLowerCase();
    const call = (calls.get(host) ?? 0) + 1;
    calls.set(host, call);
    const profile = profiles[host] ?? profileFor(host);
    if (profile.down) return 8_000;
    const random = seeded(`speed|${host}|${call}`);
    return Math.round(profile.base + (random() - 0.5) * 2 * profile.jitter + (profile.firstToken ?? 420) + random() * 120);
  };
}
