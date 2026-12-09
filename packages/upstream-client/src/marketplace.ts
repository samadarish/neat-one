import { PRICE_MOVE_PCT, PRICE_WINDOW_MS, type ChannelShare, type KeyPrice, type LogChannel, type PriceComponents, type PriceMove, type ProviderKey, type SellerMultiplier, type UsageLog } from '@kineticrouter/portal-contract/upstreams';
import type { NormalizedSync } from './adapter.js';
import { realCost } from './cost.js';
import { CHECK_MIN_LOGS, PRICE_KEYS, TOKEN_COMPONENTS, averagePaid, buildCharged, listedHolds, priceWindow, requestPrice, sinceListing, tokensOf, usesPart, type ListingStart, type PaidAverage } from './derive.js';
import { tidy } from './units.js';

/**
 * Panels that route each request to a seller channel at that seller's own
 * multiplier of the official price (a6api's model marketplace: thousands of
 * channels, each with its own price, changing often), and the parts of it any
 * panel's logs can show: the channel that served a request, the key it used.
 *
 * - Such a panel writes the channel where the group goes ("Channel ID 7405"),
 *   so a log whose group is none of the panel's groups counts for your
 *   account's group (`labelLogs`).
 * - Its logs carry the seller multiplier (`marketplace.multiplier`), so the
 *   window's average multiplier and each channel's share of it can be shown
 *   (`sellerMultiplier`, over the requests the price averaged:
 *   `paidRequests`). Its price list is a placeholder (`isMarketplace`:
 *   assemble.ts never uses it as a cost unconfirmed).
 * - Every request can cost a different amount, so a price is the average of
 *   what the last 4 hours paid (derive.ts `averagePaid`), per key as well
 *   (`keyPrices`), and only a move of that average is a change (`priceMove`,
 *   history.ts `marketplaceChanges`), each key's on its own (`keySeries`).
 *
 * A later step, not built: reading the marketplace's own channel list (a6api
 * `/api/marketplace/channels/search`) to price channels your keys have not used yet.
 */

/**
 * The group a log that names none of the panel's groups counts for: your
 * account's own group when it is one of them, else the panel's only group.
 * Undefined when neither is known: such logs are left as they are.
 */
export function fallbackGroup(groups: string[], accountGroup?: string): string | undefined {
  if (accountGroup && groups.includes(accountGroup)) return accountGroup;
  return groups.length === 1 ? groups[0] : undefined;
}

/**
 * Logs (usage or error) whose group is none of the panel's `groups`, counted
 * for the fallback group (`fallbackGroup`); the label the panel wrote is kept
 * as the log's channel unless the log names its channel already, and always
 * as `labelledFrom`. Applied when a panel is read and again when prices are
 * worked out, so logs kept from before are counted the same way. A log with
 * no group (null) is left alone.
 */
export function labelLogs<T extends { group: string | null; channel?: LogChannel; labelledFrom?: string }>(logs: T[], groups: string[], accountGroup?: string): T[] {
  const target = fallbackGroup(groups, accountGroup);
  if (target === undefined) return logs;
  const names = new Set(groups);
  return logs.map(log => log.group === null || names.has(log.group) ? log : { ...log, group: target, channel: log.channel ?? { name: log.group }, labelledFrom: log.group });
}

/** A read with its usage and error logs labelled (`labelLogs`) by its own groups and account group. */
export function labelSync(sync: NormalizedSync): NormalizedSync {
  const groups = sync.groups.map(group => group.name);
  return {
    ...sync, logs: labelLogs(sync.logs, groups, sync.accountGroup),
    ...(sync.errors ? { errors: labelLogs(sync.errors, groups, sync.accountGroup) } : {}),
  };
}

/** Whether a panel's logs carry seller multipliers: a marketplace, whose price list is a placeholder. */
export function isMarketplace(logs: UsageLog[]): boolean {
  return logs.some(log => log.marketplace?.multiplier !== undefined);
}

/** A log's key in this dashboard: the panel's token id, else its name. Null when the log names none. */
export function keyOf(log: Pick<UsageLog, 'key'>): string | null {
  return log.key?.id || log.key?.name || null;
}

