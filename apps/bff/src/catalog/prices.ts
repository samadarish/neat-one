import { priceComponents, type CatalogOffer, type CatalogTier, type PriceCheck, type PriceComponent, type ReviewedModel } from '@kineticrouter/portal-contract';
import { arrayValue, asRecord, priceProduct, stringValue } from '@kineticrouter/sub2api-client';

export type Row = Record<string, unknown>;
export const rows = (raw: unknown) => arrayValue(raw).map(asRecord);
const fields: Record<PriceComponent, string> = {
  input: 'input_price', output: 'output_price', cacheRead: 'cache_read_price', cacheWrite: 'cache_write_price',
  cacheWrite1h: 'cache_write_1h_price', cacheWrite12h: 'cache_write_12h_price', imageInput: 'image_input_price',
  imageOutput: 'image_output_price', perRequest: 'per_request_price',
};
const factors: Partial<Record<PriceComponent, string>> = {
  input: 'input_multiplier', output: 'output_multiplier', cacheRead: 'cache_read_multiplier', cacheWrite: 'cache_write_multiplier',
};
function priceTier(mode: CatalogOffer['mode'], base: Row, card: Row, interval: Row): CatalogTier {
  const rates: CatalogTier['rates'] = {};
  for (const component of priceComponents) {
    if ((mode === 'token') === (component === 'perRequest')) continue;
    const key = fields[component];
    const unit = component === 'perRequest' ? 0 : 6;
    const factor = interval[key] == null && factors[component] ? interval[factors[component]!] ?? 1 : 1;
    const rate = priceProduct(interval[key] ?? card[key] ?? base[key], factor, unit);
    if (rate !== undefined) rates[component] = rate;
  }
  const min = typeof interval.min_tokens === 'number' ? interval.min_tokens : null;
  const max = typeof interval.max_tokens === 'number' ? interval.max_tokens : null;
  const bounds = max != null ? (min ? '(' + min + ', ' + max + ']' : '≤' + max) : min ? '>' + min : '';
  return { label: stringValue(interval.tier_label) || bounds, min, max, rates };
}

export function quote(group: Row, entry: Row, base: Row, plaza: Row, source: ReviewedModel['source']) {
  // Plaza schedules already include channel/group overrides, before the customer multiplier.
  const resolved = asRecord(plaza.pricing);
  const hasSchedule = Object.keys(resolved).length > 0;
  const card = hasSchedule ? resolved : entry;
  const kind = card.billing_mode ?? entry.billing_mode ?? 'token';
  const mode: CatalogOffer['mode'] = kind === 'image' || kind === 'video' || kind === 'per_request' ? kind : 'token';
  const conditions: string[] = [];
  const time = asRecord(plaza.time_pricing ?? (source === 'channel' ? entry.time_pricing : undefined));
  for (const period of rows(time.periods)) {
    conditions.push([period.start_time + '–' + period.end_time, time.timezone, time.weekdays_only ? 'weekdays' : '', '×' + period.multiplier].filter(Boolean).join(' '));
  }
  if (group.peak_rate_enabled === true && mode === 'token') conditions.push('Peak ' + group.peak_start + '–' + group.peak_end + ' ×' + group.peak_rate_multiplier);
  if (plaza.long_context_basis === 'marginal') conditions.push('Marginal tiers');
  for (const name of ['fast', 'flex', 'ultrafast']) {
    const value = priceProduct(entry[name + '_multiplier']);
    if (value !== undefined) conditions.push(name + ' ×' + value);
  }
  for (const [name, value] of Object.entries(asRecord(card.reasoning_effort_multipliers ?? base.reasoning_effort_multipliers)).sort()) {
    if (priceProduct(value) !== undefined) conditions.push(name + ' ×' + value);
  }
  const intervals = !hasSchedule && mode === 'token' && source === 'group' ? [] : rows(card.intervals);
  const use = mode === 'token' && group.long_context_pricing_enabled === false ? intervals.slice(0, 1) : intervals;
  const tiers = (use.length ? use : [{}]).map(iv => priceTier(mode, hasSchedule ? {} : base, card, iv));
  if (!hasSchedule && mode === 'image' && source !== 'group') {
    for (const size of ['1k', '2k', '4k']) {
      const value = priceProduct(group['image_price_' + size]);
      if (value === undefined) continue;
      const existing = tiers.find(t => t.label.toLowerCase() === size);
      if (existing) existing.rates.perRequest = value;
      else tiers.push({ label: size.toUpperCase(), min: null, max: null, rates: { perRequest: value } });
    }
  }
  return { mode, tiers: tiers.filter(t => Object.keys(t.rates).length), conditions };
}

