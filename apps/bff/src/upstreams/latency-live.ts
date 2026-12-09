import type { RouteTestMode } from '@kineticrouter/portal-contract/upstreams';
import { UpstreamsError } from './errors.js';
import type { Ping, RouteProber } from './latency.js';
import { SafeFetchError, type SafeFetch } from './safe-fetch.js';

/** A quick test gives each attempt this long. */
const QUICK_TIMEOUT_MS = 8_000;
/** Enough of the reply to know the panel answered; the rest is not waited for. */
const QUICK_MAX_BYTES = 16 * 1024;
/** CDN statuses that mean the CDN answered but the provider's server behind it did not. */
const CDN_DOWN = new Set([520, 521, 522, 523, 524, 525, 526, 527, 530]);

/**
 * Live speed tests from this server, through the guarded fetch. `quick` times
 * an unauthenticated GET of {address}/v1/models on a fresh connection (DNS,
 * TLS and any CDN hop included): any reply from the panel itself, even 401 or
 * a redirect, means the address reached it; a CDN error (52x), a refused
 * address, a TLS failure or a timeout means it did not. The address's own
 * port is allowed: it is one the owner saved or typed for this provider.
 *
 * These times are taken from the BFF's host. They match what your Sub2API
 * sees only when both run on the same host.
 *
 * `model` needs a temporary key and spends balance, so it is never a ping:
 * Stage 3 sends it as a change (probe-live.ts planSpeedTest), previewed,
 * capped and logged, with the first byte timed by the guarded fetch.
 */
export class LiveRouteProber implements RouteProber {
  constructor(private readonly fetch: SafeFetch) {}

  async ping(url: string, mode: RouteTestMode, _attempt: number): Promise<Ping> {
    if (mode !== 'quick') throw new UpstreamsError(400, 'SPEED_TEST_PLAN_REQUIRED', 'A model speed test spends balance through its own temporary key: preview it, then send it from the API addresses tab.');
    let address: URL;
    try { address = new URL(url); } catch { return { ok: false, ms: null, error: 'That is not a valid address.' }; }
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    try {
      const response = await this.fetch(new URL('/v1/models', address.origin).href, { method: 'GET', headers: { accept: 'application/json' } }, {
        timeoutMs: QUICK_TIMEOUT_MS, maxBytes: QUICK_MAX_BYTES, truncate: true, ports: address.port ? [Number(address.port)] : [],
      });
      const ms = elapsed();
      if (CDN_DOWN.has(response.status)) return { ok: false, ms: null, error: `CDN error ${response.status}: the provider’s server did not answer` };
      return { ok: true, ms };
    } catch (error) {
      // A redirect is an answer from the panel: the address reached it.
      if (error instanceof SafeFetchError && error.failure === 'REDIRECTED') return { ok: true, ms: elapsed() };
      return { ok: false, ms: null, error: error instanceof UpstreamsError ? error.message : 'The request failed' };
    }
  }
}
