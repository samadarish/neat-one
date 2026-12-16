import type { LogKey, PriceComponents, UsageLog, ProviderErrorLog } from '@kineticrouter/portal-contract/upstreams';
import { errorText } from './error-text.js';
import type { ListedPrice, ModelListing, NormalizedGroup, PlatformAdapter, UnpricedModel } from './adapter.js';
import { TOKENS_PER_PRICE_UNIT, finite, list, record, text, tidy } from './units.js';

/**
 * Sub2API (Wei-Shaw/sub2api), checked against v0.2.26. Replies are
 * `{ code: 0, message, data }`; pages are `{ items, total, page, page_size, pages }`.
 * Sign-in is `POST /api/v1/auth/login` with email and password, giving an
 * access/refresh token pair (refresh with `POST /api/v1/auth/refresh`). This is
 * the same flow the kineticRouter BFF already runs in packages/sub2api-client.
 */
export const sub2apiAdapter: PlatformAdapter = {
  platform: 'sub2api',
  endpoints: [
    { key: 'profile', path: '/api/v1/user/profile', note: 'Balance' },
    { key: 'groups', path: '/api/v1/groups/available', note: 'Groups and their rate multipliers' },
    // Sub2API translates group names by Accept-Language; its group check of a key answers with the untranslated name.
    { key: 'groupNames', path: '/api/v1/groups/available', note: 'The groups’ own names, untranslated: Sub2API’s check of a key’s group answers with these', optional: true, language: '' },
    { key: 'rates', path: '/api/v1/groups/rates', note: 'Multipliers set for you personally' },
    { key: 'plaza', path: '/api/v1/model-plaza', note: 'Per-token prices per group (404 when the model plaza is off)' },
    // Off unless the provider turns it on (an empty list then); older panels answer 404.
    { key: 'channels', path: '/api/v1/channels/available', note: 'The models each group serves, when the provider shows its channels', optional: true },
    { key: 'usage', path: '/api/v1/usage?page=1&page_size=500&sort_by=created_at&sort_order=desc', note: 'Your usage records, with a cost per component' },
    { key: 'errors', path: '/api/v1/usage/errors?page=1&page_size=100&sort_by=created_at&sort_order=desc', note: 'Your failed requests, with the error body the vendor sent', optional: true },
  ],
  normalize(payloads, upstreamId) {
    const groups = sub2apiGroups(payloads.groups, payloads.rates);
    const ownNames = sub2apiOwnNames(payloads.groupNames);
    const plaza = sub2apiPlaza(payloads.plaza, groups);
    // The channel list names models the plaza leaves out (or all of them, when the plaza is off): kept without a price.
    const pair = (item: { group: string; model: string }) => `${item.group}\u0000${item.model}`;
    const listed = new Set([...plaza.listed, ...plaza.unpricedModels].map(pair));
    return {
      groups: groups.map(({ id, ...group }) => {
        const ownName = ownNames.get(id);
        return ownName && ownName !== group.name ? { ...group, ownName } : group;
      }),
      listed: plaza.listed,
      unpricedModels: [...plaza.unpricedModels, ...sub2apiChannels(payloads.channels, groups).filter(item => !listed.has(pair(item)))],
      logs: sub2apiUsage(payloads.usage, upstreamId, groups),
      balanceRaw: finite(record(data(payloads.profile)).balance) ?? null,
      ...(payloads.errors !== undefined ? { errors: sub2apiErrors(payloads.errors, upstreamId) } : {}),
    };
  },
};


function data(raw: unknown): unknown {
  const envelope = record(raw);
  if (envelope.code !== undefined && Number(envelope.code) !== 0) throw new Error(text(envelope.message, 'The panel refused the request.'));
  return envelope.data !== undefined ? envelope.data : raw;
}

type Sub2ApiGroup = NormalizedGroup & { id: string };

/**
 * A group's or a model's type as Sub2API names it (`platform`: anthropic,
 * openai, gemini, antigravity, grok, kimi, …, composite; domain/constants.go
 * and domain/platforms.go), or '' when the panel does not say or says
 * something that is not a plain name.
 */
