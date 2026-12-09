import { PRICE_WINDOW_MS, type DashboardSettings, type PriceChange, type PriceComponents, type PriceHistory, type ProviderErrorLog, type UsageLog } from '@kineticrouter/portal-contract/upstreams';
import {
  PRICE_LOGS_KEEP_MS, PRICE_LOGS_MAX, TOKEN_COMPONENTS, changePct, fingerprint, labelSync, listingStarts, mergeChanges, priceSeries, providerLogChanges, syncChanges, syncPoint, tokensOf,
  type DetectedChange, type HistoryStep, type ListingStarts, type NormalizedSync, type SyncPoint,
} from '@kineticrouter/upstream-client';
import { fundingOf, usdPerRawOf, type LoadedProvider } from './context.js';
import type { ProviderSnapshot, StoredPriceChange, StoredSyncPoint, UpstreamStore } from './store.js';
import type { ReadOptions } from './transport.js';

/**
 * Price changes and price history: what a read leaves behind, and how the
 * pages read it back. It all survives real syncing, where each read brings
 * only what is new:
 *
 * - Logs are merged into the store (mergeReadLogs). A read that asked for
 *   logs newer than the newest kept one covers the time from its oldest log
 *   on; a read that asked for everything replaces what is kept.
 * - Kept usage logs are bounded (trimLogs): for each (group, model) the newest
 *   USAGE_LOGS_PER_PAIR, which hold the latest pricing segment up to that many
 *   rows, plus the newest USAGE_LOGS_NEWEST overall for the Sync & logs tab,
 *   plus every log of the 8 hours before the newest one (at most the newest
 *   30,000): a price is the average of the last 4 hours, compared with the 4
 *   hours before (upstream-client PRICE_LOGS_KEEP_MS, PRICE_LOGS_MAX).
 * - Logs are read back labelled (upstream-client `labelSync`): a log whose
 *   group is none of the panel's groups (a6api writes the seller channel
 *   there) counts for your account's group, including logs kept from before.
 * - A sync point is kept only when the multipliers or prices differ from the
 *   last one; otherwise that one's `lastSeenAt` moves on (recordSyncPoint).
 *   The engines see each point at both times (expandPoints), so they find
 *   exactly what they found when every sync was kept, and `lastSeenAt` is
 *   the "latest" that makes a change silent.
 * - Every change found is kept as a row (recordPriceChanges), so the Price
 *   changes list and the history chart keep changes whose logs or points are
 *   gone (knownChanges).
 * - On a marketplace panel (its logs carry seller multipliers) the logs'
 *   changes are moves of each model's 4-hour average by 10% or more, each
 *   key's on its own (upstream-client `providerLogChanges`; the key is part of
 *   the row's id, `seriesOf`). Such a move is kept once its 4
 *   hours are over, and from then on as it was kept: a later read holds fewer
 *   of the older requests, so it would average them differently.
 *
 * The demo reads its sample panels in full every time, so for it all of this
 * gives exactly what it showed when only the last read was kept.
 */

const DAY = 86_400_000;
/** A panel's own error log is kept this long. */
export const ERROR_LOG_DAYS = 8;
/**
 * Price changes are kept as rows this long. Stage 4's clean-up prunes older
 * ones, and recordPriceChanges never writes one back.
 */
export const PRICE_CHANGES_KEEP_MS = 365 * DAY;
/** And at most this many of its errors, the newest (what the Errors view reads at most). */
export const ERROR_LOGS_KEPT = 5_000;
/**
 * Usage logs kept per (group, model), the newest. Every way a price is worked
 * out needs far fewer (an exact factor: 1 log; a least-squares fit: at most
 * 6; the listed-price check: a stable median), and a change between two
 * pricing segments is found and kept as a row before trimLogs pushes the
 * older segment out: changes are looked for over every kept log and all
 * that a sync brought, however many (currentSync reads them all).
 */
export const USAGE_LOGS_PER_PAIR = 50;
/** And the newest this many overall, whatever their pair: what the Sync & logs tab lists. */
export const USAGE_LOGS_NEWEST = 200;

// ---------------------------------------------------------------- What a read leaves

/** Where the next read of each log can start: at the newest kept one (ISO time). Empty for a provider with none. */
export async function readSince(store: UpstreamStore, id: string): Promise<ReadOptions> {
  const [[usage], [error]] = await Promise.all([store.readLogs(id, 'usage', { limit: 1 }), store.readLogs(id, 'error', { limit: 1 })]);
  if (!usage && !error) return {};
  return { since: { ...(usage ? { logs: usage.at } : {}), ...(error ? { errors: error.at } : {}) } };
}