/**
 * Billed logs split by key (`keyOf`; '' for logs that name none), price tests
 * left out. Each key's requests are a series of their own: a move is measured
 * within one, so traffic shifting between keys that each pay the same as
 * before is never a move.
 */
export function keySeries(logs: UsageLog[]): Map<string, UsageLog[]> {
  const series = new Map<string, UsageLog[]>();
  for (const log of logs) {
    if (log.test || log.chargedQuotaUsd <= 0) continue;
    const id = keyOf(log) ?? '';
    const list = series.get(id);
    if (list) list.push(log); else series.set(id, [log]);
  }
  return series;
}

/** The requests of a window its average used (derive.ts `averagePaid`): none when the logs do not say exactly what was paid. */
export function paidRequests(window: UsageLog[]): UsageLog[] {
  return averagePaid(window)?.used.map(item => item.log) ?? [];
}

const byNewest = (left: UsageLog, right: UsageLog) => right.at.localeCompare(left.at) || right.id.localeCompare(left.id);
const share = (part: number, whole: number) => whole > 0 ? Math.round(part / whole * 1000) / 10 : 0;

/** Each part averaged by its tokens over these requests at their own prices, or plainly when none used it. */
function weighted(items: Array<{ log: UsageLog; prices: PriceComponents }>): PriceComponents {
  const prices: PriceComponents = {};
  for (const component of TOKEN_COMPONENTS) {
    let tokens = 0, paid = 0, sum = 0, count = 0;
    for (const { log, prices: own } of items) {
      const value = own[component];
      if (value === undefined) continue;
      const amount = tokensOf(log, component);
      tokens += amount; paid += amount * value; sum += value; count++;
    }
    if (tokens > 0) prices[component] = tidy(paid / tokens);
    else if (count) prices[component] = tidy(sum / count);
  }
  return prices;
}

type SellerRow = { log: UsageLog; prices: PriceComponents; paid: number; official: number | null; from: 'logs' | 'catalog' | null };

/**
 * The official input price a request's multiplier applies to: written into its
 * log, else its paid price ÷ its multiplier, else the catalog's.
 */
function officialOf(log: UsageLog, paid: number, catalogInput?: number): { value: number | null; from: SellerRow['from'] } {
  const market = log.marketplace!;
  if (market.officialInput !== undefined && market.officialInput > 0) return { value: market.officialInput, from: 'logs' };
  if (market.multiplier !== undefined && market.multiplier > 0) return { value: paid / market.multiplier, from: 'logs' };
  return catalogInput !== undefined && catalogInput > 0 ? { value: catalogInput, from: 'catalog' } : { value: null, from: null };
}

/** Paid input ÷ official input, each averaged by input tokens (plainly when there are none); null without an official price. */
function ratioOf(rows: SellerRow[]): number | null {
  const known = rows.filter(row => row.official !== null);
  if (!known.length) return null;
  const tokens = known.reduce((sum, row) => sum + row.log.inputTokens, 0);
  const weight = (row: SellerRow) => tokens > 0 ? row.log.inputTokens : 1;
  const paid = known.reduce((sum, row) => sum + weight(row) * row.paid, 0);
  const official = known.reduce((sum, row) => sum + weight(row) * row.official!, 0);
  return official > 0 ? tidy(paid / official) : null;
}

function sellerRows(window: UsageLog[], catalogInput?: number): SellerRow[] {
  return window.filter(log => log.marketplace?.multiplier !== undefined).flatMap(log => {
    const price = requestPrice(log);
    if (!price || price.billing !== 'token' || price.prices.input === undefined) return [];
    const official = officialOf(log, price.prices.input, catalogInput);
    return [{ log, prices: price.prices, paid: price.prices.input, official: official.value, from: official.from }];
  });
}

/**
 * What sellers charged against the official price over a window (`priceWindow`):
 * the average multiplier (token-weighted paid input ÷ token-weighted official
 * input), the lowest and highest any request paid, and each channel's share.
 * Undefined when no request in it carries a seller multiplier (any panel that
 * is not a marketplace). `catalogInput`: the catalog's official input price,
 * for requests whose log gives neither an official price nor a multiplier above 0.
 */