export function withMultiplier<T extends CatalogOffer>(model: T, multiplier: string): T {
  return { ...model, tiers: model.tiers.map(tier => ({
    ...tier, rates: Object.fromEntries(Object.entries(tier.rates).map(([name, rate]) => [name, priceProduct(rate, multiplier)])),
  })) };
}

const logFields = {
  input: ['input_cost', 'input_tokens'], output: ['output_cost', 'output_tokens'],
  cacheRead: ['cache_read_cost', 'cache_read_tokens'], cacheWrite: ['cache_creation_cost', 'cache_creation_tokens'],
} as const;
const number = (value: unknown) => priceProduct(value) === undefined ? NaN : Number(value);

function measuredComponents(log: Row) {
  const entries: { component: PriceComponent; amount: number; units: number }[] = [];
  for (const name of Object.keys(logFields) as Array<keyof typeof logFields>) {
    const [cost, count] = logFields[name];
    const amount = number(log[cost]), units = number(log[count]);
    if (!(units > 0) || !Number.isFinite(amount)) continue;
    let component: PriceComponent = name;
    if (name === 'cacheWrite') {
      if (number(log.cache_creation_1h_tokens) === units) component = 'cacheWrite1h';
      else if (number(log.cache_creation_12h_tokens) === units) component = 'cacheWrite12h';
      else if (log.cache_creation_1h_tokens || log.cache_creation_12h_tokens) continue;
    }
    entries.push({ component, amount, units });
  }
  return entries;
}

export function verifyPrice(offer: CatalogOffer, logs: Row[]): PriceCheck {
  if (!offer.tiers.length) return { status: 'unavailable', components: [] };
  // Never average customers, time windows, cache lifetimes or service tiers.
  for (const log of logs) {
    const at = stringValue(log.created_at);
    if (!Number.isFinite(Date.parse(at)) || !(number(log.actual_cost) > 0) || !(number(log.rate_multiplier) > 0)
      || (log.billing_mode && log.billing_mode !== offer.mode) || (log.service_tier && !['default','standard','auto'].includes(String(log.service_tier)))
      || log.image_input_tokens || log.image_output_tokens || log.image_count || offer.conditions.some(x => x.includes('×') && !x.startsWith('Peak '))) continue;
    const context = ['input_tokens', 'cache_read_tokens', 'cache_creation_tokens'].reduce((total, key) => total + number(log[key] ?? 0), 0);
    const tier = offer.tiers.length === 1 ? offer.tiers[0] : offer.tiers.find(t => (t.min ?? 0) < context && (t.max ?? Infinity) >= context);
    if (!tier || (offer.tiers.length > 1 && offer.conditions.includes('Marginal tiers'))) continue;
    const components: PriceComponent[] = [];
    let mismatch = false;
    const compare = (key: PriceComponent, amount: number, units: number) => {
      const rate = tier.rates[key];
      if (!(units > 0) || rate == null || !Number.isFinite(amount)) return;
      const predicted = Number(rate) * units / (key === 'perRequest' ? 1 : 1e6);
      if (predicted > 0 && predicted < 1e-9) return;
      components.push(key);
      if (Math.abs(predicted - amount) > Math.max(1e-10, predicted * 0.005)) mismatch = true;
    };
    if (offer.mode === 'per_request' && log.billing_mode === 'per_request') compare('perRequest', number(log.total_cost), 1);
    if (offer.mode === 'token') for (const { component, amount, units } of measuredComponents(log)) compare(component, amount, units);
    if (components.length) return { status: mismatch ? 'mismatch' : 'verified', components, observedAt: at };
  }
  return { status: 'unverified', components: [] };
}

// Test receipts use the exact request only. Estimates never become published rates.
export function testReceipt(offer: CatalogOffer, log: Row) {
  const check = verifyPrice(offer, [log]);
  const observed: CatalogTier['rates'] = {};
  const multiplier = number(log.rate_multiplier);
  const charged = priceProduct(log.actual_cost);
  if (offer.mode === 'token' && (!log.billing_mode || log.billing_mode === 'token') && multiplier > 0 && Number(charged) > 0) {
    for (const { component, amount, units } of measuredComponents(log)) {
      const estimate = priceProduct(Number((amount * 1e6 * multiplier / units).toPrecision(9)));
      if (estimate !== undefined) observed[component] = estimate;
    }
  }
  return { ...check, observed, charged, observedAt: stringValue(log.created_at) || undefined };
}
