import type { OwnReadNote, PriceComponents } from '@kineticrouter/portal-contract/upstreams';
import { errorText } from './error-text.js';
import type { UsageTotal } from './rollup.js';
import { TOKENS_PER_PRICE_UNIT, finite, list, record, text, tidy } from './units.js';

/**
 * Your own Sub2API, read as its administrator (checked against v0.2.26). In the
 * BFF these are calls on the existing Sub2ApiClient with the signed-in admin's
 * session, the way MetricsService already reads `admin/*`. Every `/admin/*` call
 * answers 423 until that admin has accepted Sub2API's compliance notice.
 *
 * The model plaza cannot be used for this: it honours `model_plaza_enabled` even
 * for admins and shows them only their own groups. So each group's selling price
 * is resolved the way Sub2API resolves it: the group's own `model_pricing`, then
 * its channel's, then the catalogue price.
 *
 * Failed requests come from ops monitoring, in two lists kept apart:
 * `request-errors` is what your customers got; `upstream-errors` is every
 * failure at a provider, including those Sub2API retried on another account
 * and recovered. Both are kept only while ops monitoring is on.
 */
export const ownEndpoints = [
  { key: 'groups', path: '/api/v1/admin/groups/all?include_inactive=true', note: 'Every group: rate multiplier, its own model prices, and its Model Routing (a model → the accounts used first)' },
  { key: 'channels', path: '/api/v1/admin/channels?page=…&page_size=1000', note: 'Channels: their groups and model prices' },
  { key: 'catalogue', path: '/api/v1/admin/channels/model-pricing?model=…', note: 'Catalogue price for each model without its own price (one read per model)' },
  { key: 'accounts', path: '/api/v1/admin/accounts?page=…&page_size=1000', note: 'Upstream accounts: base URL, model list, groups, priority and whether they can be scheduled (keys are never shown)' },
  { key: 'billingRates', path: '/api/v1/admin/accounts/upstream-billing-rates', note: 'For accounts on another Sub2API: the group their key bills to' },
  { key: 'compositeRoutes', path: '/api/v1/admin/groups/:id/composite-routes', note: 'Composite routes: which platform serves a model in a mixed group (one read per group)' },
  { key: 'usage', path: '/api/v1/admin/usage?start_date=…&end_date=…&page=…&page_size=1000&sort_by=created_at&sort_order=desc', note: 'The last 7 days of requests, newest first: group, account, tokens, charge, first-token time and duration' },
  { key: 'requestErrors', path: '/api/v1/admin/ops/request-errors?start_time=…&end_time=…&page=…', note: 'Failed requests your customers got: account, group, model, status and message (kept only while ops monitoring is on)' },
  { key: 'upstreamErrors', path: '/api/v1/admin/ops/upstream-errors?start_time=…&end_time=…&page=…', note: 'Failures at the providers, including those Sub2API retried on another account and recovered' },
  // Stage 3: single objects read just before and after each change, and what your Sub2API says about itself.
  { key: 'account', path: '/api/v1/admin/accounts/:id', note: 'One upstream account, read just before and after a change to it (keys are never shown)' },
  { key: 'group', path: '/api/v1/admin/groups/:id', note: 'One group with its Model Routing, read just before and after a change to it' },
  { key: 'accountSearch', path: '/api/v1/admin/accounts?search=…&page=1&page_size=50', note: 'Accounts whose name contains a text: finds an account a change made when its reply was lost' },
  { key: 'publicSettings', path: '/api/v1/settings/public', note: 'Your Sub2API’s version' },
  { key: 'me', path: '/api/v1/auth/me', note: 'Its run mode (standard or simple)' },
  { key: 'adminSettings', path: '/api/v1/admin/settings', note: 'Whether it ties each admin session to its IP and browser (only that field is kept)' },
] as const;

