import { Sub2ApiClient, Sub2ApiError } from '@kineticrouter/sub2api-client';
import { logStorageFailure } from '../logger.js';
import { trafficBatch } from './own.js';
import { OwnReadError, ownPath, readOwnTraffic, type OwnReadParams, type TrafficGateway } from './own-gateway.js';
import type { UpstreamStore } from './store.js';
import { nextReadFrom } from './traffic.js';

/**
 * Stage 4: the every-minute read of your Sub2API's traffic, with
 * SUB2API_ADMIN_API_KEY instead of an administrator's session.
 *
 * - It reads only the three traffic lists: requests (`admin/usage`) and the
 *   two ops failure lists. Groups, prices and accounts stay with the
 *   signed-in read, and so do the group check (a POST), the version and the
 *   run mode.
 * - Every request is a GET with the key in `x-api-key`: no Authorization, no
 *   UI headers, no forwarded address. Never a write.
 * - The key stays in this closure. It is never returned, logged or put on an
 *   error, and no error of a read leaves `ingest`: each is turned into a kind
 *   (`BackgroundFailure`), so a refused key can never reach a page or sign
 *   anyone out.
 * - It never touches the signed-in reader's snapshot (own.ts): it adds what
 *   it reads to the rolling store (traffic.ts), from each list's cursor, the
 *   way the signed-in read does, so the two never count a request twice.
 */

/** The only reads the background reader makes: a subset of upstream-client `ownEndpoints`. */
export const BACKGROUND_ENDPOINTS = ['usage', 'requestErrors', 'upstreamErrors'] as const;
export type BackgroundEndpoint = (typeof BACKGROUND_ENDPOINTS)[number];
/** What one read may say: a time range and a page. Nothing else reaches the path. */
export type BackgroundParams = Pick<OwnReadParams, 'since' | 'until' | 'page' | 'pageSize'>;

/** One read waits at most this long, ms. The stop signal is added to it, never in its place (Sub2ApiClient drops its own timeout when given a signal). */
export const BACKGROUND_READ_TIMEOUT_MS = 12_000;
/** The most of one reply that is read. */
export const BACKGROUND_READ_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Why a background read failed, as the status row keeps it (no text: the
 * page words it, own.ts):
 * - key_refused: your Sub2API refused the key (401);
 * - key_not_allowed: the key may not read requests (403, or 404);
 * - compliance: the key's administrator has not accepted the compliance notice (423);
 * - unreachable: no answer in time, or a 5xx (and any other failure of the read);
 * - storage: the dashboard's storage failed.
 */
export type BackgroundFailureKind = 'key_refused' | 'key_not_allowed' | 'compliance' | 'unreachable' | 'storage';
export type BackgroundFailure = { kind: BackgroundFailureKind; status: number | null };
/** A failure list the key could not read: the status your Sub2API answered (null: read). */
export type BackgroundOpsRefused = { requestErrors: number | null; upstreamErrors: number | null };

/**
 * What one `ingest` did. It never throws.
 * - ok: the requests were read and added. `opsRefused` names a failure list
 *   your Sub2API refused (its cursor did not move); `counts` are the rows read;
 *   `complete` is false when a list stopped at its read limit.
 * - not ok: nothing was added and no cursor moved. `stopped`: the read was
 *   cut by the stop signal (shutdown), which is not a failure to report.
 */
export type BackgroundOutcome =
  | { ok: true; opsRefused: BackgroundOpsRefused; counts: { usage: number; requestErrors: number; upstreamErrors: number }; complete: boolean }
  | { ok: false; failure: BackgroundFailure; stopped?: true };

export type BackgroundReader = {
  /** One GET of a traffic list. Any other name throws before anything is sent. Throws Sub2ApiError as Sub2ApiClient does. */
  read(endpoint: BackgroundEndpoint, params: BackgroundParams): Promise<unknown>;
  /** Reads what is new since the stored cursors and adds it to the rolling store. Never throws. */
  ingest(now: number): Promise<BackgroundOutcome>;
};

/** A refusal of the key itself: the next try waits longer (the scheduler's OWN_REFUSED_RETRY_MS) so a revoked key is not hammered. */
export const isKeyRefusal = (failure: BackgroundFailure) => failure.kind === 'key_refused' || failure.kind === 'key_not_allowed' || failure.kind === 'compliance';

