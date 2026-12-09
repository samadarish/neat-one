import { RAW_KEEP_MS, bucketStart, mergeTotals, retriedOnly, rollupUsage, totalKey, type OwnError, type OwnSnapshot, type OwnUsage, type UsageTotal } from '@kineticrouter/upstream-client';

/**
 * The rolling store of your Sub2API's traffic (live mode). Each read of your
 * Sub2API asks only for what is newer than the last one (less an overlap, for
 * requests logged late) and adds it here:
 *
 * - every request to its 10-minute total (upstream-client rollup.ts), and the
 *   newest half hour also one by one, which is what tells a request read
 *   twice from a new one;
 * - every failure one by one, from both ops lists, for 7 days;
 * - for each list, how far it was read and from when what is kept is
 *   complete (a first read that stopped at its limit leaves a gap).
 *
 * What is older than 7 days is dropped as new reads come in, and by the
 * background clean-up (Stage 4, `trafficCut`), so it goes even when nothing
 * reads.
 */

/** How long totals and failures are kept, in days. */
export const TRAFFIC_DAYS = 7;
const DAY = 86_400_000;
/**
 * Each read asks again for this much before the last one ended, so a request
 * logged a little after it happened is still counted. Less than RAW_KEEP_MS
 * by more than a bucket, so everything read again is still kept one by one
 * and is recognised by its id.
 */
export const READ_OVERLAP_MS = 15 * 60_000;
/** A failure's message is kept up to this many characters. */
export const ERROR_MESSAGE_MAX = 500;

export type OwnErrorList = 'requestErrors' | 'upstreamErrors';

/** How far one list was read. Times are ISO. */
export type TrafficCursor = {
  /** Everything before this was asked for: the time of the last read. */
  through: string;
  /** What is kept is complete from here on. A read that stopped at its limit leaves a gap before its oldest row. */
  coveredFrom: string;
  /** The newest row read. */
  newestAt: string | null;
};
/** For requests, also where the raw ones begin: older requests are kept only in their totals (a bucket boundary). */
export type UsageCursor = TrafficCursor & { rawFrom: string };
export type OwnCursors = { usage?: UsageCursor; requestErrors?: TrafficCursor; upstreamErrors?: TrafficCursor };

/** One list as one read brought it: the rows, the time it asked from (ISO), and whether it got all of them. */
export type TrafficRead<T> = { rows: T[]; from: string; complete: boolean };
/** A read's traffic, to be added. A failure list left out was not read (ops monitoring off): what is kept of it stays. */
export type OwnTrafficBatch = { now: string; usage: TrafficRead<OwnUsage>; requestErrors?: TrafficRead<OwnError>; upstreamErrors?: TrafficRead<OwnError> };

/** What is kept: totals and failures from a time on, and every raw request (the newest half hour). */
export type OwnTraffic = { cursors: OwnCursors; totals: UsageTotal[]; requests: OwnUsage[]; requestErrors: OwnError[]; upstreamErrors: OwnError[] };

/**
 * The storage the ingest works on, inside one transaction (postgres-store.ts)
 * or one at a time (store.ts). Each store implements these over its own tables.
 */
export interface TrafficTables {
  cursors(): Promise<OwnCursors>;
  saveCursors(cursors: OwnCursors): Promise<void>;
  /** The ids of the raw requests kept at or after `since`. */
  requestIds(since: string): Promise<Set<string>>;
  /** Adds raw requests; one whose id is kept already stays as it was. */
  addRequests(rows: OwnUsage[]): Promise<void>;
  /** The kept totals among these (bucket, key) pairs. */
  totals(keys: Array<{ at: string; key: string }>): Promise<UsageTotal[]>;
  /** Adds or replaces totals by (bucket, key). */
  saveTotals(totals: UsageTotal[]): Promise<void>;
  /** Adds failures to a list; one whose id is kept already stays as it was. */
  addErrors(list: OwnErrorList, rows: OwnError[]): Promise<void>;
  /** Drops raw requests before `requestsBefore`, totals before `totalsBefore`, failures before `errorsBefore`. Returns how many rows went. */
  prune(cut: TrafficCut): Promise<number>;
}

/** What a prune drops: raw requests, totals and failures before these times (ISO). */
export type TrafficCut = { requestsBefore: string; totalsBefore: string; errorsBefore: string };

const iso = (time: number) => new Date(time).toISOString();
const later = (left: string | null | undefined, right: string | null | undefined) => !left ? right ?? null : !right ? left : left > right ? left : right;

/** Where the next read of a list starts, ms: a little before the last one ended, never before the 7 days. */
export function nextReadFrom(cursor: TrafficCursor | undefined, now: number): number {
  const windowStart = now - TRAFFIC_DAYS * DAY;
  if (!cursor) return windowStart;
  return Math.max(windowStart, Date.parse(cursor.through) - READ_OVERLAP_MS);
}

/**
 * What is dropped at `now` (ms), given the cursors: raw requests before where
 * they begin (`usage.rawFrom`; nothing before the first read), totals before
 * the bucket 7 days back, failures before 7 days back. The ingest uses it
 * with the cursors it is about to save; the background clean-up with the
 * stored ones, which it never moves. A raw request at or after `rawFrom` is
 * what tells a request read again from a new one, so it is never dropped.
 */