export function sellerMultiplier(window: UsageLog[], catalogInput?: number): SellerMultiplier | undefined {
  const rows = sellerRows(window, catalogInput);
  if (!rows.length) return undefined;
  const multipliers = rows.map(row => row.official ? row.paid / row.official : row.log.marketplace!.multiplier!).filter(Number.isFinite);
  const known = rows.filter(row => row.official !== null);
  const average = ratioOf(rows);
  const inputTokens = known.reduce((sum, row) => sum + row.log.inputTokens, 0);
  const officialInput = known.length
    ? tidy(inputTokens > 0 ? known.reduce((sum, row) => sum + row.log.inputTokens * row.official!, 0) / inputTokens : known.reduce((sum, row) => sum + row.official!, 0) / known.length)
    : null;
  // Each request's official output price is its official input × its own output-to-input price; averaged by output tokens.
  const outputs = known.filter(row => row.prices.output !== undefined && row.paid > 0);
  const outputTokens = outputs.reduce((sum, row) => sum + row.log.outputTokens, 0);
  const officialOutput = outputs.length
    ? tidy(outputs.reduce((sum, row) => sum + (outputTokens > 0 ? row.log.outputTokens : 1) * row.official! * row.prices.output! / row.paid, 0) / (outputTokens > 0 ? outputTokens : outputs.length))
    : undefined;
  const totalSpend = rows.reduce((sum, row) => sum + row.log.chargedQuotaUsd, 0);
  const groups = new Map<string, SellerRow[]>();
  for (const row of rows) {
    const id = row.log.channel?.id ?? row.log.channel?.name ?? '';
    const list = groups.get(id);
    if (list) list.push(row); else groups.set(id, [row]);
  }
  const channels: ChannelShare[] = [...groups.values()].map(list => {
    const newest = [...list].sort((left, right) => byNewest(left.log, right.log))[0]!.log;
    return {
      id: newest.channel?.id ?? null, name: newest.channel?.name ?? null,
      multiplier: ratioOf(list), prices: weighted(list), requests: list.length,
      requestShare: share(list.length, rows.length), spendShare: share(list.reduce((sum, row) => sum + row.log.chargedQuotaUsd, 0), totalSpend),
      lastAt: newest.at,
    };
  }).sort((left, right) => right.requests - left.requests || right.lastAt.localeCompare(left.lastAt));
  const fromLogs = known.some(row => row.from === 'logs');
  return {
    average, min: multipliers.length ? tidy(Math.min(...multipliers)) : null, max: multipliers.length ? tidy(Math.max(...multipliers)) : null,
    official: officialInput === null ? null : { input: officialInput, ...(officialOutput !== undefined ? { output: officialOutput } : {}) },
    officialFrom: known.length ? (fromLogs ? 'logs' : 'catalog') : null,
    requests: rows.length, channels,
  };
}

/** The part a move is measured on: input, else the per-call price, else output. */
function basePart(from: PriceComponents, to: PriceComponents): keyof PriceComponents | undefined {
  return (['input', 'perRequest', 'output'] as const).find(part => (from[part] ?? 0) > 0 && to[part] !== undefined);
}
const changeOf = (from: number, to: number) => (to / from - 1) * 100;
const round1 = (value: number) => Math.round(value * 10) / 10;
const moved = (pct: number) => Math.abs(pct) >= PRICE_MOVE_PCT - 1e-9;

/** Two averages of one series, compared: the base part's move and the seller multiplier's, both signed %. */
export function compareAverages(before: { average: PaidAverage; multiplier: number | null }, after: { average: PaidAverage; multiplier: number | null }): { changePct: number; multiplier?: { from: number; to: number; changePct: number }; moved: boolean } | undefined {
  if (before.average.billing !== after.average.billing) return undefined;
  const part = basePart(before.average.prices, after.average.prices);
  const price = part ? changeOf(before.average.prices[part]!, after.average.prices[part]!) : 0;
  const multiplier = before.multiplier && after.multiplier !== null ? { from: before.multiplier, to: after.multiplier, changePct: changeOf(before.multiplier, after.multiplier) } : undefined;
  return {
    changePct: round1(price), ...(multiplier ? { multiplier: { ...multiplier, changePct: round1(multiplier.changePct) } } : {}),
    moved: moved(price) || Boolean(multiplier && moved(multiplier.changePct)),
  };
}