/** A failed read of the requests, as a kind. */
export function backgroundFailureOf(error: unknown): BackgroundFailure {
  if (!(error instanceof Sub2ApiError)) return { kind: 'unreachable', status: null };
  const status = error.status;
  if (status === 401) return { kind: 'key_refused', status };
  if (status === 403 || status === 404) return { kind: 'key_not_allowed', status };
  if (status === 423) return { kind: 'compliance', status };
  return { kind: 'unreachable', status };
}

const known = (endpoint: unknown): endpoint is BackgroundEndpoint => typeof endpoint === 'string' && (BACKGROUND_ENDPOINTS as readonly string[]).includes(endpoint);

/**
 * The background reader of your Sub2API at `baseUrl` (SUB2API_BASE_URL) with
 * `key` (SUB2API_ADMIN_API_KEY). `signal` (the scheduler's stop) cancels the
 * reads in flight. `store`: the rolling store the traffic is added to.
 * `fetch`: tests only.
 */
export function createBackgroundReader(options: {
  baseUrl: string;
  key: string;
  signal: AbortSignal;
  store: Pick<UpstreamStore, 'readOwnCursors' | 'ingestOwnTraffic'>;
  fetch?: typeof fetch;
}): BackgroundReader {
  const { key, signal, store } = options;
  // Its own client: not the BFF's default upstream and not the guarded fetch, since your Sub2API may be on a private address the owner set.
  const client = new Sub2ApiClient(options.baseUrl, options.fetch ?? fetch);

  async function read(endpoint: BackgroundEndpoint, params: BackgroundParams): Promise<unknown> {
    if (!known(endpoint)) throw new TypeError('The background reader reads only requests and failed requests.');
    const range: BackgroundParams = { since: params.since, until: params.until, page: params.page, pageSize: params.pageSize };
    // No method and no body, so Sub2ApiClient sends a GET.
    return client.request(ownPath(endpoint, range), {
      headers: { 'x-api-key': key },
      signal: AbortSignal.any([AbortSignal.timeout(BACKGROUND_READ_TIMEOUT_MS), signal]),
    }, { userUiRequest: false, timezone: 'UTC', maxResponseBytes: BACKGROUND_READ_MAX_BYTES });
  }

  async function ingest(now: number): Promise<BackgroundOutcome> {
    const storage = (error: unknown): BackgroundOutcome => {
      logStorageFailure('upstreams-background', error);
      return { ok: false, failure: { kind: 'storage', status: null } };
    };

    let cursors: Awaited<ReturnType<typeof store.readOwnCursors>>;
    try { cursors = await store.readOwnCursors(); } catch (error) { return storage(error); }

    // A failure list your Sub2API refuses is left out, exactly as the signed-in read leaves it (readOwnTraffic): its cursor stays.
    const opsRefused: BackgroundOpsRefused = { requestErrors: null, upstreamErrors: null };
    const gateway: TrafficGateway = {
      read: async (endpoint, params) => {
        try { return await read(endpoint, params); } catch (error) {
          if (endpoint === 'usage' || signal.aborted || !(error instanceof Sub2ApiError)) throw error;
          opsRefused[endpoint] = error.status;
          throw new OwnReadError(error.status, 'Your Sub2API refused a failure list to the background reader.');
        }
      },
    };

    let traffic: Awaited<ReturnType<typeof readOwnTraffic>>;
    try {
      traffic = await readOwnTraffic(gateway, now, {
        from: { usage: nextReadFrom(cursors.usage, now), requestErrors: nextReadFrom(cursors.requestErrors, now), upstreamErrors: nextReadFrom(cursors.upstreamErrors, now) },
      });
    } catch (error) {
      if (signal.aborted) return { ok: false, failure: { kind: 'unreachable', status: null }, stopped: true };
      return { ok: false, failure: backgroundFailureOf(error) };
    }
    if (signal.aborted) return { ok: false, failure: { kind: 'unreachable', status: null }, stopped: true };

    // The same batch as the signed-in read makes (own.ts `trafficBatch`), so the two give each row the same id.
    const { payloads, reads } = traffic;
    const batch = trafficBatch(payloads, reads, now);
    try { await store.ingestOwnTraffic(batch); } catch (error) { return storage(error); }
    return {
      ok: true,
      opsRefused,
      counts: { usage: batch.usage.rows.length, requestErrors: batch.requestErrors?.rows.length ?? 0, upstreamErrors: batch.upstreamErrors?.rows.length ?? 0 },
      complete: reads.usage.complete && (reads.requestErrors?.complete ?? true) && (reads.upstreamErrors?.complete ?? true),
    };
  }

  return { read, ingest };
}