export function trafficCut(cursors: OwnCursors, now: number): TrafficCut {
  const weekStart = now - TRAFFIC_DAYS * DAY;
  return { requestsBefore: cursors.usage?.rawFrom ?? '', totalsBefore: iso(bucketStart(weekStart)), errorsBefore: iso(weekStart) };
}

/** A request with no id of its own gets one from what it is. */
function withRequestId(row: OwnUsage): OwnUsage {
  return row.id ? row : { ...row, id: `~${row.at}|${row.groupId}|${row.accountId}|${row.model}|${row.inputTokens}|${row.outputTokens}|${row.cacheReadTokens}|${row.cacheWriteTokens}` };
}
/** A failure as kept: an id, and its message cut to ERROR_MESSAGE_MAX characters. */
function keptError(row: OwnError): OwnError {
  const id = row.id || `~${row.at}|${row.accountId}|${row.status}|${row.requestId ?? ''}|${row.message.slice(0, 40)}`;
  return { ...row, id, message: row.message.length > ERROR_MESSAGE_MAX ? row.message.slice(0, ERROR_MESSAGE_MAX) : row.message };
}
/** The first row with each id. */
function unique<T extends { id: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter(row => !seen.has(row.id) && Boolean(seen.add(row.id)));
}

function cursorAfter(before: TrafficCursor | undefined, read: TrafficRead<{ at: string }>, rows: Array<{ at: string }>, now: string): TrafficCursor {
  const oldest = rows.reduce<string | null>((min, row) => !min || row.at < min ? row.at : min, null);
  const newest = rows.reduce<string | null>((max, row) => later(max, row.at), null);
  // The read joins what is kept when it starts before the last one ended.
  const joins = before !== undefined && read.from <= before.through;
  const coveredFrom = read.complete ? (joins ? before.coveredFrom : read.from) : oldest ?? now;
  // Never back: a read as of an earlier time (a test's clock) asks again for what is kept, and the raw requests tell it apart.
  return { through: later(before?.through, now)!, coveredFrom, newestAt: later(before?.newestAt, newest) };
}

/**
 * Adds one read's traffic. A request is new when it is not among the raw
 * requests kept (by id) and not older than where they begin; a request older
 * than that was counted by the read that first brought it. Returns the
 * cursors after it.
 */
export async function ingestTraffic(tables: TrafficTables, batch: OwnTrafficBatch): Promise<OwnCursors> {
  const cursors = await tables.cursors();
  const now = Date.parse(batch.now);
  const next: OwnCursors = { ...cursors };

  // Usage is asked for by whole days: what lies before the read's own start is not part of it.
  const read = batch.usage;
  const rows = unique(read.rows.filter(row => row.at >= read.from).map(withRequestId));
  const before = cursors.usage;
  const oldest = rows.reduce<string | null>((min, row) => !min || row.at < min ? row.at : min, null);
  const kept = oldest ? await tables.requestIds(oldest) : new Set<string>();
  const fresh = rows.filter(row => !kept.has(row.id) && (!before || row.at >= before.rawFrom));
  if (fresh.length) {
    const added = rollupUsage(fresh);
    const id = (total: UsageTotal) => `${total.at}\u0000${totalKey(total)}`;
    const existing = new Map((await tables.totals(added.map(total => ({ at: total.at, key: totalKey(total) })))).map(total => [id(total), total]));
    await tables.saveTotals(added.map(total => { const old = existing.get(id(total)); return old ? mergeTotals(old, total) : total; }));
  }
  const rawFrom = later(before?.rawFrom, iso(bucketStart(now - RAW_KEEP_MS)))!;
  await tables.addRequests(fresh.filter(row => row.at >= rawFrom));
  next.usage = { ...cursorAfter(before, read, rows, batch.now), rawFrom };

  for (const list of ['requestErrors', 'upstreamErrors'] as const) {
    const failures = batch[list];
    if (!failures) continue;
    const kept = unique(failures.rows.filter(row => row.at >= failures.from).map(keptError));
    await tables.addErrors(list, kept);
    next[list] = cursorAfter(cursors[list], failures, kept, batch.now);
  }

  // next.usage.rawFrom is rawFrom, so this is the cut the ingest always made.
  await tables.prune(trafficCut(next, now));
  await tables.saveCursors(next);
  return next;
}

/**
 * The traffic part of a snapshot of your Sub2API: totals for the time before
 * the raw requests begin, the raw requests from there on, and the failures
 * (retried ones are those your customers did not get, worked out over all
 * that is kept, since a failure and its retry can come in different reads).
 */
export function trafficSnapshot(traffic: OwnTraffic): Pick<OwnSnapshot, 'usage' | 'totals' | 'errors' | 'retried'> {
  // Newest first, as Sub2API lists them.
  const newestFirst = <T extends { at: string; id: string }>(rows: T[]) => [...rows].sort((left, right) => right.at.localeCompare(left.at) || right.id.localeCompare(left.id));
  const requestErrors = newestFirst(traffic.requestErrors);
  const rawFrom = traffic.cursors.usage?.rawFrom ?? '';
  return {
    totals: traffic.totals.filter(total => total.at < rawFrom),
    usage: newestFirst(traffic.requests.filter(row => row.at >= rawFrom)),
    errors: requestErrors,
    retried: retriedOnly(requestErrors, newestFirst(traffic.upstreamErrors)),
  };
}