/**
 * A move of one series' average price (pass one group and model, and one
 * key: `keySeries`): its newest clock-aligned 4 hours with at least
 * CHECK_MIN_LOGS requests whose logs say exactly what they paid
 * (`periodAverages`) against the previous such 4 hours, when the price or the
 * seller multiplier moved by PRICE_MOVE_PCT or more. The Price changes list
 * records the same moves (history.ts `marketplaceChanges`), so the provider
 * page, Needs attention and the list give the same numbers.
 */
export function priceMove(logs: UsageLog[], catalogInput?: number): PriceMove | undefined {
  const periods = periodAverages(logs, catalogInput);
  if (periods.length < 2) return undefined;
  const before = periods.at(-2)!, after = periods.at(-1)!;
  const compared = compareAverages(before, after);
  if (!compared?.moved) return undefined;
  return {
    at: after.at, from: before.average.prices, to: after.average.prices, changePct: compared.changePct,
    ...(compared.multiplier ? { multiplier: compared.multiplier } : {}),
    requests: { before: before.average.used.length, after: after.average.used.length },
  };
}

/**
 * Clock-aligned 4-hour periods (00:00, 04:00, … UTC) of one series' billed
 * requests, oldest first: each with the average of what its requests paid,
 * when at least CHECK_MIN_LOGS of them say exactly, and the seller multiplier
 * of those requests (`catalogInput`: as `sellerMultiplier`).
 */
export function periodAverages(logs: UsageLog[], catalogInput?: number): Array<{ at: string; average: PaidAverage; multiplier: number | null }> {
  const periods = new Map<number, UsageLog[]>();
  for (const log of logs) {
    if (log.chargedQuotaUsd <= 0) continue;
    const time = Date.parse(log.at);
    if (!Number.isFinite(time)) continue;
    const start = Math.floor(time / PRICE_WINDOW_MS) * PRICE_WINDOW_MS;
    const list = periods.get(start);
    if (list) list.push(log); else periods.set(start, [log]);
  }
  return [...periods.entries()].sort((left, right) => left[0] - right[0]).flatMap(([start, list]) => {
    const average = averagePaid(list);
    return average && average.used.length >= CHECK_MIN_LOGS
      ? [{ at: new Date(start).toISOString(), average, multiplier: sellerMultiplier(average.used.map(item => item.log), catalogInput)?.average ?? null }]
      : [];
  });
}

/**
 * A key's average with the parts it does not give taken from the group's
 * price (`basis`: what the group's costs use, raw), moved by the key's gap
 * (its input, else output or per-call price, against the group's), as a
 * charged price takes its missing parts from the list (derive.ts `buildCharged`).
 */
function withGroupParts(average: PaidAverage, basis: PriceComponents | null): PriceComponents {
  if (!basis) return average.prices;
  const logs = average.used.map(item => item.log);
  const used = new Set(PRICE_KEYS.filter(part => logs.some(log => usesPart(log, part))));
  const base = (['input', 'output', 'perRequest'] as const).find(part => average.prices[part] !== undefined && (basis[part] ?? 0) > 0);
  return buildCharged(basis, used, average.prices, base ? average.prices[base]! / basis[base]! : undefined).prices;
}

/** Whether a price gives a request's cost: a per-call price, or both input and output. */
const costKnown = (prices: PriceComponents) => prices.perRequest !== undefined || (prices.input !== undefined && prices.output !== undefined);

/**
 * What each key paid for one model in one group (`logs`: that pair's logs),
 * each over its own window (`priceWindow`), when they show at least two keys,
 * by the rules the group's price follows:
 * - `listed`: a listed price on a panel that is not a marketplace. The 2% rule
 *   holds per key (derive.ts `listedHolds`): a key whose requests agree with
 *   it, or are too few to check it, pays the listed price. With `listing`
 *   (when that listed price began), only the key's requests made while it was
 *   listed count, for the check and for the average a key that disagrees
 *   pays (derive.ts `sinceListing`), as for the group's price.
 * - Otherwise a key pays the average of what its requests paid, and a part it
 *   did not use or cannot give is the group's price moved by the key's gap
 *   (`withGroupParts`; `basis`: the group's price, raw), so an account matched
 *   to the key never pays the input price for its cache tokens.
 * - Each key's seller multiplier is of the requests its average used, and its
 *   move is its own (`priceMove` on its series).
 * Price tests use keys of their own and are left out.
 */
