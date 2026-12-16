import type { LogChannel, LogKey, MarketplaceCharge, PriceComponents, UsageLog, ProviderErrorLog } from '@kineticrouter/portal-contract/upstreams';
import { errorText } from './error-text.js';
import type { ListedPrice, NormalizedGroup, PlatformAdapter } from './adapter.js';
import { pricesFromRatios } from './derive.js';
import { labelLogs } from './marketplace.js';
import { QUOTA_PER_UNIT, USD_PER_1M_AT_RATIO_1, finite, list, record, text, tidy } from './units.js';

/**
 * New API (QuantumNous/new-api), checked against v0.13.2 and v1.0.0-rc.52.
 * Replies are `{ success, message?, data }`.
 *
 * Auth as a user: `Authorization: Bearer <token>` with `New-Api-User: <user id>`.
 * The header is required up to rc.21 and ignored after, so it is always sent.
 * From rc.22 the token is a personal access token (`nap_…`) with the
 * `profile:read` and `usage:read` scopes; older panels use the legacy access token.
 */
export const newApiAdapter: PlatformAdapter = {
  platform: 'newapi',
  endpoints: [
    { key: 'status', path: '/api/status', note: 'Version, quota_per_unit and the panel’s top-up price' },
    { key: 'self', path: '/api/user/self', note: 'Remaining quota and your group' },
    { key: 'groups', path: '/api/user/self/groups', note: 'Groups you can use and their ratios' },
    { key: 'pricing', path: '/api/pricing', note: 'Model ratios and which groups each model is in' },
    { key: 'logs', path: '/api/log/self?type=2&p=1&page_size=100', note: 'Your consumption logs' },
    { key: 'errors', path: '/api/log/self?type=5&p=1&page_size=100', note: 'Your error logs, when the panel keeps them (an admin setting)', optional: true },
  ],
  normalize(payloads, upstreamId) {
    const status = record(data(payloads.status));
    const quotaPerUnit = finite(status.quota_per_unit) ?? QUOTA_PER_UNIT;
    const groups = newApiGroups(payloads.groups);
    const { listed, unpriced } = newApiPricing(payloads.pricing, groups, quotaPerUnit);
    const accountGroup = newApiAccountGroup(payloads.self);
    // A log whose group is none of these (a6api writes the seller channel there) counts for the account's group.
    const names = groups.map(group => group.name);
    return {
      groups, listed, unpricedModels: unpriced,
      logs: labelLogs(newApiLogs(payloads.logs, upstreamId, quotaPerUnit), names, accountGroup),
      balanceRaw: newApiBalance(payloads.self, quotaPerUnit),
      platformVersion: text(status.version) || undefined,
      display: newApiDisplay(payloads.status),
      ...(payloads.errors !== undefined ? { errors: labelLogs(newApiErrors(payloads.errors, upstreamId), names, accountGroup) } : {}),
      ...(accountGroup ? { accountGroup } : {}),
      chargeStep: 1 / quotaPerUnit,
    };
  },
};

/** `/api/user/self` `group`: the group your account is in, which every request bills to unless its key names another. */
export function newApiAccountGroup(raw: unknown): string | undefined {
  return text(record(data(raw)).group) || undefined;
}

/**
 * `/api/status`: `quota_display_type` "CNY" shows every amount × `usd_exchange_rate`.
 * Only the display changes; the API still returns raw quota.
 */
export function newApiDisplay(raw: unknown): { unit: 'USD' | 'CNY'; cnyPerRawUnit: number } {
  const status = record(data(raw));
  return { unit: status.quota_display_type === 'CNY' ? 'CNY' : 'USD', cnyPerRawUnit: finite(status.usd_exchange_rate) ?? 7.3 };
}


function data(raw: unknown): unknown {
  const envelope = record(raw);
  if (envelope.success === false) throw new Error(text(envelope.message, 'The panel refused the request.'));
  return envelope.data;
}

/**
 * `/api/user/self/groups`: `{ "vip": { "ratio": 0.8, "desc": "VIP" }, … }`. The
 * ratio already includes any rate set for you personally. The `auto` group's
 * ratio is the string "auto": it forwards to other groups and has no price of its own.
 */