export function sub2apiType(value: unknown): string {
  const type = text(value).trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_.-]{0,39}$/.test(type) ? type : '';
}

/** Sub2API's type of a mixed group, whose models each go to a type of their own (domain/constants.go:43). */
export const SUB2API_MIXED_TYPE = 'composite';

/**
 * `groups/available`, with `groups/rates` (`{ "<group id>": 0.7 }`) overriding
 * a group's multiplier for you. Each group's type (`platform`) is kept as
 * `apiType`, and `claude_code_only` as `claudeCodeOnly`
 * (handler/dto/types.go:93-168, the same in v0.2.26 and v0.2.28); both are
 * left out when the panel does not send them.
 */
export function sub2apiGroups(raw: unknown, ratesRaw?: unknown): Sub2ApiGroup[] {
  let rates: Record<string, unknown> = {};
  try { rates = record(data(ratesRaw)); } catch { /* No personal rates. */ }
  return list(data(raw)).map(record).map(group => {
    const id = text(group.id);
    const personal = finite(rates[id]);
    const base = finite(group.rate_multiplier);
    const peak = group.peak_rate_enabled === true ? ` From ${text(group.peak_start)} to ${text(group.peak_end)} requests cost ×${text(group.peak_rate_multiplier)} on top.` : '';
    const apiType = sub2apiType(group.platform);
    return {
      id, name: text(group.name, 'default'),
      description: `${text(group.description)}${personal !== undefined && personal !== base ? ` Your personal rate ×${personal} replaces ×${base}.` : ''}${peak}`.trim(),
      multiplier: personal ?? base ?? null,
      source: 'api' as const,
      ...(apiType ? { apiType } : {}),
      ...(group.claude_code_only === true ? { claudeCodeOnly: true as const } : {}),
    };
  });
}

/**
 * `groups/available` read with no Accept-Language: each group's own name, by
 * group id. Sub2API gives a group's English translation (when it has one) to
 * readers who ask in English, as the sync's main read does
 * (handler/api_key_handler.go:337, domain/group_i18n.go:22-34); its group
 * check of a key answers with the own name (upstream_billing_probe.go:691-693).
 * Empty when the read is missing or failed.
 */
export function sub2apiOwnNames(raw: unknown): Map<string, string> {
  const names = new Map<string, string>();
  let rows: unknown[] = [];
  try { rows = list(data(raw)); } catch { return names; }
  for (const group of rows.map(record)) {
    const id = text(group.id), name = text(group.name);
    if (id && name) names.set(id, name);
  }
  return names;
}

/**
 * `model-plaza`: `{ groups: [{ name, rate_multiplier, user_rate_multiplier,
 * models: [{ name, pricing: { billing_mode, input_price, output_price,
 * cache_read_price, cache_write_price, per_request_price, intervals } }] }] }`.
 * Prices are USD per token before the multiplier. A 404 (model plaza off) leaves
 * every price to the logs.
 *
 * Each model also says how it is billed (`pricing.billing_mode`: token,
 * per_request, image, video) and, in a mixed group (`composite`), its own
 * type (`platform`; handler/model_plaza_handler.go:67-70,
 * service/model_plaza_service.go:174-196): kept as `billingMode` when not per
 * token, and as `apiType` in mixed groups only (ModelListing).
 */