export type OwnPriceSource = 'group' | 'channel' | 'catalogue';
export type OwnGroupRaw = {
  id: string; name: string; description: string; platform: string; multiplier: number; status: string; exclusive: boolean; subscription: boolean;
  /** Sub2API's Model Routing: a model or `prefix*` → the account ids used first. Applies only while `modelRoutingEnabled`, in Claude groups. */
  modelRouting?: Record<string, string[]>;
  modelRoutingEnabled?: boolean;
  /** Composite routes: a model or `prefix*` → the platform that serves it in a mixed group. */
  composite?: Array<{ model: string; platform: string }>;
  /** `updated_at` as ISO time, when given. Every group write moves it. */
  updatedAt?: string | null;
  /** The reply had no `model_routing` key: Sub2API runs in simple mode, which drops routing (research A14). */
  routingMissing?: boolean;
};
export type OwnPrice = { groupId: string; group: string; model: string; billing: 'token' | 'per_request'; priceSource: OwnPriceSource; base: PriceComponents; credits: PriceComponents };
export type OwnAccountRaw = {
  id: string; name: string; platform: string; type: string; baseUrl: string | null; groupIds: string[]; status: string; costMultiplier: number | null; billingGroup: string | null;
  /** False: paused, Sub2API sends it nothing. Left out: true. */
  schedulable?: boolean;
  /** Lowest first. */
  priority?: number | null;
  /** `credentials.model_mapping`: requested model → the model sent upstream (a whitelisted model maps to itself). Empty: every model. */
  modelMapping?: Record<string, string>;
  /** Requests at once (`concurrency`); null when not given. */
  concurrency?: number | null;
  /** `load_factor`; null when not set (Sub2API then uses concurrency). */
  loadFactor?: number | null;
  /** `expires_at` (Unix seconds in Sub2API) as ISO time; null when it never expires. */
  expiresAt?: string | null;
  /** `auto_pause_on_expired` (Sub2API's default is on). */
  autoPauseOnExpired?: boolean;
  /** An OpenAI passthrough account without the model filter: Sub2API ignores its model list (account.go:973-992, 2205-2223). */
  ignoresModelList?: boolean;
  /** `extra.upstream_billing_probe_enabled`: Sub2API checks its key's provider group every 30 minutes. */
  billingProbe?: boolean;
  /** `extra.upstream_billing_group_sync_enabled`: Sub2API renames it after that group. */
  groupSync?: boolean;
  /**
   * `updated_at` as ISO time, when given. A new key or address moves it, but
   * so does use: Sub2API writes it with every batch of last-used times
   * (account_repo.go:1453-1470), so it moves every few minutes on a busy account.
   */
  updatedAt?: string;
};
export type OwnUsage = {
  id: string; at: string; groupId: string; accountId: string; model: string;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
  /** Balance dollars charged to your customer (`actual_cost`). */
  chargedCredits: number;
  stream?: boolean;
  /** Time to the first token, as your Sub2API saw it (`first_token_ms`). */
  firstTokenMs?: number;
  durationMs?: number;
};
/** A request that failed (`status_code`, `error_type`, `message`), with the request it belonged to when Sub2API says. */
export type OwnError = { id: string; at: string; groupId: string; accountId: string; model: string; status: number; type: string; message: string; durationMs?: number; requestId?: string };
export type OwnSnapshot = {
  groups: OwnGroupRaw[]; prices: OwnPrice[]; accounts: OwnAccountRaw[];
  /** Requests one by one: every request read (demo), or the newest half hour of the rolling store (live). */
  usage: OwnUsage[];
  /**
   * Live mode: the rolling store's 10-minute totals for the time before
   * `usage` begins (rollup.ts). The engines count both (`trafficOf`).
   */
  totals?: UsageTotal[];
  /** Failed requests your customers got (ops `request-errors`). */
  errors: OwnError[];
  /**
   * Failures at a provider that Sub2API retried on another account (ops
   * `upstream-errors`, less those your customers got). They count against the
   * account that failed, never as a failure a customer saw.
   */
  retried?: OwnError[];
  unpriced: Array<{ group: string; model: string }>;
  /** What the read could not take in full (set by the reader). */
  notes?: OwnReadNote[];
};

function data(raw: unknown): unknown {
  const envelope = record(raw);
  if (envelope.code !== undefined && Number(envelope.code) !== 0) throw new Error(text(envelope.message, 'Your Sub2API refused the request.'));
  return envelope.data !== undefined ? envelope.data : raw;
}
const items = (raw: unknown) => { const payload = data(raw); return Array.isArray(payload) ? payload : list(record(payload).items); };