/**
 * Keeps the logs a read brought. `full`: the read returned the panel's whole
 * usage log, so it replaces the kept one; otherwise it covers the time from
 * its oldest log on (One API logs have no id of their own, so the same request
 * can come back under another id). Errors merge by id and are kept 8 days.
 * True when the panel's own error log was read.
 */
export async function mergeReadLogs(store: UpstreamStore, id: string, sync: NormalizedSync, now: number, full: boolean): Promise<boolean> {
  if (full || sync.logs.length) {
    const replaceFrom = full ? '' : sync.logs.reduce((oldest, log) => log.at < oldest ? log.at : oldest, sync.logs[0]!.at);
    await store.mergeLogs(id, 'usage', sync.logs, { replaceFrom });
  }
  if (!sync.errors) return false;
  // Newer reads replace older ones by id.
  await store.mergeLogs(id, 'error', sync.errors, { dropBefore: new Date(now - ERROR_LOG_DAYS * DAY).toISOString(), keep: { perPair: 0, newest: ERROR_LOGS_KEPT } });
  return true;
}

// ---------------------------------------------------------------- New API rows kept under old ids

/**
 * Until 6 Dec 2026 a New API row was kept under the panel's own `id`:
 * `<upstream>:<n>` (usage and test rows) and `<upstream>:err:<n>` (errors).
 * Some panels (a6api) number rows by position, so each newer read wrote over
 * older rows, and a test row could share its id with a usage row. Rows are
 * now kept by `request_id` (upstream-client `newApiRowKey`, and
 * `newApiErrorKey` for errors); these are
 * cleaned up once, by the next sync (sync.ts).
 */
const oldId = (prefix: string, id: string) => id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length));

/** A New API provider's rows still under old ids, and where the read that cleans them up starts. */
export type OldLogs = { usage: UsageLog[]; errors: ProviderErrorLog[]; tests: UsageLog[]; options: ReadOptions };

/**
 * The provider's rows kept under old ids, or undefined when none are left.
 * The read starts at the oldest kept usage log and the oldest kept error
 * (the transport still stops at 8 days and its page cap), so every row the
 * panel still has comes back once under its new id; a kind with no old rows
 * starts where readSince would.
 */
export async function findOldLogs(store: UpstreamStore, id: string): Promise<OldLogs | undefined> {
  // Every live New API sync asks, so the rows are read only when a cheap check finds old ids.
  if (!await store.hasOldLogIds(id)) return undefined;
  const all = { limit: Number.MAX_SAFE_INTEGER };
  const [usage, errors, tests] = await Promise.all([store.readLogs(id, 'usage', all), store.readLogs(id, 'error', all), store.readLogs(id, 'test', all)]);
  const old = {
    usage: usage.filter(log => oldId(`${id}:`, log.id)), errors: errors.filter(log => oldId(`${id}:err:`, log.id)), tests: tests.filter(log => oldId(`${id}:`, log.id)),
  };
  if (!old.usage.length && !old.errors.length && !old.tests.length) return undefined;
  // Oldest first: the oldest kept when that kind has old rows, else the newest (readSince).
  const from = (logs: Array<{ at: string }>, hasOld: boolean) => (hasOld ? logs[0] : logs.at(-1))?.at;
  const logsFrom = from(usage, old.usage.length > 0), errorsFrom = from(errors, old.errors.length > 0);
  const options: ReadOptions = logsFrom || errorsFrom ? { since: { ...(logsFrom ? { logs: logsFrom } : {}), ...(errorsFrom ? { errors: errorsFrom } : {}) } } : {};
  return { ...old, options };
}

/**
 * Cleans up rows under old ids, with the read that started where findOldLogs
 * said; run before mergeReadLogs. Each old row first gets an id of what it
 * says (`<upstream>:k:<hash>`; two old rows alike in every field count as
 * one). Then:
 * - usage rows the read covers (from its oldest log on) are replaced by it
 *   (mergeReadLogs `replaceFrom`); older ones, which the panel no longer
 *   gives, stay under their new ids;
 * - errors the read covers are dropped, as the read brings them again;
 * - test rows all stay: a later read's rows of test keys are kept only when
 *   no kept row says the same (sync.ts newTestRows).
 * So no test row shares an id with a usage row again, and a later sync finds
 * no old ids and reads as usual.
 */
