import type { UpstreamRecord } from './store.js';

/**
 * Stage 4: how often the background work runs, and when each provider is due.
 * Pure: no I/O and no timers. The scheduler (scheduler.ts) and the provider
 * view (service.ts `nextSyncAt`, `route.nextTestAt`) share these rules, so
 * the page says what the scheduler does.
 *
 * Due times come from what is stored (`lastSync.at`, the route tests'
 * `testedAt`), so every BFF on one database agrees on them and a restart
 * keeps them. A manual Sync moves `lastSync.at`, so it pushes the next
 * background sync back.
 */

/** A provider is synced again this long after its last sync. */
export const SYNC_EVERY_MS = 30 * 60_000;
/**
 * A test whose log rows the panel had not listed yet (14 Dec 2026: zzshu
 * listed a test's rows within 15 minutes, at its next sync, long after the
 * test gave up): the provider is synced again this long after the test, then
 * TEST_ROWS_LOOKS_EVERY_MS after each look, TEST_ROWS_LOOKS looks in all.
 */
export const TEST_ROWS_FIRST_LOOK_MS = 2 * 60_000;
export const TEST_ROWS_LOOKS_EVERY_MS = 5 * 60_000;
export const TEST_ROWS_LOOKS = 3;
/** Each provider's syncs are shifted by up to this much (`jitter`), so providers synced together drift apart after a restart. */
export const SYNC_JITTER_MS = 3 * 60_000;
/** Your Sub2API's traffic is read this often with the admin key. */
export const OWN_EVERY_MS = 60_000;
/** After your Sub2API refused the key (401, 403, 423), the next try waits this long, so a revoked key is not hammered. */
export const OWN_REFUSED_RETRY_MS = 10 * 60_000;
/** Each provider's addresses get the free quick test this often. */
export const ROUTES_EVERY_MS = 6 * 3_600_000;
/** A paid model speed test result is kept this long: no quick test replaces it before then. */
export const PAID_ROUTE_RESULT_KEEP_MS = 7 * 86_400_000;
/** The clean-up (retention) runs this often. */
export const RETENTION_EVERY_MS = 6 * 3_600_000;
/** Each Sub2API provider's groups are asked which models they serve this often (UPSTREAMS_FIND_MODELS_DAILY; daily-find.ts). */
export const FIND_MODELS_EVERY_MS = 24 * 3_600_000;
/** After a daily model discovery that stopped early or could not start, the next try waits this long. */
export const FIND_MODELS_RETRY_MS = 3 * 3_600_000;
/** No heartbeat for this long, and the page says background work has stalled. */
export const STALLED_AFTER_MS = 5 * 60_000;

/** A stable shift for one provider in [0, SYNC_JITTER_MS): FNV-1a of its id. The same id always gets the same shift. */
export function jitter(id: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < id.length; index++) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % SYNC_JITTER_MS;
}

/**
 * Why a provider is not synced in the background, or null when it is:
 * - rejected: the panel refused the stored sign-in, so nothing signs in with
 *   it again until an administrator gives a new one;
 * - needs_connect: a browser sign-in that is not connected (none yet, or the
 *   panel ended it).
 * Skipping up front keeps `lastSync` as the last real attempt.
 */
export function syncSkipReason(record: Pick<UpstreamRecord, 'credentialsRejected' | 'auth'>): 'rejected' | 'needs_connect' | null {
  if (record.credentialsRejected) return 'rejected';
  if (record.auth.method === 'browser_session' && record.auth.state !== 'connected') return 'needs_connect';
  return null;
}

/**
 * When the next background sync of a provider is due (ms), or null when it
 * is skipped (`syncSkipReason`). Never synced: now. Otherwise its last sync,
 * ok or failed, plus SYNC_EVERY_MS and its jitter, or sooner when a test is
 * waiting for its log rows (`testRowsDue`). It can be in the past: the
 * sync is then overdue.
 */
export function nextSyncDue(record: Pick<UpstreamRecord, 'id' | 'credentialsRejected' | 'auth' | 'lastSync' | 'testRowsDue'>, now: number): number | null {
  if (syncSkipReason(record) !== null) return null;
  const at = record.lastSync.at ? Date.parse(record.lastSync.at) : NaN;
  if (record.lastSync.status === 'never' || !Number.isFinite(at)) return now;
  const regular = at + SYNC_EVERY_MS + jitter(record.id);
  const rows = record.testRowsDue ? Date.parse(record.testRowsDue.at) : NaN;
  return Number.isFinite(rows) ? Math.min(regular, rows) : regular;
}

/** What a test waiting for its log rows leaves after a look at `now` (a sync): the next look, or none (`stillWaiting`: rows are still not known). */
export function nextTestRowsLook(due: { at: string; left: number } | undefined, stillWaiting: boolean, now: number): { at: string; left: number } | undefined {
  if (!due || !stillWaiting || due.left <= 1) return undefined;
  return { at: new Date(now + TEST_ROWS_LOOKS_EVERY_MS).toISOString(), left: due.left - 1 };
}

/**
 * When the next free quick test of a provider's addresses is due (ms), given
 * its current addresses `urls` (the panel address first):
 * - the newest test is a paid model speed test younger than
 *   PAID_ROUTE_RESULT_KEEP_MS: when it ages out, so a quick test never
 *   replaces it (a quick test replaces every address's result);
 * - an address with no test yet (one added since, or a provider never
 *   tested): now;
 * - otherwise: the newest test plus ROUTES_EVERY_MS.
 */
export function nextRouteTestDue(record: Pick<UpstreamRecord, 'routeTests'>, urls: string[], now: number): number {
  const tests = record.routeTests.filter(test => urls.includes(test.url));
  let newest: (typeof tests)[number] | undefined;
  for (const test of tests) if (!newest || test.testedAt > newest.testedAt) newest = test;
  const testedAt = newest ? Date.parse(newest.testedAt) : NaN;
  if (newest?.mode === 'model' && Number.isFinite(testedAt) && now - testedAt < PAID_ROUTE_RESULT_KEEP_MS) return testedAt + PAID_ROUTE_RESULT_KEEP_MS;
  if (!Number.isFinite(testedAt) || urls.some(url => !tests.some(test => test.url === url))) return now;
  return testedAt + ROUTES_EVERY_MS;
}

/**
 * When the next daily model discovery of a provider is due (ms), or null when it
 * has none: only Sub2API panels can be asked which models a group serves, and
 * only once a sync has read its groups and while its sign-in works (a failing
 * last sync waits for a good one). Never searched: now. Otherwise the last
 * search plus FIND_MODELS_EVERY_MS (FIND_MODELS_RETRY_MS after one that
 * stopped early) and the provider's jitter. Whether the search runs at all is
 * the scheduler's (UpstreamsMeta.findModelsDaily, the trial list).
 */
export function nextDailyFindDue(record: Pick<UpstreamRecord, 'id' | 'platform' | 'credentialsRejected' | 'auth' | 'lastSync' | 'dailyFind'>, now: number): number | null {
  if (record.platform !== 'sub2api' || syncSkipReason(record) !== null) return null;
  if (!record.lastSync.dataFrom || record.lastSync.status === 'error') return null;
  const last = record.dailyFind ? Date.parse(record.dailyFind.at) : Number.NaN;
  if (!Number.isFinite(last)) return now;
  return last + (record.dailyFind!.ok ? FIND_MODELS_EVERY_MS : FIND_MODELS_RETRY_MS) + jitter(record.id);
}