export function newApiGroups(raw: unknown): NormalizedGroup[] {
  return Object.entries(record(data(raw))).map(([name, value]) => {
    const group = record(value);
    const auto = group.ratio === 'auto';
    return {
      name,
      description: auto ? 'Routes each request to another group automatically' : text(group.desc),
      multiplier: auto ? null : finite(group.ratio) ?? null,
      source: 'api' as const,
    };
  }).sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * `/api/pricing`. Each model has `model_ratio`, `completion_ratio` and optional
 * `cache_ratio` / `create_cache_ratio` (or a per-call `model_price` when
 * `quota_type` is 1), and `enable_groups` (which may be `["all"]`). A ratio of 1
 * is one quota per token, so $2 per 1M tokens at 500,000 quota per dollar.
 * Models billed by a `tiered_expr` expression cannot be read from the ratios and
 * are left for the logs.
 */
export function newApiPricing(raw: unknown, groups: NormalizedGroup[], quotaPerUnit = QUOTA_PER_UNIT): { listed: ListedPrice[]; unpriced: Array<{ group: string; model: string }> } {
  const root = record(raw);
  data(raw);
  const groupRatios = record(root.group_ratio);
  const perMillion = 1_000_000 / quotaPerUnit / USD_PER_1M_AT_RATIO_1;
  const listed: ListedPrice[] = [];
  const unpriced: Array<{ group: string; model: string }> = [];
  for (const value of list(root.data)) {
    const item = record(value);
    const model = text(item.model_name);
    if (!model) continue;
    const enabled = list(item.enable_groups).map(group => text(group));
    for (const group of groups) {
      if (group.multiplier === null && groupRatios[group.name] === 'auto') continue;
      if (enabled.length && !enabled.includes('all') && !enabled.includes(group.name)) continue;
      const multiplier = group.multiplier ?? finite(groupRatios[group.name]);
      if (multiplier === undefined) continue;
      const perCall = Number(item.quota_type) === 1;
      const modelPrice = finite(item.model_price);
      if (item.billing_mode === 'tiered_expr' || (perCall ? !(modelPrice && modelPrice > 0) : finite(item.model_ratio) === undefined)) {
        unpriced.push({ group: group.name, model });
        continue;
      }
      const { billing, prices } = pricesFromRatios(perCall
        ? { group: multiplier, modelPrice }
        : { group: multiplier, model: finite(item.model_ratio)! * perMillion, completion: finite(item.completion_ratio) ?? 1, cache: finite(item.cache_ratio), cacheCreation: finite(item.create_cache_ratio) });
      for (const key of Object.keys(prices) as Array<keyof typeof prices>) prices[key] = tidy(prices[key]!);
      listed.push({ group: group.name, model, billing, listed: prices });
    }
  }
  return { listed, unpriced };
}

function parseOther(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string' || !value.trim()) return record(value);
  try { return record(JSON.parse(value)); } catch { return {}; }
}

/**
 * A small hash of a string (cyrb53), as 14 hex digits. Pure JS, as this
 * package also runs in the console.
 */
export function fingerprint(value: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

/**
 * Which request a `/api/log/self` row is, the same in every read:
 * `r:<request_id>`, else `f:<hash>` of what the row says. Never the row's
 * `id`: some panels (a6api, 6 Dec 2026) number rows by their position in the
 * reply, 1 = newest, so every new request moves every id on by one.
 * Two rows alike in every field and in the same second count as one.
 */
export function newApiRowKey(item: Record<string, unknown>): string {
  const requestId = requestIdOf(item);
  return requestId ? `r:${requestId}` : `f:${fingerprint(JSON.stringify(rowFields(item)))}`;
}

/**
 * Which `/api/log/self?type=5` row: New API writes an error row for each
 * failed channel attempt of a request (controller/relay.go retries), all with
 * the request's `request_id`, so what tells the attempts apart (time, channel,
 * message, `other`) is added: `r:<request_id>:<hash>`, else `f:<hash>`.
 * Two attempts alike in every field and in the same second count as one.
 */
export function newApiErrorKey(item: Record<string, unknown>): string {
  const requestId = requestIdOf(item);
  const attempt = fingerprint(JSON.stringify([...rowFields(item), item.content ?? null]));
  return requestId ? `r:${requestId}:${attempt}` : `f:${attempt}`;
}

const requestIdOf = (item: Record<string, unknown>) => typeof item.request_id === 'string' ? item.request_id.trim() : '';

/** What a row says, which stays the same when rows shift (never its `id`). */
function rowFields(item: Record<string, unknown>): unknown[] {
  const other = typeof item.other === 'string' ? item.other : item.other === undefined ? '' : JSON.stringify(item.other);
  return [
    item.created_at, item.type, item.model_name, item.token_id ?? item.token_name, item.group, item.quota,
    item.prompt_tokens, item.completion_tokens, item.use_time, item.is_stream, item.channel, other,
  ].map(value => value ?? null);
}

/** A number above 0 as an id, or undefined (New API writes 0 for "none"). */
const idOf = (value: unknown) => { const number = finite(value); return number !== undefined && number > 0 ? String(number) : undefined; };

/**
 * The channel that served a request: the one billed (marketplace panels write
 * `billed_channel_id` and `actual_channel_id` into `other`), else `channel`,
 * with `channel_name`. New API shows a user channel 0 and no name when it
 * hides channels, which is no channel.
 */
export function newApiChannel(item: Record<string, unknown>, other: Record<string, unknown>): LogChannel | undefined {
  const id = idOf(other.billed_channel_id) ?? idOf(other.actual_channel_id) ?? idOf(item.channel) ?? idOf(other.channel_id);
  const name = text(item.channel_name) || text(other.channel_name);
  return id || name ? { ...(id ? { id } : {}), ...(name ? { name } : {}) } : undefined;
}

/** The key a request used: `token_id` and `token_name` (never the key itself, which logs do not carry). */
export function newApiKey(item: Record<string, unknown>): LogKey | undefined {
  const id = idOf(item.token_id);
  const name = text(item.token_name);
  return id || name ? { ...(id ? { id } : {}), ...(name ? { name } : {}) } : undefined;
}

/** Millionths of a dollar per 1M tokens, as dollars per 1M; undefined when absent. */
const micros = (value: unknown) => { const number = finite(value); return number === undefined || number < 0 ? undefined : number / 1_000_000; };

/**
 * A request's cache writes when its log splits them by how long the cache is
 * kept (Claude-format requests: `cache_creation_tokens_5m` and
 * `cache_creation_tokens_1h`, both parts of `cache_creation_tokens`): all of
 * them, the 5-minute part named as such, and the 1-hour part. Undefined
 * when the log writes no 1-hour part.
 */
export function newApiCacheWrites(other: Record<string, unknown>): { total: number; fiveMinutes: number; hour: number } | undefined {
  const hour = finite(other.cache_creation_tokens_1h) ?? 0;
  if (hour <= 0) return undefined;
  const fiveMinutes = finite(other.cache_creation_tokens_5m) ?? 0;
  return { total: Math.max(finite(other.cache_creation_tokens) ?? 0, fiveMinutes + hour), fiveMinutes, hour };
}

/** Prices of parts, averaged by their tokens; undefined when a part with tokens has no price. */
function mixed(parts: Array<{ tokens: number; price: number | undefined }>): number | undefined {
  let tokens = 0, paid = 0;
  for (const part of parts) {
    if (part.tokens <= 0) continue;
    if (part.price === undefined) return undefined;
    tokens += part.tokens; paid += part.tokens * part.price;
  }
  return tokens > 0 ? paid / tokens : undefined;
}

/**
 * The cache-write factor a request was charged at: `cache_creation_ratio`, or,
 * when the log splits its writes (`newApiCacheWrites`), the factors of the
 * 5-minute (`cache_creation_ratio_5m`, else the plain one) and 1-hour
 * (`cache_creation_ratio_1h`) parts averaged by their tokens; undefined when a
 * part's factor is missing.
 */
function cacheWriteRatio(other: Record<string, unknown>): number | undefined {
  const plain = finite(other.cache_creation_ratio);
  const split = newApiCacheWrites(other);
  if (!split) return plain;
  return mixed([
    { tokens: split.total - split.fiveMinutes - split.hour, price: plain },
    { tokens: split.fiveMinutes, price: finite(other.cache_creation_ratio_5m) ?? plain },
    { tokens: split.hour, price: finite(other.cache_creation_ratio_1h) },
  ]);
}

/**
 * What a marketplace panel (a6api) wrote about a request's price: the seller's
 * multiplier of the official price (`channel_ratio_usd`, also in
 * `other.channel_ratio_snapshot.usd`), the official input price it applies to
 * (`official_input_price_micros`), and the request's own per-token prices
 * (`marketplace_price_*_micros`). A cache-write price of 0 is "not set" there,
 * so it is left out. A 1-hour cache write has a price of its own
 * (`marketplace_price_cache_write_1h_micros`): it counts when the log splits
 * the request's writes (`newApiCacheWrites`); one that does not split them is
 * priced at the plain cache-write price, or from the list when that is not set.
 * Undefined on any other panel.
 */
export function newApiMarketplace(item: Record<string, unknown>, other: Record<string, unknown>): MarketplaceCharge | undefined {
  const snapshot = record(other.channel_ratio_snapshot);
  const multiplier = finite(item.channel_ratio_usd) ?? finite(snapshot.usd);
  const officialInput = micros(snapshot.official_input_price_micros);
  const perToken = other.marketplace_price_charge_type === undefined || other.marketplace_price_charge_type === 'per_token';
  const input = micros(other.marketplace_price_input_micros), output = micros(other.marketplace_price_output_micros);
  const set = (value: number | undefined) => value !== undefined && value > 0 ? value : undefined;
  const writeShort = set(micros(other.marketplace_price_cache_write_micros)), writeHour = set(micros(other.marketplace_price_cache_write_1h_micros));
  const split = newApiCacheWrites(other);
  const cacheWrite = split ? mixed([{ tokens: split.total - split.hour, price: writeShort }, { tokens: split.hour, price: writeHour }]) : writeShort;
  const prices: PriceComponents | undefined = perToken && input !== undefined && output !== undefined ? {
    input, output,
    ...(micros(other.marketplace_price_cache_read_micros) !== undefined ? { cacheRead: micros(other.marketplace_price_cache_read_micros)! } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  } : undefined;
  if (multiplier === undefined && !prices) return undefined;
  const listingId = text(other.marketplace_listing_id ?? snapshot.listing_id);
  const supplierId = text(other.marketplace_supplier_id ?? item.marketplace_supplier_id);
  return {
    ...(multiplier !== undefined ? { multiplier } : {}), ...(officialInput !== undefined && officialInput > 0 ? { officialInput } : {}),
    ...(prices ? { prices } : {}), ...(listingId ? { listingId } : {}), ...(supplierId ? { supplierId } : {}),
  };
}

/**
 * a6api's `other.minimum_charge` (`{ original_quota, final_quota, quota_floor, … }`):
 * a tiny request charged the panel's floor instead of its price. What its price
 * came to before, in quota dollars; undefined when the charge was not raised.
 */
export function newApiMinimumCharge(other: Record<string, unknown>, quotaPerUnit = QUOTA_PER_UNIT): { before: number } | undefined {
  const floor = record(other.minimum_charge);
  const original = finite(floor.original_quota), final = finite(floor.final_quota);
  // A price that came to nothing (0) cannot be checked against: such a request stays out of averages, as before.
  return original !== undefined && original > 0 && final !== undefined && final > original ? { before: original / quotaPerUnit } : undefined;
}

/**
 * `/api/log/self`: consumption rows (type 2), `data` paged as `{ items, total }`
 * (older panels return a bare array). `other` is a JSON string with the factors
 * used; `model_price` is -1 for ratio billing. Cached tokens are counted inside
 * `prompt_tokens`, except on Claude-format requests (`other.claude`). Each row
 * also names its key and, on panels that show it, its channel; marketplace
 * panels add the seller's multiplier and prices (`newApiMarketplace`). The
 * group is as the panel wrote it: the adapter counts a label that is none of
 * the panel's groups for the account's group. A row's id is
 * `<upstream>:<newApiRowKey>`, an error's `<upstream>:err:<newApiErrorKey>`.
 */
export function newApiLogs(raw: unknown, upstreamId: string, quotaPerUnit = QUOTA_PER_UNIT): UsageLog[] {
  const payload = data(raw);
  const items = Array.isArray(payload) ? payload : list(record(payload).items);
  const perMillion = 1_000_000 / quotaPerUnit / USD_PER_1M_AT_RATIO_1;
  return items.map(record).filter(item => Number(item.type ?? 2) === 2).map(item => {
    const other = parseOther(item.other);
    const cacheRead = finite(other.cache_tokens) ?? 0;
    const cacheWrite = newApiCacheWrites(other)?.total ?? finite(other.cache_creation_tokens) ?? 0;
    const prompt = finite(item.prompt_tokens) ?? 0;
    const modelPrice = finite(other.model_price);
    const modelRatio = finite(other.model_ratio);
    const ratios = other.group_ratio === undefined || other.billing_mode === 'tiered_expr' ? undefined : {
      group: finite(other.group_ratio),
      model: modelRatio === undefined ? undefined : modelRatio * perMillion,
      completion: finite(other.completion_ratio),
      cache: cacheRead ? finite(other.cache_ratio) : undefined,
      cacheCreation: cacheWrite ? cacheWriteRatio(other) : undefined,
      modelPrice: modelPrice !== undefined && modelPrice > 0 ? modelPrice : undefined,
    };
    return {
      id: `${upstreamId}:${newApiRowKey(item)}`, upstreamId,
      at: new Date((finite(item.created_at) ?? 0) * 1000).toISOString(),
      group: text(item.group, 'default'), model: text(item.model_name, 'unknown'),
      inputTokens: other.claude === true ? prompt : Math.max(0, prompt - cacheRead - cacheWrite),
      outputTokens: finite(item.completion_tokens) ?? 0, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
      chargedQuotaUsd: (finite(item.quota) ?? 0) / quotaPerUnit,
      ...(ratios ? { ratios: Object.fromEntries(Object.entries(ratios).filter(([, value]) => value !== undefined)) } : {}),
      ...optional('channel', newApiChannel(item, other)), ...optional('key', newApiKey(item)), ...optional('marketplace', newApiMarketplace(item, other)),
      ...optional('minimumCharge', newApiMinimumCharge(other, quotaPerUnit)),
    } satisfies UsageLog;
  });
}

/** `{ [name]: value }` when the value is set, else nothing: optional fields stay out of a log rather than being undefined. */
function optional<K extends string, V>(name: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [name]: value }) as { [P in K]?: V };
}

export function newApiBalance(raw: unknown, quotaPerUnit = QUOTA_PER_UNIT): number | null {
  const quota = finite(record(data(raw)).quota);
  return quota === undefined ? null : tidy(quota / quotaPerUnit);
}

/**
 * `/api/status.price`: the panel's own top-up price, in ¥ per raw quota dollar
 * (7.3 when the operator never changed it). Offered as a first purchase, in the
 * panel's shown unit.
 */
export function newApiTopUpHint(raw: unknown): { paid: { amount: number; currency: 'CNY' }; received: number } | undefined {
  const price = finite(record(data(raw)).price);
  if (!price || price <= 0) return undefined;
  const display = newApiDisplay(raw);
  return { paid: { amount: price, currency: 'CNY' }, received: display.unit === 'CNY' ? display.cnyPerRawUnit : 1 };
}

/**
 * `/api/log/self?type=5`: failed requests, kept only when the panel's admin
 * has error logging on. `content` is the message; `other` (a JSON string)
 * carries `status_code` and `error_type` on recent versions.
 */
export function newApiErrors(raw: unknown, upstreamId: string): ProviderErrorLog[] {
  const payload = data(raw);
  const items = Array.isArray(payload) ? payload : list(record(payload).items);
  return items.map(record).filter(item => finite(item.type) === undefined || finite(item.type) === 5).map(item => {
    let other: Record<string, unknown> = {};
    try { other = typeof item.other === 'string' && item.other ? record(JSON.parse(item.other)) : record(item.other); } catch { /* Older panels write no factors. */ }
    return {
      id: `${upstreamId}:err:${newApiErrorKey(item)}`, upstreamId, at: new Date((finite(item.created_at) ?? 0) * 1000).toISOString(),
      group: text(item.group) || null, model: text(item.model_name, 'unknown'),
      status: finite(other.status_code) ?? 0, type: text(other.error_type), message: errorText(text(item.content, 'Request failed')),
      ...optional('channel', newApiChannel(item, other)), ...optional('key', newApiKey(item)),
    };
  });
}