export function sub2apiPlaza(raw: unknown, groups: NormalizedGroup[]): { listed: ListedPrice[]; unpricedModels: UnpricedModel[] } {
  const listed: ListedPrice[] = [];
  const unpricedModels: UnpricedModel[] = [];
  const multipliers = new Map(groups.map(group => [group.name, group.multiplier]));
  const types = new Map(groups.map(group => [group.name, group.apiType]));
  let plaza: unknown;
  try { plaza = data(raw); } catch { return { listed, unpricedModels }; }
  for (const value of list(record(plaza).groups)) {
    const group = record(value);
    const name = text(group.name);
    const multiplier = multipliers.get(name) ?? finite(group.user_rate_multiplier) ?? finite(group.rate_multiplier) ?? 1;
    const mixed = (types.get(name) || sub2apiType(group.platform)) === SUB2API_MIXED_TYPE;
    for (const modelValue of list(group.models)) {
      const model = record(modelValue);
      const pricing = record(model.pricing);
      const id = text(model.name);
      if (!id) continue;
      const mode = sub2apiType(pricing.billing_mode);
      // Only a concrete type says where the model goes: a mixed group's own word says nothing about it.
      const own = mixed ? sub2apiType(model.platform) : '';
      const apiType = own === SUB2API_MIXED_TYPE ? '' : own;
      const listing: ModelListing = { ...(apiType ? { apiType } : {}), ...(mode && mode !== 'token' ? { billingMode: mode } : {}) };
      if (pricing.billing_mode === 'per_request' && finite(pricing.per_request_price) !== undefined) {
        listed.push({ group: name, model: id, billing: 'per_request', listed: { perRequest: tidy(finite(pricing.per_request_price)! * multiplier) }, ...listing });
        continue;
      }
      const perToken = (field: unknown) => {
        const price = finite(field);
        return price === undefined ? undefined : tidy(price * TOKENS_PER_PRICE_UNIT * multiplier);
      };
      const prices: PriceComponents = { input: perToken(pricing.input_price), output: perToken(pricing.output_price), cacheRead: perToken(pricing.cache_read_price), cacheWrite: perToken(pricing.cache_write_price) };
      // Context-length tiers make one flat price wrong; the logs show what was really charged.
      const tiered = list(pricing.intervals).length > 0;
      if (tiered || pricing.billing_mode !== 'token' || prices.input === undefined || prices.output === undefined) { unpricedModels.push({ group: name, model: id, ...listing }); continue; }
      for (const key of Object.keys(prices) as Array<keyof PriceComponents>) if (prices[key] === undefined) delete prices[key];
      listed.push({ group: name, model: id, billing: 'token', listed: prices, ...listing });
    }
  }
  return { listed, unpricedModels };
}

/**
 * `channels/available` (handler/available_channel_handler.go): `[{ name,
 * platforms: [{ platform, groups: [{ id, name, … }], supported_models: [{
 * name, platform, pricing: { billing_mode, … } }] }] }]`, only the groups you
 * may use. The provider turns it on (off by default: an empty list); older
 * panels answer 404. Each section's models are served by each of its groups,
 * matched by id. Kept as models without a price: what a group charges is
 * the model plaza's or its logs' to say. A model billed per image, video or
 * call keeps that (`billingMode`), and in a mixed group its own type.
 */
export function sub2apiChannels(raw: unknown, groups: Array<NormalizedGroup & { id: string }>): UnpricedModel[] {
  const found: UnpricedModel[] = [];
  let rows: unknown[];
  try { rows = list(data(raw)); } catch { return found; }
  const byId = new Map(groups.map(group => [group.id, group]));
  const seen = new Set<string>();
  for (const channel of rows.map(record)) {
    for (const section of list(channel.platforms).map(record)) {
      const sectionType = sub2apiType(section.platform);
      for (const groupValue of list(section.groups).map(record)) {
        const group = byId.get(text(groupValue.id));
        if (!group) continue;
        const mixed = group.apiType === SUB2API_MIXED_TYPE;
        for (const model of list(section.supported_models).map(record)) {
          const id = text(model.name).trim();
          if (!id || id.length > 200 || seen.has(`${group.name}\u0000${id}`)) continue;
          seen.add(`${group.name}\u0000${id}`);
          const mode = sub2apiType(record(model.pricing).billing_mode);
          const own = mixed ? sub2apiType(model.platform) || sectionType : '';
          const apiType = own === SUB2API_MIXED_TYPE ? '' : own;
          found.push({ group: group.name, model: id, ...(apiType ? { apiType } : {}), ...(mode && mode !== 'token' ? { billingMode: mode } : {}) });
        }
      }
    }
  }
  return found;
}

/**
 * The key a record names: `api_key_id` (or the `api_key` object's id) and its
 * name (`api_key.name`, `api_key_name` or `key_name`). Never the key itself.
 */
