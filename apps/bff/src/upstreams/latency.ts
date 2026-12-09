import type { RouteTestMode, RouteTestResult } from '@kineticrouter/portal-contract/upstreams';

/**
 * Which of a provider's API addresses is fastest *from this server*: that is
 * where your Sub2API's requests leave from, so it is the latency that counts
 * (not the admin's browser).
 *
 * - quick (free): `GET {address}/v1/models` with no key, on a fresh connection
 *   each time, so DNS, TLS and any CDN hop are included. Any reply from the
 *   panel itself (even 401) means the route reached the server; a CDN error
 *   (52x), a TLS failure or a timeout means it did not.
 * - model: a 1-token streamed request with the temporary price-test key,
 *   timed to the first token. It shows the whole path, model queue included,
 *   and costs a fraction of a cent per address.
 */
export type Ping = { ok: boolean; ms: number | null; error?: string };

export interface RouteProber {
  ping(url: string, mode: RouteTestMode, attempt: number): Promise<Ping>;
}

export const ROUTE_SAMPLES: Record<RouteTestMode, number> = { quick: 5, model: 3 };
/** A route this much slower than the fastest (and at least 80 ms slower) is marked slow. */
const SLOW_RATIO = 1.5;

const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right), middle = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2);
};

/** Every address is tried at the same time; the attempts on one address run one after another. */
export async function testRoutes(prober: RouteProber, urls: string[], mode: RouteTestMode, now: number): Promise<RouteTestResult[]> {
  const samples = ROUTE_SAMPLES[mode];
  const testedAt = new Date(now).toISOString();
  const measured = await Promise.all(urls.map(async url => {
    const pings: Ping[] = [];
    for (let attempt = 0; attempt < samples; attempt++) {
      pings.push(await prober.ping(url, mode, attempt).catch((error: unknown) => ({ ok: false, ms: null, error: error instanceof Error ? error.message : 'The request failed' })));
    }
    const times = pings.filter(ping => ping.ok && ping.ms !== null).map(ping => ping.ms!);
    const errors = pings.filter(ping => !ping.ok).map(ping => ping.error ?? 'The request failed');
    const common = errors.length ? [...new Set(errors)].sort((left, right) => errors.filter(item => item === right).length - errors.filter(item => item === left).length)[0]! : null;
    return { url, ok: times.length, medianMs: median(times), minMs: times.length ? Math.min(...times) : null, maxMs: times.length ? Math.max(...times) : null, error: common };
  }));
  const best = fastestOf(measured.map(item => ({ ...item, samples })));
  const bestMs = measured.find(item => item.url === best)?.medianMs ?? null;
  return measured.map(item => ({
    url: item.url, testedAt, mode, samples, ok: item.ok, medianMs: item.medianMs, minMs: item.minMs, maxMs: item.maxMs, error: item.error,
    status: item.ok === 0 ? 'down'
      : item.ok < samples ? 'unstable'
      : bestMs !== null && item.medianMs !== null && item.medianMs >= bestMs * SLOW_RATIO && item.medianMs - bestMs >= 80 ? 'slow'
      : 'ok',
  }));
}

/** The fastest address that answered every attempt; if none did, the fastest that answered at least 80% of them. */
function fastestOf(results: Array<{ url: string; ok: number; samples: number; medianMs: number | null }>): string | null {
  const reliable = results.filter(result => result.medianMs !== null && result.ok / result.samples >= 0.8);
  const complete = reliable.filter(result => result.ok === result.samples);
  const pool = complete.length ? complete : reliable;
  return [...pool].sort((left, right) => left.medianMs! - right.medianMs!)[0]?.url ?? null;
}

export function fastestRoute(results: RouteTestResult[]): string | null {
  return fastestOf(results);
}