export async function retireOldLogs(store: UpstreamStore, id: string, old: OldLogs, sync: NormalizedSync): Promise<void> {
  const keyed = <T extends { id: string }>(log: T, said: unknown[]): T => ({ ...log, id: `${id}:k:${fingerprint(JSON.stringify(said.map(value => value ?? null)))}` });
  const usage = (log: UsageLog) => keyed(log, [log.at, log.group, log.model, log.inputTokens, log.outputTokens, log.cacheReadTokens, log.cacheWriteTokens, log.chargedQuotaUsd, log.key?.id, log.key?.name]);
  const ids = (logs: Array<{ id: string }>) => logs.map(log => log.id);
  if (old.usage.length) await store.mergeLogs(id, 'usage', old.usage.map(usage), { remove: ids(old.usage) });
  if (old.tests.length) await store.mergeLogs(id, 'test', old.tests.map(usage), { remove: ids(old.tests) });
  if (old.errors.length) {
    const covered = sync.errors?.length ? sync.errors.reduce((oldest, log) => log.at < oldest ? log.at : oldest, sync.errors[0]!.at) : undefined;
    const kept = old.errors.filter(log => covered === undefined || log.at < covered)
      .map(log => keyed(log, [log.at, log.group, log.model, log.status, log.type, log.message, log.key?.id, log.key?.name]));
    await store.mergeLogs(id, 'error', kept, { remove: ids(old.errors) });
  }
}

/** How trimLogs bounds the kept usage logs (store.ts LogBounds). */
export const USAGE_LOG_BOUNDS = { perPair: USAGE_LOGS_PER_PAIR, newest: USAGE_LOGS_NEWEST, recent: { ms: PRICE_LOGS_KEEP_MS, max: PRICE_LOGS_MAX } } as const;

/** Bounds the kept usage logs. Run after recordPriceChanges, so a change is kept as a row before its older logs go. */
export async function trimLogs(store: UpstreamStore, id: string): Promise<void> {
  await store.mergeLogs(id, 'usage', [], { keep: USAGE_LOG_BOUNDS });
}

/** JSON with object keys in order, to compare two values (PostgreSQL's jsonb hands keys back in its own order). */
export const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
  : item);

/** Keeps the multipliers and base prices a read saw: a new point when they changed, else the last one seen again. */
export async function recordSyncPoint(store: UpstreamStore, id: string, sync: NormalizedSync, at: string): Promise<void> {
  const point = syncPoint(sync, at);
  const latest = (await store.listSyncPoints(id)).at(-1);
  const same = latest && latest.at <= at && canonical([latest.multipliers, latest.base]) === canonical([point.multipliers, point.base]);
  await store.saveSyncPoint(id, same ? { ...latest, lastSeenAt: at > latest.lastSeenAt ? at : latest.lastSeenAt } : { ...point, lastSeenAt: at });
}

/**
 * When each listed price of the latest read began (upstream-client
 * `listingStarts`), from the kept sync points: a sync first saw it at
 * `since`, and the listing before it was last seen at `previous.lastSeenAt`.
 * Prices are checked only against requests made while they were listed
 * (assemble.ts `listings`). Sync points change only in a sync, which also
 * moves the provider's `lastSync` and its snapshot's `observedAt`, so what
 * service.ts keeps per provider (`dataKey`) is worked out again with them.
 */
export async function listingStartsOf(store: UpstreamStore, id: string, snapshot: ProviderSnapshot | undefined): Promise<ListingStarts> {
  if (!snapshot?.sync.listed.length) return {};
  return listingStarts(await store.listSyncPoints(id), snapshot.sync.listed);
}

/**
 * Each kept point as the syncs that saw it: at `at`, and again at `lastSeenAt`.
 * Change detection drops a value seen only once as a blip, so this keeps a
 * run of identical syncs counting as seen more than once.
 */
export function expandPoints(points: StoredSyncPoint[]): SyncPoint[] {
  return points.flatMap(({ at, lastSeenAt, multipliers, base }) => lastSeenAt > at
    ? [{ at, multipliers, base }, { at: lastSeenAt, multipliers, base }]
    : [{ at, multipliers, base }]);
}

/**
 * The latest read as the pages use it: every kept log, with the dashboard's
 * own test requests among them, labelled (upstream-client `labelSync`) so a
 * log stored with a seller channel as its group counts for your account's
 * group. Usage logs are read whole, never cut at the store's default
 * LOGS_READ_LIMIT: trimLogs already bounds them (50 per (group, model), the
 * newest 200, and the last 8 hours), so a provider with many pairs keeps a
 * price for each and a busy one its whole 4-hour window and the 4 hours
 * before; and in a sync, before trimLogs runs, they also hold all the read
 * brought, so a change among them is found before the logs that show it are
 * trimmed.
 */