function sub2apiKey(item: Record<string, unknown>): { key?: LogKey } {
  const apiKey = record(item.api_key);
  const number = finite(item.api_key_id ?? apiKey.id);
  const id = number !== undefined && number > 0 ? String(number) : '';
  const name = text(apiKey.name) || text(item.api_key_name) || text(item.key_name);
  return id || name ? { key: { ...(id ? { id } : {}), ...(name ? { name } : {}) } } : {};
}

/**
 * `usage`: one record per request. `input_cost` … `cache_read_cost` are before
 * the multiplier; `actual_cost` = `total_cost` × `rate_multiplier`, which already
 * includes your personal rate and any peak-hour factor. `billing_mode`
 * (token, per_request, image, video; dto/types.go:600-688) is kept as
 * `billingMode` when not per token, so a model the panel bills per image or
 * video is never sent a test request, even when its price list is off.
 * `inbound_endpoint` (the API path the request came in through, part of the
 * user's own usage rows: dto/types.go UsageLog) is kept as `endpoint`, which
 * says which format a group of an unknown type takes (test-api.ts).
 */
export function sub2apiUsage(raw: unknown, upstreamId: string, groups: Sub2ApiGroup[] = []): UsageLog[] {
  const names = new Map(groups.map(group => [group.id, group.name]));
  return list(record(data(raw)).items).map(record).map(item => {
    const group = record(item.group);
    const multiplier = finite(item.rate_multiplier);
    const actual = finite(item.actual_cost) ?? (finite(item.total_cost) ?? 0) * (multiplier ?? 1);
    const costs = { input: finite(item.input_cost), output: finite(item.output_cost), cacheRead: finite(item.cache_read_cost), cacheWrite: finite(item.cache_creation_cost) };
    const hasCosts = Object.values(costs).some(value => value !== undefined);
    const mode = sub2apiType(item.billing_mode);
    const endpoint = endpointOf(item.inbound_endpoint);
    return {
      id: `${upstreamId}:${text(item.id)}`, upstreamId,
      at: new Date(text(item.created_at)).toISOString(),
      group: text(group.name) || names.get(text(item.group_id)) || 'default', model: text(item.model, 'unknown'),
      inputTokens: finite(item.input_tokens) ?? 0, outputTokens: finite(item.output_tokens) ?? 0,
      cacheReadTokens: finite(item.cache_read_tokens) ?? 0, cacheWriteTokens: finite(item.cache_creation_tokens) ?? 0,
      chargedQuotaUsd: actual,
      ...(hasCosts && multiplier !== undefined ? { componentCosts: Object.fromEntries(Object.entries(costs).filter(([, value]) => value !== undefined)), multiplier } : {}),
      ...(mode && mode !== 'token' ? { billingMode: mode } : {}),
      ...(endpoint ? { endpoint } : {}),
      ...sub2apiKey(item),
    } satisfies UsageLog;
  });
}

/** An `inbound_endpoint` as a plain path (`/v1/messages`): no query, no trailing slash; anything else is dropped. */
function endpointOf(value: unknown): string | undefined {
  const path = text(value).split(/[?#]/)[0]!.trim().replace(/\/+$/, '');
  return /^\/[\w./-]{1,100}$/.test(path) ? path : undefined;
}

/** `/api/v1/usage/errors`: your failed requests on this panel, with `category` and a bounded excerpt of `error_body`. */
export function sub2apiErrors(raw: unknown, upstreamId: string): ProviderErrorLog[] {
  const payload = data(raw);
  const items = Array.isArray(payload) ? payload : list(record(payload).items);
  return items.map(record).map(item => ({
    id: `${upstreamId}:err:${text(item.id)}`, upstreamId, at: new Date(text(item.created_at)).toISOString(),
    group: text(item.group_name ?? record(item.group).name) || null, model: text(item.model, 'unknown'),
    status: finite(item.status_code) ?? 0, type: text(item.category), message: errorText(text(item.message, 'Request failed')),
    ...(text(item.error_body) ? { body: errorText(text(item.error_body), 'body') } : {}),
    ...sub2apiKey(item),
  }));
}
