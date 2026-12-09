import { CHARGED_MISMATCH_PCT, PRICE_WINDOW_MS, type ChargedPrice, type Derivation, type PriceComponents, type PriceWindow, type UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { QUOTA_PER_UNIT, TOKENS_PER_PRICE_UNIT, USD_PER_1M_AT_RATIO_1, tidy } from './units.js';

/**
 * Works out a model's price in one group from that group's usage logs, for
 * models the panel's pricing endpoint does not list, and checks a listed price
 * against them. Both use the requests of the last 4 hours (`priceWindow`).
 *
 * 1. Logs that say exactly what each request paid give the price: the average
 *    of those prices over the window (`averagePaid`). New API logs carry the
 *    panel's pricing factors (`other`), marketplace panels (a6api) also each
 *    request's own prices, and Sub2API logs break each charge into components.
 * 2. Otherwise the price per component is fitted to what each request was
 *    charged: non-negative least squares on relative error, so a $5 request and a
 *    $0.001 request count equally. One API's factors are rounded to two decimals,
 *    so its logs are fitted too, and the rounded factors are only a fallback.
 * 3. Too few or too alike logs are reported as missing, with how many more are needed,
 *    and whether cached text is what keeps them alike (`cause: 'cache'`).
 */
export type TokenComponent = 'input' | 'output' | 'cacheRead' | 'cacheWrite';
export const TOKEN_COMPONENTS: readonly TokenComponent[] = ['input', 'output', 'cacheRead', 'cacheWrite'];

/** The window a price was worked out from, before `stale` (which needs the sync's time; assemble.ts adds it). */
export type WindowInfo = Omit<PriceWindow, 'stale'>;
export type DerivedPrice = { billing: 'token' | 'per_request'; listed: PriceComponents | null; derivation: Derivation; window?: WindowInfo };
/**
 * What the panel says about its charges: `chargeStep`, the smallest step a
 * charge moves in, in quota dollars (NormalizedSync.chargeStep). Left out:
 * not known, so a fit's misfit is never put down to rounding.
 */
export type DeriveOptions = { chargeStep?: number };

export function tokensOf(log: UsageLog, component: TokenComponent): number {
  switch (component) {
    case 'input': return log.inputTokens;
    case 'output': return log.outputTokens;
    case 'cacheRead': return log.cacheReadTokens;
    case 'cacheWrite': return log.cacheWriteTokens;
  }
}

/** What a request would cost at `prices`, in quota dollars. */
export function predictCharge(log: UsageLog, prices: PriceComponents): number {
  if (prices.perRequest !== undefined) return prices.perRequest;
  let total = 0;
  for (const component of TOKEN_COMPONENTS) total += tokensOf(log, component) * (prices[component] ?? 0) / TOKENS_PER_PRICE_UNIT;
  return total;
}

function maxErrorPct(logs: UsageLog[], prices: PriceComponents): number {
  let worst = 0;
  for (const log of logs) worst = Math.max(worst, Math.abs(predictCharge(log, prices) - log.chargedQuotaUsd) / log.chargedQuotaUsd);
  return Math.round(worst * 10_000) / 100;
}

function insufficient(samples: number, needed: number, logs: UsageLog[], note: string, cause?: 'cache'): DerivedPrice {
  return { billing: 'token', listed: null, derivation: { method: 'insufficient', samples, needed, logIds: logs.map(log => log.id), note, ...(cause ? { cause } : {}) } };
}

type Ratios = NonNullable<UsageLog['ratios']>;
const perCall = (ratios: Ratios) => ratios.modelPrice !== undefined && ratios.modelPrice > 0;
const hasRatios = (log: UsageLog): log is UsageLog & { ratios: Ratios } => Boolean(log.ratios && log.ratios.group !== undefined
  && (perCall(log.ratios) || (log.ratios.model !== undefined && log.ratios.completion !== undefined)));
/**
 * Same price, as far as two logs can tell. Cache factors are only written when a
 * request used the cache, so they are compared only when both logs have them.
 */
const sameRatios = (left: Ratios, right: Ratios) => (['model', 'group', 'completion', 'modelPrice'] as const).every(key => left[key] === right[key])
  && (['cache', 'cacheCreation'] as const).every(key => left[key] === undefined || right[key] === undefined || left[key] === right[key]);

/** New API / One API pricing factors as USD per 1M tokens, group multiplier included. */
export function pricesFromRatios(ratios: Ratios): { billing: 'token' | 'per_request'; prices: PriceComponents } {
  const group = ratios.group ?? 1;
  if (perCall(ratios)) return { billing: 'per_request', prices: { perRequest: tidy(ratios.modelPrice! * group) } };
  const input = (ratios.model ?? 0) * USD_PER_1M_AT_RATIO_1 * group;
  const prices: PriceComponents = { input: tidy(input), output: tidy(input * (ratios.completion ?? 1)) };
  if (ratios.cache !== undefined) prices.cacheRead = tidy(input * ratios.cache);
  if (ratios.cacheCreation !== undefined) prices.cacheWrite = tidy(input * ratios.cacheCreation);
  return { billing: 'token', prices };
}

function fromRatios(logs: Array<UsageLog & { ratios: Ratios }>): DerivedPrice {
  const latest = logs[0]!;
  const matching = logs.filter(log => sameRatios(log.ratios, latest.ratios));
  // Cache factors come from the newest matching log that used the cache.
  const ratios: Ratios = { ...latest.ratios };
  for (const key of ['cache', 'cacheCreation'] as const) ratios[key] ??= matching.find(log => log.ratios[key] !== undefined)?.ratios[key];
  const { billing, prices } = pricesFromRatios(ratios);
  const older = logs.length - matching.length;
  return {
    billing, listed: prices,
    derivation: {
      method: 'log_ratios', samples: matching.length, maxErrorPct: maxErrorPct(matching, prices), logIds: matching.map(log => log.id),
      ...(older ? { note: `The panel's pricing changed in this period; ${older} older log${older === 1 ? '' : 's'} at the previous price ${older === 1 ? 'was' : 'were'} left out.` } : {}),
    },
  };
}

/**
 * Sub2API logs carry `input_cost`, `output_cost`, … before the multiplier, so each
 * component's price is its cost over its tokens, times the multiplier charged.
 * Each component is read from the newest log that used it, among logs charged at
 * the newest log's multiplier.
 */
function fromComponentCosts(logs: Array<UsageLog & { componentCosts: NonNullable<UsageLog['componentCosts']>; multiplier: number }>): DerivedPrice {
  const multiplier = logs[0]!.multiplier;
  const matching = logs.filter(log => log.multiplier === multiplier);
  const prices: PriceComponents = {};
  for (const component of TOKEN_COMPONENTS) {
    const source = matching.find(log => tokensOf(log, component) > 0 && log.componentCosts[component] !== undefined);
    if (source) prices[component] = tidy(source.componentCosts[component]! / tokensOf(source, component) * TOKENS_PER_PRICE_UNIT * multiplier);
  }
  const older = logs.length - matching.length;
  return {
    billing: 'token', listed: prices,
    derivation: {
      method: 'log_costs', samples: matching.length, maxErrorPct: maxErrorPct(matching, prices), logIds: matching.map(log => log.id),
      ...(older ? { note: `The multiplier changed in this period; ${older} log${older === 1 ? '' : 's'} at the previous multiplier ${older === 1 ? 'was' : 'were'} left out.` } : {}),
    },
  };
}

/** Every request cost the same although their token counts differ: the model is billed per call. */
function flatCharge(logs: UsageLog[]): DerivedPrice | undefined {
  if (logs.length < 3) return undefined;
  const charges = logs.map(log => log.chargedQuotaUsd);
  const mean = charges.reduce((sum, value) => sum + value, 0) / charges.length;
  const spread = (Math.max(...charges) - Math.min(...charges)) / mean;
  const sizes = new Set(logs.map(log => log.inputTokens + log.outputTokens));
  if (spread > 0.002 || sizes.size < 2) return undefined;
  const prices = { perRequest: tidy(mean) };
  return { billing: 'per_request', listed: prices, derivation: { method: 'least_squares', samples: logs.length, maxErrorPct: maxErrorPct(logs, prices), logIds: logs.map(log => log.id), note: 'Every request cost the same whatever its size, so this model is billed per call.' } };
}

/** Solves the small normal-equation system; undefined when it is singular. */
function solve(matrix: number[][], vector: number[]): number[] | undefined {
  const size = vector.length;
  const rows = matrix.map((row, index) => [...row, vector[index]!]);
  for (let column = 0; column < size; column++) {
    let pivot = column;
    for (let row = column + 1; row < size; row++) if (Math.abs(rows[row]![column]!) > Math.abs(rows[pivot]![column]!)) pivot = row;
    if (Math.abs(rows[pivot]![column]!) < 1e-10) return undefined;
    [rows[column], rows[pivot]] = [rows[pivot]!, rows[column]!];
    for (let row = 0; row < size; row++) {
      if (row === column) continue;
      const factor = rows[row]![column]! / rows[column]![column]!;
      for (let cell = column; cell <= size; cell++) rows[row]![cell]! -= factor * rows[column]![cell]!;
    }
  }
  return rows.map((row, index) => row[size]! / row[index]!);
}

/**
 * Weighted least squares on the chosen components. Columns are scaled to unit
 * length first, so the singularity test means "these logs cannot tell the
 * components apart" whatever the token counts.
 */
function fit(logs: UsageLog[], components: readonly TokenComponent[]): { coefficients: number[]; residual: number } | undefined {
  const rows = logs.map(log => components.map(component => tokensOf(log, component) / TOKENS_PER_PRICE_UNIT / log.chargedQuotaUsd));
  const norms = components.map((_, column) => Math.sqrt(rows.reduce((sum, row) => sum + row[column]! ** 2, 0)) || 1);
  const scaled = rows.map(row => row.map((value, column) => value / norms[column]!));
  const normal = components.map((_, i) => components.map((__, j) => scaled.reduce((sum, row) => sum + row[i]! * row[j]!, 0)));
  const right = components.map((_, i) => scaled.reduce((sum, row) => sum + row[i]!, 0));
  const solution = solve(normal, right);
  if (!solution) return undefined;
  const coefficients = solution.map((value, column) => value / norms[column]!);
  const residual = rows.reduce((sum, row) => sum + (row.reduce((total, value, column) => total + value * coefficients[column]!, 0) - 1) ** 2, 0);
  return { coefficients, residual };
}

/**
 * Panels round each charge to whole quota units, so a fit lands near, not on,
 * the panel's price (1.60015 for 1.6). The simplest figures that explain the
 * logs as well as the raw fit are the panel's real price.
 */
function snap(logs: UsageLog[], fitted: PriceComponents): PriceComponents {
  const limit = maxErrorPct(logs, fitted) * 1.5 + 0.05;
  for (const digits of [2, 3, 4, 5]) {
    const candidate: PriceComponents = {};
    for (const [key, value] of Object.entries(fitted) as Array<[keyof PriceComponents, number]>) candidate[key] = value === 0 ? 0 : Number(value.toPrecision(digits));
    if (maxErrorPct(logs, candidate) <= limit) return candidate;
  }
  return fitted;
}

const CACHE_PARTS: readonly TokenComponent[] = ['cacheRead', 'cacheWrite'];

/**
 * Whether cached text is what keeps these logs from separating their prices:
 * some used the cache, and without the cache parts the rest (input, output)
 * would separate. A provider's prefix cache (DeepSeek's, automatic) bills a
 * repeated prompt partly at a cache price, which adds a price to find while
 * the same requests give no more shapes.
 */
function cacheKeepsAlike(logs: UsageLog[], active: readonly TokenComponent[]): boolean {
  const plain = active.filter(component => !CACHE_PARTS.includes(component));
  return plain.length > 0 && plain.length < active.length && fit(logs, plain) !== undefined;
}

/** Said when a test request itself was billed partly from the cache: tests send fresh text now, so the next one separates the prices. */
export const TEST_CACHE_NOTE = 'The provider reused cached text from an earlier test, so these requests cannot separate its prices. The next test sends fresh text.';

/**
 * What is said when cached text keeps the requests alike. The test wording
 * only when a test request used the cache: when only the provider's own
 * traffic did, fresh tests add no cache shape, so another test is no fix.
 */
const cachedNote = (logs: UsageLog[]) => logs.some(log => log.test && (log.cacheReadTokens > 0 || log.cacheWriteTokens > 0))
  ? TEST_CACHE_NOTE
  : 'Some of these requests reused cached text, so they cannot separate the cache price from the others yet. Requests of other shapes will.';

/**
 * How far a fitted price can be from the panel's own when every charge is
 * that price rounded to the panel's smallest step (`step`, quota dollars),
 * as the largest % among its parts shown above 0; undefined when rounding
 * does not explain the misfit (some request is more than a step from
 * `prices`, a part shown as 0 whose bound does not reach 0, no step known).
 *
 * `components` and `coefficients` are the fit over every part the rows use,
 * signs and all. That fit is weighted least squares: x̂ = M·c with M·A = I, so
 * for charges c = A·x + e (|e| ≤ step) x̂ − x = M·e whatever the signs, and
 * |x̂ₖ − xₖ| ≤ step · Σᵢ |Mₖᵢ| for the real, non-negative price x. The shown
 * price (`prices`: the non-negative fit, snapped) adds its distance from x̂.
 * A part the non-negative fit dropped is shown as 0, which is only fair when
 * 0 is within its bound; its % is not said (a % of 0 means nothing).
 */
function roundingBoundPct(logs: UsageLog[], components: readonly TokenComponent[], coefficients: number[], prices: PriceComponents, step: number | undefined): number | undefined {
  if (!step || !(step > 0)) return undefined;
  if (logs.some(log => Math.abs(predictCharge(log, prices) - log.chargedQuotaUsd) > step * (1 + 1e-9))) return undefined;
  const rows = logs.map(log => components.map(component => tokensOf(log, component) / TOKENS_PER_PRICE_UNIT / log.chargedQuotaUsd));
  const norms = components.map((_, column) => Math.sqrt(rows.reduce((sum, row) => sum + row[column]! ** 2, 0)) || 1);
  const scaled = rows.map(row => row.map((value, column) => value / norms[column]!));
  const normal = components.map((_, i) => components.map((__, j) => scaled.reduce((sum, row) => sum + row[i]! * row[j]!, 0)));
  // The inverse of the (symmetric) normal matrix, one column at a time.
  const inverse = components.map((_, column) => solve(normal, components.map((__, row) => row === column ? 1 : 0)));
  if (inverse.some(column => !column)) return undefined;
  let worst: number | undefined;
  for (const [k, component] of components.entries()) {
    const shown = prices[component] ?? 0;
    // Mₖᵢ = (N⁻¹ r̃ᵢ)ₖ ÷ normₖ ÷ cᵢ, r̃ᵢ the scaled row of request i (rows are tokens ÷ charge).
    let spread = 0;
    for (const [i, row] of scaled.entries()) {
      let value = 0;
      for (const [j, cell] of row.entries()) value += inverse[j]![k]! * cell;
      spread += Math.abs(value / norms[k]!) / logs[i]!.chargedQuotaUsd;
    }
    const gap = step * spread + Math.abs(shown - coefficients[k]!);
    if (shown > 0) worst = Math.max(worst ?? 0, gap / shown);
    else if (Math.abs(coefficients[k]!) > step * spread * (1 + 1e-9)) return undefined;
  }
  return worst === undefined ? undefined : worst * 100;
}

/** A bound as said: rounded up, to one decimal under 10%. */

function leastSquares(logs: UsageLog[], options: DeriveOptions = {}): DerivedPrice {
  const active = TOKEN_COMPONENTS.filter(component => logs.some(log => tokensOf(log, component) > 0));
  const needed = active.length + 2;
  if (logs.length < needed) {
    const more = needed - logs.length;
    return insufficient(logs.length, needed, logs, `Needs ${more} more billed request${more === 1 ? '' : 's'} to work out ${active.length} price${active.length === 1 ? '' : 's'}.`);
  }
  const full = fit(logs, active);
  if (!full) {
    if (cacheKeepsAlike(logs, active)) return insufficient(logs.length, logs.length + 2, logs, cachedNote(logs), 'cache');
    return insufficient(logs.length, logs.length + 2, logs, 'These requests are too alike to tell the input price from the output price. Requests of different shapes will separate them.');
  }
  // Non-negative: the best fit among the subsets whose prices are all zero or more.
  let best: { components: TokenComponent[]; coefficients: number[]; residual: number } | undefined;
  for (let mask = 1; mask < 1 << active.length; mask++) {
    const subset = active.filter((_, index) => mask & (1 << index));
    const result = fit(logs, subset);
    if (!result || result.coefficients.some(value => value < -1e-12)) continue;
    if (!best || result.residual < best.residual - 1e-15) best = { components: subset, ...result };
  }
  if (!best) return insufficient(logs.length, logs.length + 2, logs, 'No consistent price fits these requests yet.');
  const fitted: PriceComponents = {};
  for (const component of active) {
    const index = best.components.indexOf(component);
    fitted[component] = index === -1 ? 0 : tidy(Math.max(0, best.coefficients[index]!));
  }
  const prices = snap(logs, fitted);
  const error = maxErrorPct(logs, prices);
  // A misfit the panel's rounding of each charge explains is no sign of a price change.
  // The bound comes from the fit over every part, also when the non-negative fit dropped one.
  const rounding = error > 3 ? roundingBoundPct(logs, active, full.coefficients, prices, options.chargeStep) : undefined;
  const note = error <= 3 ? undefined
    // Only the misfit seen in the rows is shown: the rounding bound decides the wording, never a number (no worst cases).
    : rounding !== undefined ? `Some requests differ from this fit by up to ${error}%. Each charge is only a few of the panel's smallest steps and is rounded to them, which explains this.`
    : `Some requests differ from this fit by up to ${error}%; the price may have changed in this period.`;
  return {
    billing: 'token', listed: prices,
    derivation: {
      method: 'least_squares', samples: logs.length, maxErrorPct: error, logIds: logs.map(log => log.id),
      ...(note ? { note } : {}),
    },
  };
}

type Signature = { ratios?: [number | undefined, number | undefined, number | undefined, number | undefined]; multiplier?: number; perToken?: Partial<Record<TokenComponent, number>> };

/** The pricing a log was charged at, as far as the log says. */
export function logSignature(log: UsageLog): Signature | undefined {
  if (log.ratios && log.ratios.group !== undefined) return { ratios: [log.ratios.model, log.ratios.group, log.ratios.completion, log.ratios.modelPrice] };
  if (log.componentCosts && log.multiplier !== undefined) {
    const perToken: Signature['perToken'] = {};
    for (const component of TOKEN_COMPONENTS) {
      const cost = log.componentCosts[component], count = tokensOf(log, component);
      if (cost !== undefined && count > 0) perToken[component] = cost / count;
    }
    return { multiplier: log.multiplier, perToken };
  }
  return undefined;
}

function sameSignature(left: Signature, right: Signature): boolean {
  if (left.ratios || right.ratios) return Boolean(left.ratios && right.ratios && left.ratios.every((value, index) => value === right.ratios![index]));
  if (left.multiplier !== right.multiplier) return false;
  for (const component of TOKEN_COMPONENTS) {
    const a = left.perToken?.[component], b = right.perToken?.[component];
    if (a !== undefined && b !== undefined && Math.abs(a - b) / Math.max(a, b) > 0.005) return false;
  }
  return true;
}

/**
 * The logs charged at the current price: from the newest log back to the first
 * one charged at something else. Providers change prices without notice, and a
 * price fitted across a change would be wrong for both sides of it. Logs that
 * carry no pricing information are kept, as nothing tells them apart.
 */
export function latestSegment(logs: UsageLog[]): UsageLog[] {
  const sorted = [...logs].sort((left, right) => right.at.localeCompare(left.at));
  const reference = sorted.map(logSignature).find(Boolean);
  if (!reference) return sorted;
  const segment: UsageLog[] = [];
  for (const log of sorted) {
    const signature = logSignature(log);
    if (signature && !sameSignature(signature, reference)) break;
    segment.push(log);
  }
  return segment;
}

// ---------------------------------------------------------------- The window: what requests paid over the last 4 hours

/** Every usage log this long before a provider's newest one is needed for prices: the window, and the 4 hours before it for moves. */
export const PRICE_LOGS_KEEP_MS = 2 * PRICE_WINDOW_MS;
/** At most this many of them per provider, the newest: 8 hours of a panel that serves one request a second. */
export const PRICE_LOGS_MAX = 30_000;
/** A price lists the ids of at most this many of the requests behind it, the newest; `samples` counts them all. */
export const LOG_IDS_LISTED = 100;

/** A listed price is checked against logs once this many billed requests are in its window, or one of them was a price test. */
export const CHECK_MIN_LOGS = 3;
/** A charged price read from the logs must explain every one of them to within this %, or the listed price is moved by the median instead. */
const FIT_LIMIT_PCT = 3;
/**
 * New API and One API charge whole quota units (500,000 to the quota dollar),
 * rounded or rounded up, so a tiny request can be a unit away from its exact
 * price. A difference within one unit is rounding, not a different price.
 */
const ROUNDING_QUOTA_USD = 1 / QUOTA_PER_UNIT;

const byNewest = (left: UsageLog, right: UsageLog) => right.at.localeCompare(left.at) || right.id.localeCompare(left.id);
const timeOf = (log: UsageLog) => Date.parse(log.at);
const plural = (count: number, one: string, many: string) => count === 1 ? one : many;

/** The ids a price lists: the newest LOG_IDS_LISTED of the requests behind it. */
const listedIds = (logs: UsageLog[]) => [...logs].sort(byNewest).slice(0, LOG_IDS_LISTED).map(log => log.id);

/** The billed requests of the 4 hours ending at the newest one (PRICE_WINDOW_MS), newest first. */
export function recentWindow(billed: UsageLog[]): UsageLog[] {
  const sorted = [...billed].sort(byNewest);
  if (!sorted.length) return [];
  const start = timeOf(sorted[0]!) - PRICE_WINDOW_MS;
  return sorted.filter(log => timeOf(log) >= start);
}

/** The window, and whether it reached back over the current price's run because the 4 hours held too few requests. */
type Selected = { logs: UsageLog[]; reached: boolean };

function selectWindow(billed: UsageLog[], need: number): Selected {
  const recent = recentWindow(billed);
  if (recent.length >= need || recent.some(log => log.test)) return { logs: recent, reached: false };
  const segment = latestSegment(billed);
  return segment.length > recent.length ? { logs: segment, reached: true } : { logs: recent, reached: false };
}

/**
 * The billed requests a price is worked out from, newest first: those of the 4
 * hours ending at the newest one. When those hold fewer than `need` and no
 * price test, it is the requests charged at the current price
 * (`latestSegment`) instead, if there are more of them: a quiet provider is
 * still checked, at the price it charges now.
 */
export function priceWindow(billed: UsageLog[], need = CHECK_MIN_LOGS): UsageLog[] {
  return selectWindow(billed, need).logs;
}

/** What one request paid, exactly as its log says: raw panel units per 1M tokens (or per call), group multiplier included. */
export type RequestPrice = { billing: 'token' | 'per_request'; prices: PriceComponents; method: 'log_ratios' | 'log_costs' };

/**
 * A request's own price, when its log says exactly what it was charged at:
 * New API's pricing factors (any part they leave out taken from the
 * marketplace prices the log carries), else the marketplace prices alone, else
 * Sub2API's cost breakdown. One API's factors are rounded, so they never do.
 */
export function requestPrice(log: UsageLog): RequestPrice | undefined {
  const market = log.marketplace?.prices;
  if (hasRatios(log) && !log.ratiosRounded) {
    const { billing, prices } = pricesFromRatios(log.ratios);
    if (billing === 'token' && market) for (const component of TOKEN_COMPONENTS) if (prices[component] === undefined && market[component] !== undefined) prices[component] = market[component];
    return { billing, prices, method: 'log_ratios' };
  }
  if (market?.input !== undefined && market.output !== undefined) {
    const prices: PriceComponents = {};
    for (const component of TOKEN_COMPONENTS) if (market[component] !== undefined) prices[component] = market[component];
    return { billing: 'token', prices, method: 'log_ratios' };
  }
  if (log.componentCosts && log.multiplier !== undefined) {
    const prices: PriceComponents = {};
    for (const component of TOKEN_COMPONENTS) {
      const cost = log.componentCosts[component], count = tokensOf(log, component);
      if (cost !== undefined && count > 0) prices[component] = cost / count * TOKENS_PER_PRICE_UNIT * log.multiplier;
    }
    if (Object.keys(prices).length) return { billing: 'token', prices, method: 'log_costs' };
  }
  return undefined;
}

/** What a request's price came to: its charge, or what it was before the panel raised it to its minimum charge. */
const pricedAt = (log: UsageLog) => log.minimumCharge?.before ?? log.chargedQuotaUsd;

/** Whether `prices` explain what a request was charged (before any minimum charge): within one quota unit, or FIT_LIMIT_PCT. */
function explains(log: UsageLog, prices: PriceComponents): boolean {
  const charged = pricedAt(log);
  const gap = Math.abs(predictCharge(log, prices) - charged);
  return gap <= ROUNDING_QUOTA_USD || gap / charged * 100 <= FIT_LIMIT_PCT;
}

/** The average of what a window's requests paid, each at its own price. */
export type PaidAverage = {
  billing: 'token' | 'per_request';
  /** Raw panel units per 1M tokens (or per call): each part averaged by its tokens, or plainly when no request used it. */
  prices: PriceComponents;
  /** Where most of the prices came from: log factors and prices (`log_ratios`), or cost breakdowns (`log_costs`). */
  method: 'log_ratios' | 'log_costs';
  /** The requests averaged, newest first, each with its own price. */
  used: Array<{ log: UsageLog; prices: PriceComponents }>;
  /** Requests of the window left out: no exact price, billed the other way, or a price that does not explain the charge. */
  leftOut: number;
  /** The largest difference between a request's own price and what it was charged, %. */
  maxErrorPct: number;
};

/**
 * Each request's own price (`requestPrice`) averaged over a window: per part,
 * weighted by that part's tokens, so the price is what those tokens really
 * cost; a part no request used is the plain average of its price. Only
 * requests billed the way the newest priced one was, whose own price explains
 * their charge. Undefined when fewer than half the window's requests are such:
 * the logs do not say exactly what was paid, so the price is fitted instead.
 */
export function averagePaid(window: UsageLog[]): PaidAverage | undefined {
  const sorted = [...window].sort(byNewest);
  const priced = sorted.flatMap(log => { const price = requestPrice(log); return price ? [{ log, price }] : []; });
  const billing = priced[0]?.price.billing;
  const used = priced.filter(({ log, price }) => price.billing === billing && explains(log, price.prices));
  if (!billing || !used.length || used.length * 2 < sorted.length) return undefined;
  const prices: PriceComponents = {};
  if (billing === 'per_request') {
    prices.perRequest = tidy(used.reduce((sum, item) => sum + item.price.prices.perRequest!, 0) / used.length);
  } else {
    for (const component of TOKEN_COMPONENTS) {
      let tokens = 0, paid = 0, sum = 0, count = 0;
      for (const { log, price } of used) {
        const value = price.prices[component];
        if (value === undefined) continue;
        const amount = tokensOf(log, component);
        tokens += amount; paid += amount * value; sum += value; count++;
      }
      if (tokens > 0) prices[component] = tidy(paid / tokens);
      else if (count) prices[component] = tidy(sum / count);
    }
  }
  let worst = 0;
  for (const { log, price } of used) worst = Math.max(worst, Math.abs(predictCharge(log, price.prices) - pricedAt(log)) / pricedAt(log));
  const costs = used.filter(item => item.price.method === 'log_costs').length;
  return {
    billing, prices, method: costs * 2 > used.length ? 'log_costs' : 'log_ratios',
    used: used.map(({ log, price }) => ({ log, prices: price.prices })),
    leftOut: sorted.length - used.length, maxErrorPct: Math.round(worst * 10_000) / 100,
  };
}

/** Whether the requests averaged paid more than one price (their base part, half a percent apart). */
function severalPrices(average: PaidAverage): boolean {
  const key = (['input', 'perRequest', 'output'] as const).find(part => average.used.some(item => item.prices[part] !== undefined));
  if (!key) return false;
  const values = average.used.map(item => item.prices[key]).filter((value): value is number => value !== undefined);
  return Math.max(...values) > Math.min(...values) * 1.005;
}

/**
 * What to say about an average: requests left out, a change it left behind
 * (worded as a derived price or a charged price has always said it), or
 * several prices inside it.
 */
function averageNote(billed: UsageLog[], selected: Selected, average: PaidAverage, wording: 'derived' | 'charged'): string | undefined {
  const notes: string[] = [];
  if (average.leftOut) notes.push(`${average.leftOut} request${plural(average.leftOut, '', 's')} whose log gives no exact price, or one that does not explain the charge, ${plural(average.leftOut, 'was', 'were')} left out.`);
  // Requests at an earlier price, left out: before the current price's run, when the window lies within that run.
  const segment = selected.reached ? selected.logs : latestSegment(billed);
  const earlier = segment.length >= selected.logs.length ? billed.length - segment.length : 0;
  if (earlier > 0) {
    notes.push(wording === 'derived'
      ? `The price changed on ${[...segment].sort(byNewest).at(-1)!.at.slice(0, 10)}; the ${earlier} earlier log${plural(earlier, ' is', 's are')} left out.`
      : `The ${earlier} earlier log${earlier === 1 ? ', charged at an earlier price, is' : 's, charged at an earlier price, are'} left out.`);
  } else if (severalPrices(average)) notes.push('Requests in these 4 hours paid different prices; this is the average of what each one paid.');
  return notes.length ? notes.join(' ') : undefined;
}

/** The window a price is worked out from, before `stale` (which needs the sync's time). */
function windowInfo(logs: UsageLog[], method: WindowInfo['method'], leftOut = 0): WindowInfo | undefined {
  if (!logs.length) return undefined;
  const sorted = [...logs].sort(byNewest);
  return { from: sorted.at(-1)!.at, to: sorted[0]!.at, requests: logs.length, method, ...(leftOut ? { leftOut } : {}) };
}

/** Components with tokens in these logs, and so how many requests a fit needs (two more than there are prices). */
const fitNeed = (logs: UsageLog[]) => TOKEN_COMPONENTS.filter(component => logs.some(log => tokensOf(log, component) > 0)).length + 2;

/**
 * A model's price in one group from its logs, for models the panel does not list:
 * 1. what the requests of the window (`priceWindow`) paid, each at its own exact
 *    price, averaged (`averagePaid`);
 * 2. when the logs do not say exactly, fitted as before (`deriveFromSegment`):
 *    to the last 4 hours when they hold enough requests to fit, else to the
 *    requests charged at the current price.
 */
export function deriveFromLogs(input: UsageLog[], options: DeriveOptions = {}): DerivedPrice {
  const derived = deriveFull(input, options);
  return { ...derived, derivation: { ...derived.derivation, logIds: derived.derivation.logIds.slice(0, LOG_IDS_LISTED) } } as DerivedPrice;
}

/** As deriveFromLogs, with the id of every request used (newest first). */
function deriveFull(input: UsageLog[], options: DeriveOptions = {}): DerivedPrice {
  const billed = input.filter(log => log.chargedQuotaUsd > 0);
  const selected = selectWindow(billed, CHECK_MIN_LOGS);
  const average = averagePaid(selected.logs);
  if (average) {
    const logs = average.used.map(item => item.log);
    const note = averageNote(billed, selected, average, 'derived');
    return {
      billing: average.billing, listed: average.prices,
      derivation: {
        method: average.method, samples: logs.length, maxErrorPct: average.maxErrorPct, logIds: logs.map(log => log.id),
        ...(note ? { note } : {}), ...(logs.some(log => log.test) ? { fromTest: true } : {}),
      },
      window: windowInfo(logs, 'average', average.leftOut),
    };
  }
  const segment = latestSegment(billed);
  const recent = recentWindow(billed);
  let logs = segment;
  let derived = recent.length >= fitNeed(recent) && recent.length < segment.length ? deriveFromSegment(recent, options) : undefined;
  if (derived && derived.derivation.method !== 'insufficient') logs = recent;
  else derived = deriveFromSegment(segment, options);
  const ids = new Set(derived.derivation.logIds);
  const fromTest = logs.some(log => log.test && ids.has(log.id));
  const earlier = billed.length - logs.length;
  const changed = earlier > 0 && logs === segment && !derived.derivation.note
    ? `The price changed on ${logs.at(-1)!.at.slice(0, 10)}; the ${earlier} earlier log${plural(earlier, ' is', 's are')} left out.`
    : undefined;
  const window = derived.derivation.method === 'insufficient' ? undefined : windowInfo(logs.filter(log => ids.has(log.id)), 'fit');
  return {
    ...derived, derivation: { ...derived.derivation, ...(changed ? { note: changed } : {}), ...(fromTest ? { fromTest: true } : {}) } as DerivedPrice['derivation'],
    ...(window ? { window } : {}),
  };
}

function deriveFromSegment(logs: UsageLog[], options: DeriveOptions = {}): DerivedPrice {
  if (!logs.length) return insufficient(0, 1, [], 'No billed requests for this model in this group yet.');
  const exact = logs.filter(log => hasRatios(log) && !log.ratiosRounded) as Array<UsageLog & { ratios: Ratios }>;
  if (exact.length) return fromRatios(exact);
  const costed = logs.filter((log): log is UsageLog & { componentCosts: NonNullable<UsageLog['componentCosts']>; multiplier: number } => Boolean(log.componentCosts) && log.multiplier !== undefined);
  if (costed.length) return fromComponentCosts(costed);
  const fitted = flatCharge(logs) ?? leastSquares(logs, options);
  const rounded = logs.filter(log => hasRatios(log) && log.ratiosRounded) as Array<UsageLog & { ratios: Ratios }>;
  if (fitted.derivation.method !== 'insufficient' || !rounded.length) {
    return rounded.length && fitted.derivation.method !== 'insufficient'
      ? { ...fitted, derivation: { ...fitted.derivation, note: fitted.derivation.note ?? 'The panel prints its pricing factors to two decimals, so the price was fitted to the quota each request was charged instead.' } }
      : fitted;
  }
  // Too few logs to fit, but the rounded factors still give a close price.
  const approximate = fromRatios(rounded);
  return { ...approximate, derivation: { ...approximate.derivation, note: 'Approximate: the panel prints its pricing factors to two decimals. More requests will let the exact price be fitted.' } };
}

/**
 * How far a request's charge is from what `prices` predict, as a fraction of the
 * prediction (0.2 = charged 20% more); none when within one quota unit, which
 * is rounding. Infinity: charged for what `prices` say is free.
 */
function gapOf(log: UsageLog, prices: PriceComponents): number {
  const predicted = predictCharge(log, prices);
  const gap = log.chargedQuotaUsd - predicted;
  if (Math.abs(gap) <= ROUNDING_QUOTA_USD) return 0;
  return predicted > 0 ? gap / predicted : Infinity;
}

/** The median and the largest gap between `prices` and these logs, as fractions. */
function gapsOf(logs: UsageLog[], prices: PriceComponents): { median: number; max: number } | undefined {
  const gaps = logs.map(log => gapOf(log, prices)).sort((left, right) => left === right ? 0 : left - right);
  if (!gaps.length) return undefined;
  const middle = gaps.length >> 1;
  const median = gaps.length % 2 ? gaps[middle]! : (gaps[middle - 1]! + gaps[middle]!) / 2;
  return { median, max: Math.max(...gaps.map(Math.abs)) };
}

/** Signed %, one decimal, rounded the same way either side of zero; for display only. */
const percent1 = (fraction: number) => Math.sign(fraction) * Math.round(Math.abs(fraction) * 1000) / 10;
/** Whether a median gap is a disagreement: `CHARGED_MISMATCH_PCT` or more either way, before any rounding, so +1.95% and −1.95% both agree. */
const disagrees = (median: number) => Math.abs(median) * 100 >= CHARGED_MISMATCH_PCT - 1e-9;

// ---------------------------------------------------------------- When the current listed price began

/**
 * When one (group, model)'s current listed price began, as the syncs saw it
 * (the BFF builds it from its kept sync points: history.ts `listingStarts`).
 * A sync first saw the current listing at `since`; the listing before it
 * (`previous.prices`: raw panel units, group multiplier applied, like a
 * listed price) was last seen at `previous.lastSeenAt`. The panel changed it
 * at some moment between those two syncs.
 */
export type ListingStart = { since: string; previous: { prices: PriceComponents; lastSeenAt: string } };
/** Listing starts by pair, keyed by `listingKey(group, model)`. */
export type ListingStarts = Record<string, ListingStart>;
/** The key of one (group, model) in `ListingStarts`. */
export const listingKey = (group: string, model: string) => `${group}\u0000${model}`;

/** Whether a request's charge agrees with `prices` under the 2% rule, a quota unit of rounding allowed. */
function agreesWith(log: UsageLog, prices: PriceComponents): boolean {
  const gap = gapOf(log, prices);
  return Number.isFinite(gap) && !disagrees(gap);
}

/**
 * The requests that can confirm or contradict the current listed price: the
 * ones made while it was listed. Without `listing` (no earlier listing known),
 * all of them.
 * - Made before the earlier listing was last seen: left out.
 * - Made from the sync that first saw the current listing (`since`) on: kept.
 * - Made between those two syncs, when the change happened at a moment
 *   nothing tells: left out when the charge agrees with the earlier listing
 *   (the 2% rule), else kept, so requests already charged at the new price
 *   before a sync noticed it still count.
 * Those left out stay everywhere else (history, Price changes, the logs).
 */
export function sinceListing(logs: UsageLog[], listing: ListingStart | undefined): UsageLog[] {
  if (!listing) return logs;
  const since = Date.parse(listing.since), lastSeen = Date.parse(listing.previous.lastSeenAt);
  if (!Number.isFinite(since) || !Number.isFinite(lastSeen)) return logs;
  return logs.filter(log => {
    const at = timeOf(log);
    if (at >= since) return true;
    if (at < lastSeen) return false;
    return !agreesWith(log, listing.previous.prices);
  });
}

/** What a listed price's check says (GroupModelPrice.logCheck). */
export type LogCheck = { samples: number; diffPct: number; tests?: number; newestAt?: string };

/**
 * The check of `window` against a listed price (`prices`): the median gap,
 * how many of the requests were price tests whose own charge agrees with it
 * (the 2% rule: a test charged otherwise, such as one raised to a minimum
 * charge, confirms nothing), and when the newest was made.
 */
function logCheckOf(window: UsageLog[], median: number, prices: PriceComponents): LogCheck | undefined {
  if (!Number.isFinite(median)) return undefined;
  const tests = window.filter(log => log.test && agreesWith(log, prices)).length;
  return { samples: window.length, diffPct: percent1(median), ...(tests ? { tests } : {}), newestAt: [...window].sort(byNewest)[0]!.at };
}

/**
 * How the logs' real charges compare with a listed price: the median signed
 * difference across the billed requests of the window (`priceWindow`), with a
 * quota unit of rounding allowed, among those made while it was listed
 * (`sinceListing`). Undefined when there are none, or when most of them were
 * charged for what the list shows as free (no percentage applies).
 */
export function checkAgainstLogs(prices: PriceComponents, logs: UsageLog[], listing?: ListingStart): { samples: number; diffPct: number } | undefined {
  const { logs: window } = selectWindow(sinceListing(logs.filter(log => log.chargedQuotaUsd > 0), listing), CHECK_MIN_LOGS);
  const gaps = gapsOf(window, prices);
  return gaps && Number.isFinite(gaps.median) ? { samples: window.length, diffPct: percent1(gaps.median) } : undefined;
}

/**
 * Not on a marketplace: when the window holds a price change (`latestSegment`
 * is shorter than it) and the requests at the newest price agree with the
 * list within CHARGED_MISMATCH_PCT, the time of the first of them. The list
 * is right then; the window's average still holds the earlier price.
 */
function changedToListed(window: UsageLog[], prices: PriceComponents): string | undefined {
  const newest = latestSegment(window);
  if (!newest.length || newest.length >= window.length) return undefined;
  const gaps = gapsOf(newest, prices);
  return gaps && Number.isFinite(gaps.median) && !disagrees(gaps.median) ? newest.at(-1)!.at : undefined;
}

/**
 * A listed price checked against the panel's own logs (`logCheck`), and what
 * the logs really charge (`charged`) when they disagree with it by
 * `CHARGED_MISMATCH_PCT` or more, either way. The logs are those of its window
 * (`priceWindow`: the last 4 hours, or the current price's run when those hold
 * too few), and both need `CHECK_MIN_LOGS` of them or a price test among them:
 * with fewer, the listed price stands unchecked. A marketplace panel's list is
 * a placeholder, so there (`marketplace`) one request whose log says exactly
 * what it paid is enough. On any other panel, a window that holds a change to
 * the listed price is no disagreement: costs use its average, and
 * `charged.listedSince` says when the listed price began (`changedToListed`).
 *
 * `listing`, not on a marketplace: when the current listed price began. Only
 * requests made while it was listed count (`sinceListing`); when that leaves
 * any out, `listedChangedAt` says when it began. Without it, every request
 * counts, as before.
 */
export function checkListedPrice(listed: { billing: 'token' | 'per_request'; prices: PriceComponents }, logs: UsageLog[], options: { marketplace?: boolean; listing?: ListingStart } = {}): { logCheck?: LogCheck; charged?: ChargedPrice; window?: WindowInfo; listedChangedAt?: string } {
  const all = logs.filter(log => log.chargedQuotaUsd > 0);
  // A marketplace's list is a placeholder: what its requests paid never depends on when it was listed.
  const billed = options.marketplace ? all : sinceListing(all, options.listing);
  const changed = billed.length < all.length ? { listedChangedAt: options.listing!.since } : {};
  const selected = selectWindow(billed, CHECK_MIN_LOGS);
  const window = selected.logs;
  const average = averagePaid(window);
  const enough = window.length >= CHECK_MIN_LOGS || window.some(log => log.test) || (options.marketplace === true && average !== undefined);
  if (!window.length || !enough) return changed;
  const gaps = gapsOf(window, listed.prices)!;
  const logCheck = logCheckOf(window, gaps.median, listed.prices);
  const checked = average ? windowInfo(average.used.map(item => item.log), 'average', average.leftOut) : windowInfo(window, 'fit');
  if (!disagrees(gaps.median)) return { ...(logCheck ? { logCheck } : {}), ...(checked ? { window: checked } : {}), ...changed };
  const listedSince = options.marketplace ? undefined : changedToListed(window, listed.prices);
  const since = listedSince ? { listedSince } : {};
  if (average && average.billing === listed.billing) {
    return { ...(logCheck ? { logCheck } : {}), charged: { ...chargedFromAverage(listed, billed, selected, average, gaps.median), ...since }, ...(checked ? { window: checked } : {}), ...changed };
  }
  // Requests at an earlier price, left out: before the current price's run, when the window lies within that run.
  const segment = selected.reached ? window : latestSegment(billed);
  const charged = chargedFrom(listed, window, gaps.median, segment.length >= window.length ? billed.length - segment.length : 0);
  const used = new Set(charged.logIds);
  const fitted = windowInfo(window.filter(log => used.has(log.id)), 'fit');
  return { ...(logCheck ? { logCheck } : {}), charged: { ...charged, logIds: charged.logIds.slice(0, LOG_IDS_LISTED), ...since }, ...(fitted ? { window: fitted } : {}), ...changed };
}

/**
 * Whether a listed price stands against these logs under the 2% rule, as
 * `checkListedPrice` decides it on a panel that is not a marketplace:
 * `unchecked` with fewer than CHECK_MIN_LOGS billed requests in the window and
 * no price test, `agrees` within CHARGED_MISMATCH_PCT, else `disagrees`
 * (costs then use what the requests paid). Only requests made while it was
 * listed count (`listing`, `sinceListing`). For one key's logs (marketplace.ts `keyPrices`).
 */
export function listedHolds(prices: PriceComponents, logs: UsageLog[], listing?: ListingStart): 'unchecked' | 'agrees' | 'disagrees' {
  const { logs: window } = selectWindow(sinceListing(logs.filter(log => log.chargedQuotaUsd > 0), listing), CHECK_MIN_LOGS);
  if (!window.length || (window.length < CHECK_MIN_LOGS && !window.some(log => log.test))) return 'unchecked';
  const gaps = gapsOf(window, prices)!;
  return Number.isFinite(gaps.median) && !disagrees(gaps.median) ? 'agrees' : 'disagrees';
}

export const PRICE_KEYS: ReadonlyArray<keyof PriceComponents> = ['input', 'output', 'cacheRead', 'cacheWrite', 'perRequest'];
/** Whether a request used a part of the price: its tokens, or the call itself for a per-call price. */
export const usesPart = (log: UsageLog, key: keyof PriceComponents) => key === 'perRequest' || tokensOf(log, key) > 0;

/**
 * A charged price from the parts the logs give (`parts`) and the listed price:
 * every other listed part moved by `factor`; a part the list shows as free (0)
 * cannot be moved by a percentage, so it stays free when no request used it,
 * else it is unknown. Also gives a key's price its missing parts from the
 * group's price (marketplace.ts `keyPrices`).
 */
export function buildCharged(listed: PriceComponents, used: Set<keyof PriceComponents>, parts: PriceComponents, factor: number | undefined) {
  const prices: PriceComponents = {};
  const scaled: Array<keyof PriceComponents> = [], unknown: Array<keyof PriceComponents> = [];
  for (const key of PRICE_KEYS) {
    const found = parts[key], shown = listed[key];
    if (found !== undefined) prices[key] = found;
    else if (shown === undefined) continue;
    else if (shown > 0 && factor !== undefined) { prices[key] = tidy(shown * factor); scaled.push(key); }
    // Free on the list, and these requests never used it: nothing says otherwise.
    else if (shown === 0 && !used.has(key)) prices[key] = 0;
    else unknown.push(key);
  }
  return { prices, scaled, unknown };
}

const PART_NAMES: Record<keyof PriceComponents, string> = { input: 'input', output: 'output', cacheRead: 'cache read', cacheWrite: 'cache write', perRequest: 'a call' };

/** The note on parts the logs cannot price yet. */
function unknownNote(unknown: Array<keyof PriceComponents>): string | undefined {
  if (!unknown.length) return undefined;
  const list = unknown.map(key => PART_NAMES[key]).join(' and ');
  return `These requests cannot show what ${list} really cost${unknown.length === 1 ? 's' : ''} yet, so ${unknown.length === 1 ? 'it is' : 'they are'} unknown. A price test or more requests will show ${unknown.length === 1 ? 'it' : 'them'}.`;
}

/**
 * What the logs charge for a listed price they disagree with, when they say
 * exactly what each request paid: the window's average (`averagePaid`) for
 * every part it gives, and every other listed part moved as much as the base
 * price moved (average ÷ listed input, else output, else per call), or by the
 * median when it gives no base part.
 */
function chargedFromAverage(listed: { billing: 'token' | 'per_request'; prices: PriceComponents }, billed: UsageLog[], selected: Selected, average: PaidAverage, median: number): ChargedPrice {
  const logs = average.used.map(item => item.log);
  const used = new Set(PRICE_KEYS.filter(key => logs.some(log => usesPart(log, key))));
  const base = (['input', 'output', 'perRequest'] as const).find(key => average.prices[key] !== undefined && (listed.prices[key] ?? 0) > 0);
  const factor = base ? average.prices[base]! / listed.prices[base]! : Number.isFinite(median) ? 1 + median : undefined;
  const result = buildCharged(listed.prices, used, average.prices, factor);
  const notes = [averageNote(billed, selected, average, 'charged'), unknownNote(result.unknown)].filter(Boolean);
  return {
    prices: result.prices, diffPct: Number.isFinite(median) ? percent1(median) : null, method: average.method, scaled: result.scaled,
    ...(result.unknown.length ? { unknown: result.unknown } : {}),
    samples: logs.length, maxErrorPct: average.maxErrorPct, logIds: listedIds(logs),
    ...(notes.length ? { note: notes.join(' ') } : {}),
    ...(logs.some(log => log.test) ? { fromTest: true } : {}),
  };
}

const refusals: Record<'log_ratios' | 'log_costs' | 'least_squares', string> = {
  log_ratios: 'The pricing factors in these logs do not match what each request was charged',
  log_costs: 'The cost breakdowns in these logs do not add up to what each request was charged',
  least_squares: 'No single price fits every one of these requests',
};

/**
 * What the logs really charge for a listed price they disagree with, when they
 * do not say exactly what each request paid, from the window's requests
 * (`segment`; `median` is their median gap from the list, a fraction):
 * 1. each part the logs give on their own (`deriveFromLogs`: exact factors, cost
 *    breakdowns or a fit), when they are billed the same way as the list;
 * 2. every other listed part moved as much as the base price moved (derived ÷
 *    listed input: a multiplier moves every part, and New API cache prices are
 *    multiples of input), or by the median when the logs give no part;
 * 3. kept only if that price explains the logs: under `CHARGED_MISMATCH_PCT` at
 *    the median and within `FIT_LIMIT_PCT` on every request. Otherwise (factors
 *    or cost breakdowns that do not add up to the charge, a fit pulled by a few
 *    odd requests, a price that changed with nothing in the logs to show it)
 *    every listed part is the listed price moved by the median (`scaled`).
 * A part the list shows as free (0) cannot be moved by a percentage: it comes
 * from the logs or, when the logs use it and cannot give it, it is `unknown`.
 * Returns the id of every request used; the caller lists the newest.
 */
function chargedFrom(listed: { billing: 'token' | 'per_request'; prices: PriceComponents }, segment: UsageLog[], median: number, earlier: number): ChargedPrice {
  const derived = deriveFull(segment);
  const method = derived.derivation.method;
  const fromLogs: PriceComponents = derived.listed && derived.billing === listed.billing && method !== 'insufficient' ? derived.listed : {};
  const used = new Set(PRICE_KEYS.filter(key => segment.some(log => usesPart(log, key))));
  const build = (parts: PriceComponents, factor: number | undefined) => buildCharged(listed.prices, used, parts, factor);
  // Only the requests every part of a price covers can test it.
  const fitOf = (result: ReturnType<typeof build>, logs: UsageLog[]) => gapsOf(logs.filter(log => result.unknown.every(key => !usesPart(log, key))), result.prices);

  // Most requests charged for what the list shows as free: no percentage to move the list by.
  const medianFactor = Number.isFinite(median) ? 1 + median : undefined;
  let result = build({}, medianFactor);
  let chosen: ChargedPrice['method'] = 'scaled';
  let refused: string | undefined;
  if (method !== 'insufficient' && PRICE_KEYS.some(key => fromLogs[key] !== undefined)) {
    const base = (['input', 'output', 'perRequest'] as const).find(key => fromLogs[key] !== undefined && (listed.prices[key] ?? 0) > 0);
    const candidate = build(fromLogs, base ? fromLogs[base]! / listed.prices[base]! : medianFactor);
    const fit = fitOf(candidate, segment);
    if (!fit || (!disagrees(fit.median) && fit.max * 100 <= FIT_LIMIT_PCT)) { result = candidate; chosen = method; }
    else refused = medianFactor !== undefined ? `${refusals[method]}, so each listed price is moved by the median difference instead.` : `${refusals[method]}.`;
  }

  const ids = new Set(chosen === 'scaled' ? segment.map(log => log.id) : derived.derivation.logIds);
  const logs = segment.filter(log => ids.has(log.id));
  const fit = fitOf(result, logs);
  const worst = fit && Number.isFinite(fit.max) ? Math.round(fit.max * 10_000) / 100 : 0;
  const notes = [
    chosen !== 'scaled' ? derived.derivation.note
      : refused ?? (medianFactor !== undefined ? 'These logs cannot give each price on its own, so each listed price is moved by the median difference.' : undefined),
    unknownNote(result.unknown),
    earlier ? `The ${earlier} earlier log${earlier === 1 ? ', charged at an earlier price, is' : 's, charged at an earlier price, are'} left out.` : undefined,
  ].filter(Boolean);
  return {
    prices: result.prices, diffPct: Number.isFinite(median) ? percent1(median) : null, method: chosen, scaled: result.scaled,
    ...(result.unknown.length ? { unknown: result.unknown } : {}),
    samples: logs.length, maxErrorPct: worst, logIds: logs.map(log => log.id),
    ...(notes.length ? { note: notes.join(' ') } : {}),
    ...(logs.some(log => log.test) ? { fromTest: true } : {}),
  };
}