export async function currentSync(store: UpstreamStore, id: string, snapshot: ProviderSnapshot | undefined): Promise<NormalizedSync | undefined> {
  if (!snapshot) return undefined;
  const [usage, tests] = await Promise.all([store.readLogs(id, 'usage', { limit: Number.MAX_SAFE_INTEGER }), store.readLogs(id, 'test')]);
  // A snapshot keeps no logs of its own (sync.ts); one that does still counts.
  // Test rows are told apart from usage rows: until the next sync cleans them up
  // (retireOldLogs), a New API test row kept under an old id can share it with a usage row.
  const seen = new Set<string>();
  const logs = [...snapshot.sync.logs, ...usage, ...tests].filter(log => {
    const key = `${log.test ? 'test' : 'usage'}\u0000${log.id}`;
    return !seen.has(key) && Boolean(seen.add(key));
  });
  return labelSync({ ...snapshot.sync, logs });
}

// ---------------------------------------------------------------- Changes, found and kept

type Source = 'sync' | 'logs';
/** A change as one engine found it has one source. */
const sourceOf = (change: DetectedChange): Source => change.evidence.includes('sync') ? 'sync' : 'logs';
/** Which value moved: one group's multiplier, or one model's price in one group (and one key's, for a marketplace's 4-hour move). */
const seriesOf = (change: DetectedChange) => JSON.stringify([
  change.change.kind, change.group, change.change.kind === 'multiplier' ? null : change.model,
  ...(change.average?.key ? [change.average.key.key] : []),
]);
const rowId = (source: Source, change: DetectedChange) => `${source}|${change.at}|${seriesOf(change)}`;
const detected = ({ id: _id, upstreamId: _upstreamId, foundAt: _foundAt, ...change }: StoredPriceChange): DetectedChange => change;

// The engines' own tolerance (history.ts), to tell whether two finds are the same change.
const TOLERANCE = 0.005;
const close = (left: number, right: number) => Math.abs(left - right) <= TOLERANCE * Math.max(Math.abs(left), Math.abs(right), 1e-12);
function samePrices(left: PriceComponents, right: PriceComponents): boolean {
  let compared = 0;
  for (const component of [...TOKEN_COMPONENTS, 'perRequest'] as const) {
    const a = left[component], b = right[component];
    if (a === undefined || b === undefined) continue;
    compared++;
    if (!close(a, b)) return false;
  }
  return compared > 0;
}
function sameMove(left: DetectedChange, right: DetectedChange): boolean {
  if (seriesOf(left) !== seriesOf(right)) return false;
  if (left.change.kind === 'multiplier' && right.change.kind === 'multiplier') return close(left.change.from, right.change.from) && close(left.change.to, right.change.to);
  if (left.change.kind === 'price' && right.change.kind === 'price') return samePrices(left.change.from, right.change.from) && samePrices(left.change.to, right.change.to);
  return false;
}

/**
 * The kept row that is this change found again: the same move of the same
 * value, with no other kept change of that value between the two. A change
 * found in logs is dated by its first request, so the same change can be
 * found at another time when older logs went, or (demo) when a sample panel
 * makes its logs afresh.
 */
function keptAs(change: DetectedChange, rows: StoredPriceChange[]): StoredPriceChange | undefined {
  const series = rows.filter(row => seriesOf(row) === seriesOf(change));
  return series.find(row => {
    if (!sameMove(row, change)) return false;
    const [low, high] = row.at < change.at ? [row.at, change.at] : [change.at, row.at];
    return !series.some(other => other !== row && other.at > low && other.at < high);
  });
}

/** Whether a log carries the value a change moved: the group's multiplier, or the model's price. As history.ts reads them. */
function carries(change: DetectedChange, log: UsageLog): boolean {
  if (log.group !== change.group) return false;
  if (change.change.kind === 'multiplier') return log.ratios?.group !== undefined || log.multiplier !== undefined;
  if (log.model !== change.model) return false;
  if (log.ratios?.group !== undefined) return true;
  const costs = log.componentCosts;
  return Boolean(costs) && log.multiplier !== undefined && TOKEN_COMPONENTS.some(component => costs![component] !== undefined && tokensOf(log, component) > 0);
}