export function keyPrices(logs: UsageLog[], options: { usdPerRawUnit: number; observedAt: string; catalogInput?: number; basis: PriceComponents | null; listed?: { billing: 'token' | 'per_request'; prices: PriceComponents }; listing?: ListingStart }): KeyPrice[] | undefined {
  const byKey = keySeries(logs);
  byKey.delete('');
  if (byKey.size < 2) return undefined;
  const observed = Date.parse(options.observedAt);
  const entries: KeyPrice[] = [];
  for (const [key, list] of byKey) {
    const window = priceWindow(list);
    const average = averagePaid(window);
    if (!average) continue;
    // Against a listed price, only the requests made while it was listed count.
    const checked = options.listed ? sinceListing(list, options.listing) : list;
    const listed = options.listed?.billing === average.billing && listedHolds(options.listed.prices, checked) !== 'disagrees' ? options.listed.prices : undefined;
    const since = !listed && checked.length < list.length ? averagePaid(priceWindow(checked)) : undefined;
    const prices = listed ? { ...listed } : withGroupParts(since ?? average, options.basis);
    const newest = [...list].sort(byNewest)[0]!;
    const seller = sellerMultiplier(average.used.map(item => item.log), options.catalogInput);
    const move = priceMove(list, options.catalogInput);
    entries.push({
      key, name: newest.key?.name ?? null, prices, real: costKnown(prices) ? realCost(prices, options.usdPerRawUnit) : null,
      // The requests behind the price: those since the listing began when only they set it.
      requests: (since ?? average).used.length, lastAt: newest.at, stale: observed - Date.parse(newest.at) > PRICE_WINDOW_MS,
      ...(seller ? { seller: { average: seller.average, min: seller.min, max: seller.max } } : {}),
      ...(move ? { move } : {}),
    });
  }
  entries.sort((left, right) => right.requests - left.requests || left.key.localeCompare(right.key));
  return entries.length ? entries : undefined;
}

/**
 * The keys a provider's logs show, newest first, with the models each one
 * used and the groups its requests billed to (`groups`: the group of its
 * newest request first, then the others by their newest request). A group is
 * the one the panel wrote: a log `labelLogs` counted for your account's group
 * gives the group it came with (`labelledFrom`), since that count is a guess,
 * except on a marketplace, whose logs name a seller channel there and bill
 * to your account's group. Price tests are left out.
 */
export function providerKeys(logs: UsageLog[]): ProviderKey[] {
  const marketplace = isMarketplace(logs);
  const keys = new Map<string, ProviderKey & { seen: Set<string>; billed: Map<string, string> }>();
  for (const log of logs) {
    const key = keyOf(log);
    if (!key || log.test) continue;
    const entry = keys.get(key) ?? { key, name: null, requests: 0, lastAt: log.at, models: [], groups: [], seen: new Set<string>(), billed: new Map<string, string>() };
    entry.requests += 1;
    if (log.at >= entry.lastAt) { entry.lastAt = log.at; entry.name = log.key?.name ?? entry.name; }
    else entry.name ??= log.key?.name ?? null;
    entry.seen.add(log.model);
    const group = marketplace ? log.group : log.labelledFrom ?? log.group;
    if (group && log.at > (entry.billed.get(group) ?? '')) entry.billed.set(group, log.at);
    keys.set(key, entry);
  }
  return [...keys.values()]
    .map(({ seen, billed, ...entry }) => ({
      ...entry, models: [...seen].sort(),
      groups: [...billed.entries()].sort((left, right) => right[1].localeCompare(left[1]) || left[0].localeCompare(right[0])).map(([group]) => group),
    }))
    .sort((left, right) => right.lastAt.localeCompare(left.lastAt) || left.key.localeCompare(right.key));
}
