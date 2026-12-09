import type { PriceComponents } from '@kineticrouter/portal-contract/upstreams';
import type { OwnSnapshot, OwnUsage } from './own.js';

/**
 * Your Sub2API's traffic as totals, so a busy week is not kept, read and
 * counted one request at a time.
 *
 * Each 10-minute bucket keeps, per (group, account, model, stream): the
 * number of requests, the four token sums, the credits charged, the time of
 * its newest request, and three histograms: first-token time, duration, and
 * output speed. The newest half hour is also kept request by request.
 *
 * What the engines get from totals, and why it is the same answer:
 * - margins, routing shares, realised cost, days of balance left and the
 *   verdict are sums of a price per token times tokens, or a price per
 *   request times requests: summing first changes nothing (`costOf`);
 * - health's percentiles come from the histograms, so they are within one
 *   bin of the exact value (see BINS_PER_DECADE);
 * - a cut in time (the 24 hours, the uptime strips, what was spent since the
 *   balance was read) counts a bucket by its start: exact when the cut falls
 *   on a 10-minute boundary, within one bucket otherwise. The newest half
 *   hour is kept raw, so the recent edge is exact.
 * Failures are never summed: Errors groups each one by its message and Health
 * needs each one's time and cause, so they are kept one by one for 7 days.
 */

/** One bucket of totals: 10 minutes, on the clock (00:00, 00:10, … UTC). */
export const BUCKET_MS = 10 * 60_000;
/** The newest requests are kept one by one for at least this long. */
export const RAW_KEEP_MS = 30 * 60_000;

/**
 * Histogram bins: 40 to a decade, edges at 10^(i/40). Neighbouring edges are
 * 5.9% apart, so a percentile read from the bins (the middle of its bin, on a
 * log scale) is within 3% of the exact value at every scale: 41 ms at 1.4 s,
 * 2 tokens/s at 64. That is about the precision the pages show (two
 * significant digits) and far finer than the thresholds Health judges by
 * (twice as slow and 500 ms behind the fastest), while one bucket rarely
 * fills more than a few dozen bins, so totals stay small. A log scale keeps
 * the same relative precision from 50 ms to 5 minutes, where fixed-width
 * bins would be too coarse at the fast end or too many at the slow end.
 */
export const BINS_PER_DECADE = 40;
/** The bin of zero (and anything below it). */
const ZERO_BIN = -1_000_000;

/** A histogram as kept: [bin, count] pairs, by bin. */
export type Histogram = Array<[number, number]>;

export function binOf(value: number): number {
  return value > 0 ? Math.floor(Math.log10(value) * BINS_PER_DECADE) : ZERO_BIN;
}

/** The value a bin stands for: its middle on the log scale, to three significant digits. */
export function binValue(bin: number): number {
  return bin === ZERO_BIN ? 0 : Number((10 ** ((bin + 0.5) / BINS_PER_DECADE)).toPrecision(3));
}

/**
 * The requests of one bucket, summed. `at` is the bucket's start, so
 * anything that filters requests by `at` filters totals the same way.
 * The first-token histogram holds every request that has a first-token time;
 * the ones streamed are the buckets whose `stream` is not false.
 */
export type UsageTotal = {
  /** The bucket's start (ISO time, on a 10-minute boundary). */
  at: string;
  groupId: string;
  accountId: string;
  model: string;
  /** Whether its requests were streamed; null when Sub2API did not say. */
  stream: boolean | null;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Balance dollars charged to your customers. */
  chargedCredits: number;
  /** The time of its newest request. */
  lastAt: string;
  /** First-token times, ms. */
  ttft: Histogram;
  /** Durations, ms. */
  duration: Histogram;
  /** Output tokens per second after the first token (`speedOf`). */
  tps: Histogram;
};

/** What the engines count: requests one by one, totals of a bucket, or both. */
export type Traffic = OwnUsage | UsageTotal;

export const isTotal = (item: Traffic): item is UsageTotal => 'requests' in item;
/** How many requests an item stands for. */
export const requestsOf = (item: Traffic): number => isTotal(item) ? item.requests : 1;
/** The time of the newest request in an item. */
export const lastOf = (item: Traffic): string => isTotal(item) ? item.lastAt : item.at;
/** How many requests the items stand for. */
export const requestCount = (items: Traffic[]): number => items.reduce((sum, item) => sum + requestsOf(item), 0);

/**
 * What the items cost at per-1M prices, or at a per-call price times the
 * requests; an unknown cache price counts at the input price. Null when the
 * prices cannot price them. Linear, so a total costs what its requests do.
 */
export function costOf(item: Traffic, prices: PriceComponents): number | null {
  if (prices.perRequest !== undefined) return prices.perRequest * requestsOf(item);
  if (prices.input === undefined || prices.output === undefined) return null;
  return (item.inputTokens * prices.input + item.outputTokens * prices.output
    + item.cacheReadTokens * (prices.cacheRead ?? prices.input) + item.cacheWriteTokens * (prices.cacheWrite ?? prices.input)) / 1e6;
}

/** A request's output speed after its first token, in tokens per second: only for at least 20 output tokens and a duration longer than the first-token time. */
export function speedOf(usage: OwnUsage): number | null {
  if (usage.firstTokenMs === undefined || usage.durationMs === undefined || usage.outputTokens < 20 || usage.durationMs <= usage.firstTokenMs) return null;
  return usage.outputTokens / ((usage.durationMs - usage.firstTokenMs) / 1000);
}

/** The start of the bucket a time falls in, ms. */
export const bucketStart = (time: number): number => Math.floor(time / BUCKET_MS) * BUCKET_MS;