/** One page of a list reply, with or without Sub2API's `{ code, data }` envelope. `total` and `pages` are null when the reply does not say. */
export function pageOf(raw: unknown): { items: unknown[]; total: number | null; pages: number | null } {
  const payload = data(raw);
  if (Array.isArray(payload)) return { items: payload, total: payload.length, pages: 1 };
  const page = record(payload);
  return { items: list(page.items), total: finite(page.total) ?? null, pages: finite(page.pages) ?? null };
}

/** An ISO time, or null when the value is not a time. */
function isoTime(value: unknown): string | null {
  const raw = typeof value === 'number' ? value : text(value);
  if (raw === '') return null;
  const time = new Date(raw).getTime();
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

type PricingEntry = Record<string, unknown>;

/** Sub2API's lookup: an exact model name first, then a `prefix*` wildcard. */
function findPricing(entries: PricingEntry[], model: string): PricingEntry | undefined {
  const names = (entry: PricingEntry) => list(entry.models).map(value => text(value));
  return entries.find(entry => names(entry).includes(model))
    ?? entries.find(entry => names(entry).some(name => name.endsWith('*') && model.startsWith(name.slice(0, -1))));
}

/** A `model_pricing` entry or catalogue reply (USD per token) as USD per 1M tokens. */
function perMillion(entry: PricingEntry): { billing: 'token' | 'per_request'; base: PriceComponents } | undefined {
  if (text(entry.billing_mode) === 'per_request') {
    const price = finite(entry.per_request_price);
    return price === undefined ? undefined : { billing: 'per_request', base: { perRequest: price } };
  }
  const read = (field: unknown) => { const value = finite(field); return value === undefined ? undefined : tidy(value * TOKENS_PER_PRICE_UNIT); };
  const base: PriceComponents = { input: read(entry.input_price), output: read(entry.output_price), cacheRead: read(entry.cache_read_price), cacheWrite: read(entry.cache_write_price) };
  if (base.input === undefined || base.output === undefined) return undefined;
  for (const key of Object.keys(base) as Array<keyof PriceComponents>) if (base[key] === undefined) delete base[key];
  return { billing: 'token', base };
}

/** A model a group's customers used, in traffic kept from earlier reads (live mode reads only what is new each time). */
export type UsedModel = { groupId: string; model: string };

/**
 * Every model each group sells, with where its price would come from: the
 * models it or its channel prices by name, and any model its customers used
 * (in this read's requests, or `earlier`).
 */
function soldModels(payloads: Record<string, unknown>, earlier: UsedModel[] = []) {
  const rawGroups = items(payloads.groups).map(record);
  const channels = items(payloads.channels).map(record).filter(channel => text(channel.status, 'active') === 'active');
  // Match the first active channel in source order, even when two share a group.
  const channelByGroup = new Map<string, (typeof channels)[number]>();
  for (const channel of channels) for (const group of list(channel.group_ids)) {
    const id = text(group);
    if (!channelByGroup.has(id)) channelByGroup.set(id, channel);
  }
  const used = new Map<string, Set<string>>();
  const recordModel = (groupId: string, model: string) => {
    let models = used.get(groupId);
    if (!models) {
      models = new Set();
      used.set(groupId, models);
    }
    models.add(model);
  };
  for (const item of items(payloads.usage)) {
    const row = record(item);
    recordModel(text(row.group_id), text(row.model, 'unknown'));
  }
  for (const item of earlier) recordModel(item.groupId, item.model);
  const named = (entries: PricingEntry[]) => entries.flatMap(entry => list(entry.models).map(value => text(value))).filter(name => name && !name.endsWith('*'));
  return rawGroups.map(raw => {
    const id = text(raw.id);
    const own = list(raw.model_pricing).map(record);
    const channel = channelByGroup.get(id);
    const viaChannel = list(channel?.model_pricing).map(record);
    // A group sells the models it or its channel prices by name, and any model its customers used.
    const models = [...new Set([...named(own), ...named(viaChannel), ...(used.get(id) ?? [])])];
    return { raw, id, own, viaChannel, models: models.map(model => {
      const groupEntry = findPricing(own, model);
      const channelEntry = groupEntry ? undefined : findPricing(viaChannel, model);
      return { model, groupEntry, channelEntry };
    }) };
  });
}

/** The models whose price only the catalogue can give: one catalogue read each. */
export function catalogueModels(payloads: Record<string, unknown>, earlier: UsedModel[] = []): string[] {
  const models = new Set<string>();
  for (const group of soldModels(payloads, earlier)) for (const item of group.models) if (!item.groupEntry && !item.channelEntry) models.add(item.model);
  return [...models];
}

/** A failed request as ops monitoring lists it. Field names are read loosely: the two ops lists are still to be checked on a live Sub2API. */
function failureOf(item: Record<string, unknown>): OwnError | null {
  const at = isoTime(item.created_at ?? item.timestamp ?? item.time);
  if (!at) return null;
  const requestId = text(item.request_id ?? item.client_request_id);
  const durationMs = finite(item.duration_ms ?? item.latency_ms);
  return {
    id: text(item.id), at, groupId: text(item.group_id), accountId: text(item.account_id), model: text(item.model ?? item.requested_model, 'unknown'),
    status: finite(item.status_code ?? item.upstream_status_code ?? item.http_status) ?? 0,
    type: text(item.error_type ?? item.category ?? item.type),
    message: errorText(text(item.message ?? item.error_message ?? item.upstream_error_message, 'Request failed')),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

/**
 * The provider-side failures your customers did not get: an upstream error is
 * left out when your customer got that same request's failure from that same
 * account (it is already counted there), and when it repeats one already kept.
 */
export function retriedOnly(requestErrors: OwnError[], upstreamErrors: OwnError[]): OwnError[] {
  const seen = new Set(requestErrors.filter(error => error.requestId).map(error => `${error.requestId}\u0000${error.accountId}`));
  const anyAccount = new Set(requestErrors.filter(error => error.requestId && !error.accountId).map(error => error.requestId!));
  const ids = new Set<string>();
  return upstreamErrors.filter(error => {
    if (error.id) { if (ids.has(error.id)) return false; ids.add(error.id); }
    if (!error.requestId) return true;
    return !seen.has(`${error.requestId}\u0000${error.accountId}`) && !anyAccount.has(error.requestId);
  });
}

/** The two failure lists of a read as they came, before any is left out: what your customers got, and every failure at a provider. */
export function ownFailures(payloads: Record<string, unknown>): { requestErrors: OwnError[]; upstreamErrors: OwnError[] } {
  const failures = (raw: unknown) => raw === undefined ? [] : items(raw).map(record).map(failureOf).filter((error): error is OwnError => error !== null);
  // `errors` is the name the request-errors list had before the two ops lists were read apart.
  return { requestErrors: failures(payloads.requestErrors ?? payloads.errors), upstreamErrors: failures(payloads.upstreamErrors) };
}

/**
 * The requests of a read (`payloads.usage`, Sub2API's `admin/usage` rows), one
 * each; a row without a readable `created_at` is left out. The signed-in read
 * (normalizeOwn) and the background reader (Stage 4) both use it, so the same
 * row gets the same id and fields whichever reads it.
 */
export function ownUsage(payloads: Record<string, unknown>): OwnUsage[] {
  return items(payloads.usage).map(record).flatMap(item => {
    const at = isoTime(item.created_at);
    if (!at) return [];
    return [{
      id: text(item.id), at, groupId: text(item.group_id), accountId: text(item.account_id), model: text(item.model, 'unknown'),
      inputTokens: finite(item.input_tokens) ?? 0, outputTokens: finite(item.output_tokens) ?? 0,
      cacheReadTokens: finite(item.cache_read_tokens) ?? 0, cacheWriteTokens: finite(item.cache_creation_tokens) ?? 0,
      chargedCredits: finite(item.actual_cost) ?? (finite(item.total_cost) ?? 0) * (finite(item.rate_multiplier) ?? 1),
      ...(typeof item.stream === 'boolean' ? { stream: item.stream } : {}),
      ...(finite(item.first_token_ms) !== undefined ? { firstTokenMs: finite(item.first_token_ms)! } : {}),
      ...(finite(item.duration_ms) !== undefined ? { durationMs: finite(item.duration_ms)! } : {}),
    }];
  });
}

/** Your Sub2API as read. `earlier`: models used in traffic kept from earlier reads, which their groups sell too. */
export function normalizeOwn(payloads: Record<string, unknown>, options: { earlier?: UsedModel[] } = {}): OwnSnapshot {
  const plan = soldModels(payloads, options.earlier);
  const composite = record(payloads.compositeRoutes);
  const groups: OwnGroupRaw[] = plan.map(({ raw: group, id }) => {
    let routes: unknown[] = [];
    try { routes = items(composite[id]); } catch { /* A group without composite routes. */ }
    return ownGroupOf(group, routes);
  });
  const catalogue = record(payloads.catalogue);
  const usage = ownUsage(payloads);
  const { requestErrors: errors, upstreamErrors } = ownFailures(payloads);
  const retried = retriedOnly(errors, upstreamErrors);

  const prices: OwnPrice[] = [];
  const unpriced: Array<{ group: string; model: string }> = [];
  for (const [index, group] of groups.entries()) {
    for (const { model, groupEntry, channelEntry } of plan[index]!.models) {
      const catalogueEntry = groupEntry || channelEntry ? undefined : record(data(catalogue[model] ?? {}));
      const resolved = groupEntry ? perMillion(groupEntry) : channelEntry ? perMillion(channelEntry) : catalogueEntry?.found === true ? perMillion(catalogueEntry) : undefined;
      if (!resolved) { unpriced.push({ group: group.name, model }); continue; }
      const credits: PriceComponents = {};
      for (const [key, value] of Object.entries(resolved.base) as Array<[keyof PriceComponents, number]>) credits[key] = tidy(value * group.multiplier);
      prices.push({ groupId: group.id, group: group.name, model, billing: resolved.billing, priceSource: groupEntry ? 'group' : channelEntry ? 'channel' : 'catalogue', base: resolved.base, credits });
    }
  }

  const billingGroups = new Map<string, string>();
  try {
    for (const item of items(payloads.billingRates).map(record)) {
      const name = text(item.group_name);
      if (name) billingGroups.set(text(item.account_id), name);
    }
  } catch { /* Not every Sub2API keeps billing snapshots. */ }
  const accounts: OwnAccountRaw[] = items(payloads.accounts).map(record).map(account => ownAccountOf(account, billingGroups.get(text(account.id)) ?? null));
  return { groups, prices, accounts, usage, errors, retried, unpriced };
}

/** Sub2API's `expires_at` (Unix seconds; 0 or missing: never) as ISO time, or null. */
function expiryOf(value: unknown): string | null {
  const seconds = finite(value);
  if (seconds !== undefined) return seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
  return typeof value === 'string' && value ? isoTime(value) : null;
}

/**
 * One group as Sub2API's admin API gives it (`GET admin/groups/all` items, or
 * `GET admin/groups/:id`'s data), with its composite routes when read.
 * `routingMissing` is set when the reply has the short simple-mode shape:
 * Sub2API in simple mode answers without `model_routing` and without
 * `rate_multiplier` (group_handler.go:138-166), while a standard reply always
 * has both keys (null or not). Both are required missing, so a hand-made
 * payload that only leaves out the routing is not taken for simple mode.
 */
export function ownGroupOf(group: Record<string, unknown>, compositeRoutes: unknown[] = []): OwnGroupRaw {
  const routing = record(group.model_routing);
  const updatedAt = isoTime(group.updated_at);
  return {
    id: text(group.id), name: text(group.name, 'default'), description: text(group.description), platform: text(group.platform, 'unknown'),
    multiplier: finite(group.rate_multiplier) ?? 1, status: text(group.status, 'active'), exclusive: group.is_exclusive === true,
    subscription: text(group.subscription_type) === 'subscription',
    modelRouting: Object.fromEntries(Object.entries(routing).map(([model, ids]) => [model, list(ids).map(value => text(value)).filter(Boolean)])),
    modelRoutingEnabled: group.model_routing_enabled === true,
    composite: compositeRoutes.map(record).map(route => ({ model: text(route.model ?? route.model_pattern ?? route.pattern), platform: text(route.platform ?? route.target_platform) })).filter(route => route.model),
    ...(updatedAt ? { updatedAt } : {}),
    ...(!('model_routing' in group) && !('rate_multiplier' in group) && text(group.id) ? { routingMissing: true } : {}),
  };
}

/**
 * One upstream account as Sub2API's admin API gives it (`GET admin/accounts`
 * items, or `GET admin/accounts/:id`'s data). Keys are never in it. The
 * Stage 3 fields are set only when the reply has them, so older replies read
 * as before.
 */
export function ownAccountOf(account: Record<string, unknown>, billingGroup: string | null = null): OwnAccountRaw {
  const credentials = record(account.credentials);
  const extra = record(account.extra);
  const groupIds = [...list(account.group_ids).map(id => text(id)), ...list(account.groups).map(group => text(record(group).id))].filter(Boolean);
  const mapping = Object.entries(record(credentials.model_mapping)).map(([from, to]) => [from, text(to, from)] as const).filter(([from]) => from);
  const platform = text(account.platform);
  // Sub2API: openai_passthrough wins over the older openai_oauth_passthrough; the model filter makes it honour its list again.
  const passthrough = typeof extra.openai_passthrough === 'boolean' ? extra.openai_passthrough : extra.openai_oauth_passthrough === true;
  const concurrency = finite(account.concurrency);
  const loadFactor = finite(account.load_factor);
  const expiresAt = expiryOf(account.expires_at);
  const updatedAt = isoTime(account.updated_at);
  return {
    id: text(account.id), name: text(account.name, `Account ${text(account.id)}`), platform, type: text(account.type, 'apikey'),
    baseUrl: text(credentials.base_url) || text(account.custom_base_url) || null, groupIds: [...new Set(groupIds)], status: text(account.status, 'active'),
    costMultiplier: finite(account.rate_multiplier) ?? null, billingGroup,
    schedulable: account.schedulable !== false, priority: finite(account.priority) ?? null, modelMapping: Object.fromEntries(mapping),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(loadFactor !== undefined ? { loadFactor } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(typeof account.auto_pause_on_expired === 'boolean' ? { autoPauseOnExpired: account.auto_pause_on_expired } : {}),
    ...(platform === 'openai' && passthrough && extra.openai_passthrough_model_filter !== true ? { ignoresModelList: true } : {}),
    ...(extra.upstream_billing_probe_enabled === true ? { billingProbe: true } : {}),
    ...(extra.upstream_billing_group_sync_enabled === true ? { groupSync: true } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

/** What your Sub2API says about itself (13.1): its version, run mode and session binding. Only these three fields are kept. */
export type OwnStatus = { version: string | null; runMode: 'standard' | 'simple' | null; sessionBinding: boolean | null };

/**
 * Your Sub2API's version (`GET settings/public` → `version`), run mode
 * (`GET auth/me` → `run_mode`) and session binding (`GET admin/settings` →
 * `session_binding_enabled`), from whichever of the three replies were read.
 */
export function ownStatusOf(replies: { publicSettings?: unknown; me?: unknown; adminSettings?: unknown }): OwnStatus {
  const field = (reply: unknown, name: string): unknown => {
    if (reply === undefined) return undefined;
    try { return record(data(reply))[name]; } catch { return undefined; }
  };
  const version = text(field(replies.publicSettings, 'version')).trim();
  const mode = text(field(replies.me, 'run_mode')).trim().toLowerCase();
  const binding = field(replies.adminSettings, 'session_binding_enabled');
  return {
    version: version || null,
    runMode: mode === 'simple' || mode === 'standard' ? mode : null,
    sessionBinding: typeof binding === 'boolean' ? binding : null,
  };
}

/** What one request costs at per-1M prices (or a per-call price); an unknown cache price counts at the input price. */
export function requestCost(usage: Pick<OwnUsage, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>, prices: PriceComponents): number | null {
  if (prices.perRequest !== undefined) return prices.perRequest;
  if (prices.input === undefined || prices.output === undefined) return null;
  return (usage.inputTokens * prices.input + usage.outputTokens * prices.output
    + usage.cacheReadTokens * (prices.cacheRead ?? prices.input) + usage.cacheWriteTokens * (prices.cacheWrite ?? prices.input)) / 1e6;
}
