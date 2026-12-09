import type { PriceAverageMove, PriceComponents, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import type { ListedPrice, NormalizedSync } from './adapter.js';
import { TOKEN_COMPONENTS, listingKey, pricesFromRatios, tokensOf, type ListingStarts } from './derive.js';
import { compareAverages, isMarketplace, keySeries, periodAverages } from './marketplace.js';
import { TOKENS_PER_PRICE_UNIT, tidy } from './units.js';

/**
 * Price changes a provider makes without telling you. Two independent sources:
 *
 * - Syncs: each sync keeps the panel's group multipliers and its listed prices
 *   (with the multiplier taken out, so a multiplier change does not also show up
 *   as a price change on every model). Comparing syncs finds what changed and
 *   between which two syncs.
 * - Logs: each request records what it was charged at (New API factors, One API
 *   factors, Sub2API multiplier and cost per component). Reading them in order
 *   finds the exact request a new price started with, including changes the
 *   price list never showed, and changes from before the dashboard was watching.
 *
 * On a marketplace panel every request can pay a different seller's price, so
 * reading logs one by one would find a change on almost every request. There a
 * change is a move of one key's 4-hour average by PRICE_MOVE_PCT or more
 * (`marketplaceChanges`), and the history steps by those averages.
 */
export type SyncPoint = {
  at: string;
  multipliers: Record<string, number>;
  /** Group\0model → base price per 1M (multiplier taken out), raw panel units. */
  base: Record<string, PriceComponents>;
};

export type DetectedChange = {
  at: string;
  group: string;
  model: string | null;
  change: { kind: 'multiplier'; from: number; to: number } | { kind: 'price'; from: PriceComponents; to: PriceComponents };
  evidence: Array<'sync' | 'logs'>;
  silent: boolean;
  note?: string;
  /** Set on a move of a marketplace panel's 4-hour average (`marketplaceChanges`). */
  average?: PriceAverageMove;
};

const key = (group: string, model: string) => `${group}\u0000${model}`;
const TOLERANCE = 0.005;

function close(left: number, right: number): boolean {
  return Math.abs(left - right) <= TOLERANCE * Math.max(Math.abs(left), Math.abs(right), 1e-12);
}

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

export function syncPoint(sync: NormalizedSync, at: string): SyncPoint {
  const multipliers: Record<string, number> = {};
  // A group whose multiplier only comes from logs (One API) is left to the logs.
  for (const group of sync.groups) if (group.multiplier !== null && group.source === 'api') multipliers[group.name] = group.multiplier;
  const base: Record<string, PriceComponents> = {};
  for (const price of sync.listed) {
    const multiplier = multipliers[price.group];
    if (!multiplier) continue;
    const prices: PriceComponents = {};
    for (const [component, value] of Object.entries(price.listed) as Array<[keyof PriceComponents, number]>) prices[component] = tidy(value / multiplier);
    base[key(price.group, price.model)] = prices;
  }
  return { at, multipliers, base };
}

export function syncChanges(points: SyncPoint[]): DetectedChange[] {
  const sorted = [...points].sort((left, right) => left.at.localeCompare(right.at));
  const changes: DetectedChange[] = [];
  for (let index = 1; index < sorted.length; index++) {
    const before = sorted[index - 1]!, after = sorted[index]!;
    const note = `Seen between the syncs of ${before.at.slice(0, 16).replace('T', ' ')} and ${after.at.slice(0, 16).replace('T', ' ')}.`;
    for (const [group, to] of Object.entries(after.multipliers)) {
      const from = before.multipliers[group];
      if (from !== undefined && !close(from, to)) changes.push({ at: after.at, group, model: null, change: { kind: 'multiplier', from, to }, evidence: ['sync'], silent: false, note });
    }
    for (const [pair, to] of Object.entries(after.base)) {
      const from = before.base[pair];
      if (!from || samePrices(from, to)) continue;
      const [group, model] = pair.split('\u0000') as [string, string];
      changes.push({ at: after.at, group, model, change: { kind: 'price', from, to }, evidence: ['sync'], silent: false, note });
    }
  }
  return changes;
}

/** A kept sync point with the last time a sync saw it: the BFF keeps one per run of syncs that saw the same multipliers and prices. */
export type SeenSyncPoint = SyncPoint & { lastSeenAt: string };

/** One pair's listed price at a point: its base price × its group's multiplier, or undefined when the point lacks either. */
function listingAt(point: SyncPoint, group: string, model: string): PriceComponents | undefined {
  const multiplier = point.multipliers[group];
  const base = point.base[key(group, model)];
  if (multiplier === undefined || !base) return undefined;
  const prices: PriceComponents = {};
  for (const [component, value] of Object.entries(base) as Array<[keyof PriceComponents, number]>) prices[component] = tidy(value * multiplier);
  return prices;
}

/**
 * When each listed price began (derive.ts ListingStart), from the kept sync
 * points. A point's listing of a pair is its base price × its group's
 * multiplier (`listingAt`), the price requests are checked against: a change
 * of either is a new listing (so a multiplier change reaches every model of
 * the group), a change of both that keeps the same price is not, and A, then
 * B, then A again begins at the second A. Walking back from the newest point:
 * a point that lists the pair at the current price extends the current run;
 * one that does not list it (taken off the list, or its group shown without a
 * multiplier, for a sync) is passed over, so it falls inside the gap; the
 * newest one that lists another price is the earlier listing. `listed`: the
 * latest read's listed prices, which the newest point was taken from. A pair
 * gets nothing, and is checked as before, when the newest point does not show
 * its listed price, or when no kept point lists another price (one sync so
 * far, the history trimmed, or newly listed).
 */
export function listingStarts(points: SeenSyncPoint[], listed: ListedPrice[]): ListingStarts {
  const sorted = [...points].sort((left, right) => left.at.localeCompare(right.at));
  const starts: ListingStarts = {};
  const newest = sorted.at(-1);
  if (!newest || sorted.length < 2) return starts;
  for (const price of listed) {
    const { group, model } = price;
    const now = listingAt(newest, group, model);
    if (!now || !samePrices(now, price.listed)) continue;
    let first = sorted.length - 1;
    let before: SeenSyncPoint | undefined, previous: PriceComponents | undefined;
    for (let index = sorted.length - 2; index >= 0; index--) {
      const listing = listingAt(sorted[index]!, group, model);
      if (!listing) continue;
      if (samePrices(listing, now)) { first = index; continue; }
      before = sorted[index]; previous = listing;
      break;
    }
    if (!before || !previous) continue;
    starts[listingKey(group, model)] = { since: sorted[first]!.at, previous: { prices: previous, lastSeenAt: before.lastSeenAt } };
  }
  return starts;
}

/** What a log says about the group multiplier it was charged at. */
function logMultiplier(log: UsageLog): number | undefined {
  return log.ratios?.group ?? log.multiplier;
}

/** What a log says about the model's base price (before the multiplier), per 1M tokens. */
function logBase(log: UsageLog): PriceComponents | undefined {
  if (log.ratios && log.ratios.group !== undefined) {
    const { prices } = pricesFromRatios({ ...log.ratios, group: 1 });
    return prices;
  }
  if (log.componentCosts && log.multiplier !== undefined) {
    const prices: PriceComponents = {};
    for (const component of TOKEN_COMPONENTS) {
      const cost = log.componentCosts[component], count = tokensOf(log, component);
      if (cost !== undefined && count > 0) prices[component] = Number((cost / count * TOKENS_PER_PRICE_UNIT).toPrecision(4));
    }
    return Object.keys(prices).length ? prices : undefined;
  }
  return undefined;
}

/**
 * Runs of logs charged at the same value, oldest first. A single log at a
 * different value between two runs at the same one (a peak-hour surcharge, a
 * one-off) is not treated as a change.
 */
function runs<T>(items: Array<{ at: string; value: T }>, same: (left: T, right: T) => boolean): Array<{ at: string; value: T; count: number }> {
  const result: Array<{ at: string; value: T; count: number }> = [];
  for (const item of items) {
    const last = result.at(-1);
    if (last && same(last.value, item.value)) { last.count++; continue; }
    result.push({ at: item.at, value: item.value, count: 1 });
  }
  const stable = result.filter((run, index) => run.count > 1 || index === result.length - 1);
  const merged: typeof result = [];
  for (const run of stable) {
    const last = merged.at(-1);
    if (last && same(last.value, run.value)) last.count += run.count; else merged.push({ ...run });
  }
  return merged;
}

export function logChanges(logs: UsageLog[]): DetectedChange[] {
  const ordered = [...logs].sort((left, right) => left.at.localeCompare(right.at));
  const changes: DetectedChange[] = [];
  const byGroup = new Map<string, Array<{ at: string; value: number }>>();
  const byPair = new Map<string, Array<{ at: string; value: PriceComponents }>>();
  for (const log of ordered) {
    const multiplier = logMultiplier(log);
    if (multiplier !== undefined) { const list = byGroup.get(log.group) ?? []; list.push({ at: log.at, value: multiplier }); byGroup.set(log.group, list); }
    const base = logBase(log);
    if (base) { const list = byPair.get(key(log.group, log.model)) ?? []; list.push({ at: log.at, value: base }); byPair.set(key(log.group, log.model), list); }
  }
  for (const [group, values] of byGroup) {
    const sequence = runs(values, close);
    for (let index = 1; index < sequence.length; index++) {
      changes.push({ at: sequence[index]!.at, group, model: null, change: { kind: 'multiplier', from: sequence[index - 1]!.value, to: sequence[index]!.value }, evidence: ['logs'], silent: false, note: `First request at the new multiplier: ${sequence[index]!.at.slice(0, 16).replace('T', ' ')}.` });
    }
  }
  for (const [pair, values] of byPair) {
    const [group, model] = pair.split('\u0000') as [string, string];
    const sequence = runs(values, samePrices);
    for (let index = 1; index < sequence.length; index++) {
      changes.push({ at: sequence[index]!.at, group, model, change: { kind: 'price', from: sequence[index - 1]!.value, to: sequence[index]!.value }, evidence: ['logs'], silent: false, note: `First request at the new price: ${sequence[index]!.at.slice(0, 16).replace('T', ' ')}.` });
    }
  }
  return changes;
}

/** Each group and model's logs, by `key(group, model)`. */
function bySeries(logs: UsageLog[]): Map<string, UsageLog[]> {
  const series = new Map<string, UsageLog[]>();
  for (const log of logs) {
    const id = key(log.group, log.model);
    const list = series.get(id);
    if (list) list.push(log); else series.set(id, [log]);
  }
  return series;
}

const clock = (at: string) => at.slice(0, 16).replace('T', ' ');

/** A period's average price with the group multiplier its requests were charged at taken out. */
function baseOfPeriod(period: ReturnType<typeof periodAverages>[number]): PriceComponents {
  const newest = period.average.used[0]?.log;
  const multiplier = newest?.ratios?.group ?? newest?.multiplier ?? 1;
  const base: PriceComponents = {};
  for (const [component, price] of Object.entries(period.average.prices) as Array<[keyof PriceComponents, number]>) base[component] = tidy(price / (multiplier || 1));
  return base;
}

/**
 * A marketplace panel's price changes: for each group and model, and each key
 * on its own (marketplace.ts `keySeries`: traffic shifting between keys is no
 * change), each clock-aligned 4 hours (00:00, 04:00, … UTC) whose average
 * price (or seller multiplier) moved by PRICE_MOVE_PCT or more against the
 * previous 4 hours that had requests, both with at least 3 requests whose logs
 * say what they paid (marketplace.ts `periodAverages`), as GroupModelPrice.move
 * measures it. Dated at the start of the newer 4 hours, so a later read finds
 * the same change at the same time. Prices have the group multiplier taken
 * out, like every other price change.
 */
export function marketplaceChanges(logs: UsageLog[]): DetectedChange[] {
  const changes: DetectedChange[] = [];
  for (const [pair, list] of bySeries(logs)) {
    const [group, model] = pair.split('\u0000') as [string, string];
    for (const [id, series] of keySeries(list)) {
      const periods = periodAverages(series);
      const newest = series.reduce((latest, log) => log.at > latest.at ? log : latest, series[0]!);
      const key = id ? { key: id, name: newest.key?.name ?? null } : undefined;
      const on = key ? ` with ${key.name ?? `key ${key.key}`}` : '';
      for (let index = 1; index < periods.length; index++) {
        const before = periods[index - 1]!, after = periods[index]!;
        const compared = compareAverages(before, after);
        if (!compared?.moved) continue;
        changes.push({
          at: after.at, group, model, change: { kind: 'price', from: baseOfPeriod(before), to: baseOfPeriod(after) },
          evidence: ['logs'], silent: false,
          note: `Average of what requests paid${on}: ${before.average.used.length} from ${clock(before.at)}, ${after.average.used.length} from ${clock(after.at)} (UTC, 4 hours each).`,
          average: { requests: { before: before.average.used.length, after: after.average.used.length }, ...(compared.multiplier ? { multiplier: compared.multiplier } : {}), ...(key ? { key } : {}) },
        });
      }
    }
  }
  return changes.sort((left, right) => left.at.localeCompare(right.at) || (left.average?.key?.key ?? '').localeCompare(right.average?.key?.key ?? ''));
}

/**
 * The changes a provider's logs show: on a marketplace panel (`isMarketplace`)
 * its group multiplier changes, read request by request, and the moves of each
 * model's 4-hour average (`marketplaceChanges`); on any other, every change
 * read request by request (`logChanges`). Pass logs already labelled
 * (marketplace.ts `labelSync`), so each counts for its real group.
 */
export function providerLogChanges(logs: UsageLog[]): DetectedChange[] {
  if (!isMarketplace(logs)) return logChanges(logs);
  return [...logChanges(logs).filter(change => change.change.kind === 'multiplier'), ...marketplaceChanges(logs)]
    .sort((left, right) => left.at.localeCompare(right.at));
}

function sameChange(left: DetectedChange, right: DetectedChange): boolean {
  if (left.group !== right.group || left.model !== right.model || left.change.kind !== right.change.kind) return false;
  if ((left.average?.key?.key ?? null) !== (right.average?.key?.key ?? null)) return false;
  if (left.change.kind === 'multiplier' && right.change.kind === 'multiplier') return close(left.change.from, right.change.from) && close(left.change.to, right.change.to);
  if (left.change.kind === 'price' && right.change.kind === 'price') return samePrices(left.change.from, right.change.from) && samePrices(left.change.to, right.change.to);
  return false;
}

/**
 * One list: a change seen both ways keeps the logs' exact time. A change seen
 * only in logs while the latest sync still lists the old value is "silent":
 * the provider charges more (or less) than its own price list says.
 */
export function mergeChanges(fromSyncs: DetectedChange[], fromLogs: DetectedChange[], latest?: SyncPoint): DetectedChange[] {
  const merged: DetectedChange[] = fromSyncs.map(change => ({ ...change }));
  for (const change of fromLogs) {
    const match = merged.find(item => sameChange(item, change));
    if (match) {
      match.evidence = ['sync', 'logs'];
      if (change.at < match.at) { match.at = change.at; match.note = change.note; }
      continue;
    }
    let silent = false;
    if (latest && latest.at > change.at) {
      if (change.change.kind === 'multiplier') {
        const listed = latest.multipliers[change.group];
        silent = listed !== undefined && close(listed, change.change.from);
      } else {
        const listed = latest.base[key(change.group, change.model!)];
        silent = Boolean(listed && samePrices(listed, change.change.from));
      }
    }
    merged.push({ ...change, silent, ...(silent ? { note: `${change.note ?? ''} The panel’s price list still shows the old ${change.change.kind === 'multiplier' ? 'multiplier' : 'price'}.`.trim() } : {}) });
  }
  return merged.sort((left, right) => right.at.localeCompare(left.at));
}

/** One step of a price history: the group's multiplier and the model's base price from `at` on. */
export type HistoryStep = { at: string; multiplier: number | null; base: PriceComponents | null };

/**
 * The model's price and the group's multiplier over time, as steps: from every
 * sync's price list and every log's charged-at values, with one-off blips
 * dropped the same way change detection drops them.
 */
export function priceSeries(points: SyncPoint[], logs: UsageLog[], group: string, model: string): HistoryStep[] {
  const multipliers: Array<{ at: string; value: number }> = [];
  const bases: Array<{ at: string; value: PriceComponents }> = [];
  for (const point of points) {
    const multiplier = point.multipliers[group];
    if (multiplier !== undefined) multipliers.push({ at: point.at, value: multiplier });
    const base = point.base[key(group, model)];
    if (base) bases.push({ at: point.at, value: base });
  }
  const pairLogs: UsageLog[] = [];
  for (const log of logs) {
    if (log.group !== group) continue;
    const multiplier = logMultiplier(log);
    if (multiplier !== undefined) multipliers.push({ at: log.at, value: multiplier });
    if (log.model === model) pairLogs.push(log);
  }
  if (isMarketplace(pairLogs)) {
    // Each request may pay another seller's price: the history steps by 4-hour averages, each counted twice so none reads as a blip.
    for (const period of periodAverages(pairLogs)) {
      const value = baseOfPeriod(period);
      bases.push({ at: period.at, value }, { at: period.at, value });
    }
  } else {
    for (const log of pairLogs) {
      const base = logBase(log);
      if (base) bases.push({ at: log.at, value: base });
    }
  }
  const byTime = <T>(items: Array<{ at: string; value: T }>) => items.sort((left, right) => left.at.localeCompare(right.at));
  const multiplierSteps = runs(byTime(multipliers), close);
  const baseSteps = runs(byTime(bases), samePrices);
  const times = [...new Set([...multiplierSteps, ...baseSteps].map(step => step.at))].sort();
  const last = [...multipliers, ...bases].map(item => item.at).sort().at(-1);
  if (last && times.length && last > times.at(-1)!) times.push(last);
  const at = <T>(steps: Array<{ at: string; value: T }>, time: string) => [...steps].reverse().find(step => step.at <= time)?.value ?? null;
  return times.map(time => ({ at: time, multiplier: at(multiplierSteps, time), base: at(baseSteps, time) }));
}

export function changePct(change: DetectedChange['change']): number {
  const ratio = change.kind === 'multiplier'
    ? change.to / change.from
    : (change.to.input ?? change.to.perRequest ?? change.to.output ?? 0) / (change.from.input ?? change.from.perRequest ?? change.from.output ?? 1);
  return Math.round((ratio - 1) * 1000) / 10;
}