/**
 * A change found in logs is kept once a later request carried the value too.
 * Until then its new value was charged once, and one request at a different
 * value between two runs at the same one is a blip the engine drops. A move
 * of a marketplace's 4-hour average is kept once its 4 hours are over (`at`:
 * the sync's time): until then more requests can still move that average.
 */
function settled(change: DetectedChange, logs: UsageLog[], at: string): boolean {
  if (change.average) return Date.parse(change.at) + PRICE_WINDOW_MS <= Date.parse(at);
  return logs.some(log => log.at > change.at && carries(change, log));
}

type Known = {
  /** What the engines find in the kept points and logs now. */
  fromSyncs: DetectedChange[];
  fromLogs: DetectedChange[];
  /** Kept changes they no longer find: their points or logs are gone. */
  older: DetectedChange[];
  /** The kept points, each at both times it was seen. */
  points: SyncPoint[];
  latest?: StoredSyncPoint;
  stored: StoredPriceChange[];
};

/** Every change known for one provider: found in what is kept now, plus kept rows nothing kept shows any more. */
async function knownChanges(store: UpstreamStore, id: string, logs: UsageLog[]): Promise<Known> {
  const [stored, history] = await Promise.all([store.listPriceChanges(id), store.listSyncPoints(id)]);
  const points = expandPoints(history);
  const fromSyncs = syncChanges(points);
  // A marketplace's 4-hour move, once kept, stands as it was kept: a later read averages fewer of its older requests.
  const storedById = new Map(stored.map(row => [row.id, row]));
  const fromLogs = providerLogChanges(logs).map(change => {
    const kept = change.average ? storedById.get(rowId('logs', change)) : undefined;
    return kept?.average ? detected(kept) : change;
  });
  const syncIds = new Set(fromSyncs.map(change => rowId('sync', change)));
  const storedLogs = stored.filter(row => sourceOf(row) === 'logs');
  const foundAgain = new Set(fromLogs.map(change => keptAs(change, storedLogs)).filter(Boolean));
  const older = stored
    .filter(row => sourceOf(row) === 'sync' ? !syncIds.has(row.id) : !foundAgain.has(row))
    .sort((left, right) => left.at.localeCompare(right.at))
    .map(detected);
  return { fromSyncs, fromLogs, older, points, latest: history.at(-1), stored };
}

/**
 * Keeps every change the kept points and logs show as a row: each one found
 * between syncs, and each one found in logs once it settled, unless it is
 * kept already. Run on every sync, before trimLogs. A change older than
 * PRICE_CHANGES_KEEP_MS is not written: the clean-up pruned it, and the kept
 * sync points that still show it would otherwise bring it back each sync.
 */
export async function recordPriceChanges(store: UpstreamStore, id: string, logs: UsageLog[], at: string): Promise<void> {
  const known = await knownChanges(store, id, logs);
  const byId = new Map(known.stored.map(row => [row.id, row]));
  const storedLogs = known.stored.filter(row => sourceOf(row) === 'logs');
  const rows: StoredPriceChange[] = [];
  const keptFrom = Date.parse(at) - PRICE_CHANGES_KEEP_MS;
  const keep = (source: Source, change: DetectedChange) => {
    if (Date.parse(change.at) < keptFrom) return;
    const rowKey = rowId(source, change);
    const existing = byId.get(rowKey);
    const row: StoredPriceChange = { ...change, id: rowKey, upstreamId: id, foundAt: existing?.foundAt ?? at };
    if (!existing || canonical(existing) !== canonical(row)) rows.push(row);
  };
  for (const change of known.fromSyncs) keep('sync', change);
  for (const change of known.fromLogs) if (!keptAs(change, storedLogs) && settled(change, logs, at)) keep('logs', change);
  if (rows.length) await store.savePriceChanges(id, rows);
}

const scaled = (prices: PriceComponents, factor: number) => {
  const result: PriceComponents = {};
  for (const [component, value] of Object.entries(prices) as Array<[keyof PriceComponents, number]>) result[component] = Number((value * factor).toPrecision(6));
  return result;
};