/** A total's identity within its bucket: (group, account, model, stream). */
export function totalKey(total: Pick<UsageTotal, 'groupId' | 'accountId' | 'model' | 'stream'>): string {
  return JSON.stringify([total.groupId, total.accountId, total.model, total.stream]);
}

type Counts = Map<number, number>;
const count = (bins: Counts, bin: number, by = 1) => { bins.set(bin, (bins.get(bin) ?? 0) + by); };
const asHistogram = (bins: Counts): Histogram => [...bins].sort((left, right) => left[0] - right[0]);
const asCounts = (histogram: Histogram): Counts => new Map(histogram);

/** One bucket's totals while they are added up. */
type Building = Omit<UsageTotal, 'ttft' | 'duration' | 'tps'> & { ttft: Counts; duration: Counts; tps: Counts };

function building(total: UsageTotal): Building {
  return { ...total, ttft: asCounts(total.ttft), duration: asCounts(total.duration), tps: asCounts(total.tps) };
}
function built(total: Building): UsageTotal {
  return { ...total, ttft: asHistogram(total.ttft), duration: asHistogram(total.duration), tps: asHistogram(total.tps) };
}

function addRequest(total: Building, usage: OwnUsage): void {
  total.requests += 1;
  total.inputTokens += usage.inputTokens; total.outputTokens += usage.outputTokens;
  total.cacheReadTokens += usage.cacheReadTokens; total.cacheWriteTokens += usage.cacheWriteTokens;
  total.chargedCredits += usage.chargedCredits;
  if (usage.at > total.lastAt) total.lastAt = usage.at;
  if (usage.firstTokenMs !== undefined) count(total.ttft, binOf(usage.firstTokenMs));
  if (usage.durationMs !== undefined) count(total.duration, binOf(usage.durationMs));
  const speed = speedOf(usage);
  if (speed !== null) count(total.tps, binOf(speed));
}

const emptyTotal = (at: string, usage: OwnUsage): Building => ({
  at, groupId: usage.groupId, accountId: usage.accountId, model: usage.model, stream: usage.stream ?? null,
  requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 0, lastAt: usage.at,
  ttft: new Map(), duration: new Map(), tps: new Map(),
});

/** Requests summed into their buckets, oldest bucket first. */
export function rollupUsage(rows: OwnUsage[]): UsageTotal[] {
  const totals = new Map<string, Building>();
  for (const usage of rows) {
    const time = Date.parse(usage.at);
    if (!Number.isFinite(time)) continue;
    const at = new Date(bucketStart(time)).toISOString();
    const id = `${at}\u0000${totalKey({ ...usage, stream: usage.stream ?? null })}`;
    let total = totals.get(id);
    if (!total) totals.set(id, total = emptyTotal(at, usage));
    addRequest(total, usage);
  }
  return [...totals.values()].map(built).sort((left, right) => left.at.localeCompare(right.at) || totalKey(left).localeCompare(totalKey(right)));
}

/** Two totals of the same bucket and key, added. */
export function mergeTotals(left: UsageTotal, right: UsageTotal): UsageTotal {
  const sum = building(left);
  sum.requests += right.requests;
  sum.inputTokens += right.inputTokens; sum.outputTokens += right.outputTokens;
  sum.cacheReadTokens += right.cacheReadTokens; sum.cacheWriteTokens += right.cacheWriteTokens;
  sum.chargedCredits += right.chargedCredits;
  if (right.lastAt > sum.lastAt) sum.lastAt = right.lastAt;
  for (const [bin, amount] of right.ttft) count(sum.ttft, bin, amount);
  for (const [bin, amount] of right.duration) count(sum.duration, bin, amount);
  for (const [bin, amount] of right.tps) count(sum.tps, bin, amount);
  return built(sum);
}

/**
 * Values to take percentiles of: some exact (a request's own), some as
 * histograms (a bucket's). While every value is exact the percentile is
 * exact, as it always was; once a histogram is among them, every value is
 * binned and the percentile is the middle of its bin.
 */
export class Samples {
  private readonly exact: number[] = [];
  private readonly bins: Counts = new Map();
  private binned = 0;

  add(value: number): void {
    this.exact.push(value);
  }

  addHistogram(histogram: Histogram): void {
    for (const [bin, amount] of histogram) { count(this.bins, bin, amount); this.binned += amount; }
  }

  get size(): number {
    return this.exact.length + this.binned;
  }

  /** The nearest-rank percentile (`p` from 0 to 100), or null with no values. */
  percentile(p: number): number | null {
    const size = this.size;
    if (!size) return null;
    const rank = Math.min(size, Math.max(1, Math.ceil(p / 100 * size)));
    if (!this.binned) return [...this.exact].sort((left, right) => left - right)[rank - 1]!;
    const bins = new Map(this.bins);
    for (const value of this.exact) count(bins, binOf(value));
    let seen = 0;
    for (const [bin, amount] of asHistogram(bins)) {
      seen += amount;
      if (seen >= rank) return binValue(bin);
    }
    return null;
  }
}

/** The traffic a snapshot of your Sub2API holds: its totals (older than its raw requests), then its raw requests. */
export function trafficOf(own: Pick<OwnSnapshot, 'usage' | 'totals'>): Traffic[] {
  return own.totals?.length ? [...own.totals, ...own.usage] : own.usage;
}

/** The (group, model) pairs that have traffic. */
export function trafficModels(items: Traffic[]): Array<{ groupId: string; model: string }> {
  const seen = new Map<string, { groupId: string; model: string }>();
  for (const item of items) seen.set(`${item.groupId}\u0000${item.model}`, { groupId: item.groupId, model: item.model });
  return [...seen.values()];
}