/** One provider's changes, as the pages show them: from syncs and logs alike, and silent where only the logs show it. */
function changesOf({ record, snapshot }: LoadedProvider, known: Known): PriceChange[] {
  const funding = fundingOf(record, snapshot);
  const older = (source: Source) => known.older.filter(change => sourceOf(change) === source);
  const latest = known.latest;
  // The newest point counts as seen when a sync last saw it, so a change in the logs since then is "silent".
  return mergeChanges([...known.fromSyncs, ...older('sync')], [...known.fromLogs, ...older('logs')], latest ? { ...latest, at: latest.lastSeenAt } : undefined).map(change => ({
    id: `${record.id}:${change.group}:${change.model ?? '*'}:${change.change.kind}:${change.at}`,
    upstreamId: record.id, upstreamName: record.name, at: change.at, group: change.group, model: change.model,
    change: change.change.kind === 'multiplier' ? change.change : { kind: 'price' as const, from: scaled(change.change.from, funding.unitsPerRawUnit), to: scaled(change.change.to, funding.unitsPerRawUnit), unit: funding.unit },
    changePct: changePct(change.change), evidence: change.evidence, silent: change.silent, affects: [],
    ...(change.note ? { note: change.note } : {}),
    ...(change.average ? { average: change.average } : {}),
  }));
}

/**
 * Changes each provider made to multipliers and prices: from comparing its
 * syncs, from the factors its logs were charged at, and kept from before.
 * `affects` is filled in by OwnService, which knows which of your groups each
 * provider group serves.
 */
export async function providerChanges(store: UpstreamStore, providers: LoadedProvider[]): Promise<PriceChange[]> {
  const lists = await Promise.all(providers.map(async provider => provider.sync ? changesOf(provider, await knownChanges(store, provider.record.id, provider.sync.logs)) : []));
  return lists.flat().sort((left, right) => right.at.localeCompare(left.at));
}

/**
 * A kept change nothing kept shows any more, as points for the history: the
 * old value just before it and the new one from it, each twice, so the
 * engine does not take either for a blip.
 */
function changePoints(change: DetectedChange): SyncPoint[] {
  const time = Date.parse(change.at);
  if (!Number.isFinite(time)) return [];
  const before = new Date(time - 1).toISOString();
  const point = (at: string, value: number | PriceComponents): SyncPoint => change.change.kind === 'multiplier'
    ? { at, multipliers: { [change.group]: value as number }, base: {} }
    : { at, multipliers: {}, base: { [`${change.group}\u0000${change.model}`]: value as PriceComponents } };
  const { from, to } = change.change;
  return [point(before, from), point(before, from), point(change.at, to), point(change.at, to)];
}

/**
 * The steps of one price from the kept points and logs, extended back by the
 * kept changes nothing kept shows any more. Before the first step the points
 * and logs give, a value no kept change moved is taken to be what it was at
 * that first step.
 */
function seriesWithOlder(known: Known, logs: UsageLog[], group: string, model: string, older: DetectedChange[]): HistoryStep[] {
  const kept = priceSeries(known.points, logs, group, model);
  if (!older.length) return kept;
  const first = kept[0];
  return priceSeries([...known.points, ...older.flatMap(changePoints)], logs, group, model)
    .map(step => first && step.at < first.at ? { ...step, multiplier: step.multiplier ?? first.multiplier, base: step.base ?? first.base } : step);
}

/** One model's price in one group over time, with the group's multiplier, from syncs, logs and kept changes. */
export async function priceHistory(store: UpstreamStore, settings: DashboardSettings, provider: LoadedProvider, group: string, model: string): Promise<PriceHistory> {
  const { record, snapshot, sync } = provider;
  const funding = fundingOf(record, snapshot);
  const usdPerRaw = usdPerRawOf(record, snapshot, settings);
  const scale = (prices: PriceComponents | null, factor: number) => prices ? scaled(prices, factor) : null;
  const known = sync ? await knownChanges(store, record.id, sync.logs) : undefined;
  const relevant = (change: { group: string; model: string | null }) => change.group === group && (change.model === null || change.model === model);
  const series = sync && known ? seriesWithOlder(known, sync.logs, group, model, known.older.filter(relevant)) : [];
  const steps = series.map(step => {
    const listed = step.base && step.multiplier !== null ? scale(step.base, step.multiplier) : null;
    return { at: step.at, multiplier: step.multiplier, listed: scale(listed, funding.unitsPerRawUnit), real: scale(listed, usdPerRaw) };
  });
  const changes = known ? changesOf(provider, known).filter(relevant) : [];
  const hasPrice = steps.some(step => step.listed);
  return {
    unit: funding.unit, steps, changes,
    ...(hasPrice ? {} : { note: 'This price is worked out by fitting to logs that do not record pricing factors, so its past values cannot be read back. The multiplier history is still shown when the panel lists it.' }),
  };
}
