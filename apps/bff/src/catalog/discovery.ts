import { createHash } from 'node:crypto';
import { isChatModel, playgroundModelSchema, type CatalogSnapshot, type ReviewedModel } from '@kineticrouter/portal-contract';
import { arrayValue, asRecord, isRecord, priceProduct, stringValue } from '@kineticrouter/sub2api-client';
import { ownAccountOf, type OwnAccountRaw } from '@kineticrouter/upstream-client';
import { ownPath } from '../upstreams/own-gateway.js';
import { quote, rows, verifyPrice, type Row } from './prices.js';
import { CatalogError } from './store.js';

export type Read = (path: string) => Promise<unknown>;
type Group = CatalogSnapshot['groups'][number];
const idOf = (row: Row) => stringValue(row.id);
const modelId = (value: unknown) => typeof value === 'string' && playgroundModelSchema.safeParse(value).success
  && value.trim() === value && !value.includes('*') ? value : '';
const validId = (value: string) => /^[1-9]\d*$/.test(value);
const matches = (pattern: string, id: string) => pattern.endsWith('*') ? id.startsWith(pattern.slice(0, -1)) : pattern === id;
const allowedBy = (pattern: string, id: string) => {
  const parts = pattern.toLowerCase().split('*');
  const lower = id.toLowerCase();
  if (parts.length === 1) return lower === parts[0];
  let index = 0;
  for (const [i, part] of parts.entries()) {
    const at = lower.indexOf(part, index);
    if (at < 0 || (!i && at !== 0)) return false;
    index = at + part.length;
  }
  return lower.endsWith(parts.at(-1)!);
};
const names = (entry: Row) => arrayValue(entry.models).map(stringValue);
function matchPrice(cards: Row[], id: string) {
  const key = id.toLowerCase();
  return cards.find(card => names(card).some(name => name.toLowerCase() === key))
    ?? cards.find(card => names(card).some(name => matches(name.toLowerCase(), key)));
}
function mapping(map: Row, id: string, channel = false) {
  const normalize = (s: string) => channel ? s.toLowerCase() : s;
  const entries = Object.entries(map);
  const value = Object.hasOwn(map, id) ? map[id] : entries.find(([pattern]) => normalize(pattern) === normalize(id))?.[1]
    ?? entries.find(([pattern]) => matches(normalize(pattern), normalize(id)))?.[1];
  return modelId(value) || id;
}
async function batch<T>(items: T[], task: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(5, items.length) }, async () => {
    while (next < items.length) await task(items[next++]!);
  }));
}
function list(raw: unknown): Row[] {
  if (!Array.isArray(raw) || !raw.every(isRecord)) throw new CatalogError('Sub2API returned an incomplete list. The published catalog was kept.');
  return raw;
}
async function pages(read: Read, kind: 'accounts' | 'channels') {
  const result: Row[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= 100; page++) {
    const raw = await read(ownPath(kind, { page, pageSize: 100 }));
    const data = asRecord(raw);
    const part = list(Array.isArray(raw) ? raw : data.items);
    for (const row of part) {
      if (!validId(idOf(row)) || seen.has(idOf(row))) throw new CatalogError('Sub2API returned an inconsistent page. Check again.');
      seen.add(idOf(row));
      result.push(row);
    }
    if (Array.isArray(raw) || (data.total != null ? result.length === Number(data.total) : data.pages != null ? page >= Number(data.pages) : part.length < 100)) return result;
    if (!part.length) break;
  }
  throw new CatalogError('Could not load all model configuration pages. The published catalog was kept.');
}
const byPlatform = (account: OwnAccountRaw, platform: string) => account.platform === platform
  || (account.platform === 'antigravity' && ['gemini', 'anthropic'].includes(platform));
const unrestricted = (account: OwnAccountRaw) => account.ignoresModelList || !Object.keys(account.modelMapping ?? {}).length;
const supports = (account: OwnAccountRaw, id: string) => unrestricted(account) || Object.keys(account.modelMapping ?? {}).some(pattern => matches(pattern, id));
const signature = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export async function discover(read: Read, previous: CatalogSnapshot) {
  const warnings: string[] = [];
  let missingPlaza = false;
  const [raw, channels, accountsRaw, plaza, recent] = await Promise.all([
    read(ownPath('groups')).then(list), pages(read, 'channels'), pages(read, 'accounts'),
    read('model-plaza').then(result => list(asRecord(result).groups)).catch(() => {
      missingPlaza = true;
      warnings.push('Model Plaza unavailable. Only prices reported by the admin APIs can be checked.');
      return [] as Row[];
    }),
    read(ownPath('usage', { page: 1, pageSize: 500, since: Date.now() - 86_400_000 })).then(raw => list(Array.isArray(raw) ? raw : asRecord(raw).items))
      .catch(() => { warnings.push('Recent usage could not be checked.'); return [] as Row[]; }),
  ]);
  const groups = raw.filter(g => g.status === 'active');
  if (raw.some(g => !validId(idOf(g)) || !g.status) || new Set(raw.map(idOf)).size !== raw.length) throw new CatalogError('Incomplete group information. Check admin access.');
  const accounts = accountsRaw.map(a => ownAccountOf(a)).filter(a => a.status === 'active' && a.schedulable !== false &&
    (a.autoPauseOnExpired === false || !a.expiresAt || Date.parse(a.expiresAt) > Date.now()));
  const routes = new Map<string, Row[]>();
  const defaults = new Map<string, string[]>();
  await batch(groups, async group => {
    const groupId = idOf(group);
    if (group.platform === 'composite') {
      const result = await read(ownPath('compositeRoutes', { groupId }));
      routes.set(groupId, list(result).filter(route => route.enabled !== false));
    }
    // An unrestricted account has no finite mapping. Ask Sub2API for its listing candidates.
    if (accounts.some(a => a.groupIds.includes(groupId) && unrestricted(a))) {
      const result = asRecord(await read('admin/groups/' + groupId + '/model-allowlist-candidates'));
      if (!Array.isArray(result.models)) throw new CatalogError('Model discovery failed for an unrestricted group.');
      defaults.set(groupId, result.models.map(modelId).filter(Boolean));
    }
  });
  const planned: Group[] = [];
  const catalog = new Map<string, Row>();
  const resolve: Array<() => void> = [];
  for (const group of groups) {
    const gid = idOf(group);
    const multiplier = priceProduct(group.rate_multiplier);
    if (!multiplier || !group.platform || !group.name) throw new CatalogError('A group is missing its platform, name or multiplier.');
    const serving = accounts.filter(a => a.groupIds.includes(gid));
    const channel = channels.find(channel => channel.status === 'active' && arrayValue(channel.group_ids).map(String).includes(gid)) ?? {};
    const offers = rows(plaza.find(g => idOf(g) === gid)?.models);
    const own = rows(group.model_pricing), via = rows(channel.model_pricing);
    const rules = routes.get(gid) ?? [];
    const allow = asRecord(group.model_allowlist);
    const mappings = asRecord(channel.model_mapping);
    const platform = stringValue(group.platform);
    const result: Group = {
      id: gid, name: stringValue(group.name), platform, multiplier,
      public: group.is_exclusive === false && group.subscription_type === 'standard',
      imageRate: group.image_rate_independent === true ? priceProduct(group.image_rate_multiplier) : undefined,
      videoRate: group.video_rate_independent === true ? priceProduct(group.video_rate_multiplier) : undefined,
      configDigest: signature([own, via, mappings, channel.billing_model_source, channel.restrict_models, allow, group.long_context_pricing_enabled,
        group.peak_rate_enabled, group.peak_start, group.peak_end, group.peak_rate_multiplier, group.image_rate_multiplier, group.video_rate_multiplier]),
      models: [],
    };
    planned.push(result);
    const mixed = platform === 'composite' || platform === 'antigravity';
    const platforms = mixed ? new Set([...serving.map(a => a.platform), ...Object.keys(mappings), ...via.map(c => stringValue(c.platform)),
      ...offers.map(o => stringValue(o.platform)), ...rules.map(r => stringValue(r.target_platform))].filter(Boolean)) : new Set([platform]);
    for (const target of platforms) {
      const pool = serving.filter(a => byPlatform(a, target));
      const cards = via.filter(c => !c.platform || c.platform === target);
      const map = asRecord(mappings[target]);
      const ids = new Set([
        ...pool.flatMap(a => a.ignoresModelList ? [] : Object.keys(a.modelMapping ?? {})),
        ...Object.keys(map), ...cards.flatMap(names), ...own.filter(c => !mixed || !c.platform || c.platform === target).flatMap(names),
        ...offers.filter(o => o.platform === target).map(o => o.name),
        ...rules.filter(r => r.target_platform === target && r.match_type !== 'prefix').map(r => r.public_model),
        ...(mixed ? [] : defaults.get(gid) ?? []), ...(allow.enabled ? arrayValue(allow.models) : []),
      ].map(modelId).filter(Boolean));
      for (const id of [...ids].sort()) {
        const route = rules.find(r => r.public_model === id) ?? rules.find(r => r.match_type === 'prefix' && id.startsWith(String(r.public_model).replace(/\*$/, '')));
        if (route && route.target_platform !== target) continue;
        const requestModel = modelId(route?.upstream_model) || id;
        const mapped = mapping(map, requestModel, true);
        const possible = pool.filter(a => supports(a, mapped));
        const accountModels = new Set(possible.map(a => a.ignoresModelList ? mapped : mapping(a.modelMapping ?? {}, mapped)));
        const requested = channel.billing_model_source === 'requested';
        const upstream = channel.billing_model_source === 'upstream';
        const ambiguous = (upstream && accountModels.size > 1) || channel.billing_model_source === 'response_model';
        const billId = requested ? id : upstream && accountModels.size === 1 ? [...accountModels][0]! : mapped;
        const groupPrice = matchPrice(own, billId);
        const channelPrice = matchPrice(cards, billId);
        const item = offers.find(o => o.name === id && o.platform === target) ?? {};
        const ready = possible.length > 0 && (!allow.enabled || arrayValue(allow.models).some(pattern => allowedBy(stringValue(pattern), id))) &&
          (channel.restrict_models !== true || !!channelPrice);
        if (!ready && !groupPrice && !channelPrice && !item.name && !Object.hasOwn(map, id)) continue;
        const resolved = billId === id && !ambiguous && asRecord(item.pricing).billing_mode ? item : {};
        const entry = groupPrice ?? channelPrice ?? {};
        if (!ambiguous && !resolved.pricing && (!entry.billing_mode || entry.billing_mode === 'token')) catalog.set(billId, {});
        resolve.push(() => {
          const base = catalog.get(billId) ?? {};
          const source = groupPrice ? 'group' : channelPrice ? 'channel' : resolved.pricing ? 'plaza' : base.found ? 'catalogue' : 'unknown';
          const prices = quote(group, entry, base, resolved, source);
          if (ambiguous) { prices.tiers = []; prices.conditions.push('Price depends on the routed model'); }
          const chat = isChatModel(id, prices.mode) && group.claude_code_only !== true && target !== 'typesafe';
          const offer = { id, platform: target, chat, ready, ...prices };
          const logs = recent.filter(log => String(log.group_id) === gid && (log.requested_model || log.model) === id);
          const model: ReviewedModel = { ...offer, source, check: verifyPrice(offer, logs) };
          result.models.push(model);
        });
      }
    }
  }
  await batch([...catalog.keys()], async model => {
    const base = asRecord(await read(ownPath('catalogue', { model })));
    if (typeof base.found !== 'boolean') throw new CatalogError('Could not read a default model price.');
    catalog.set(model, base.found ? base : {});
  });
  for (const finish of resolve) finish();
  // Plaza is optional. A transient outage must not strip published models or context tiers.
  if (missingPlaza) {
    for (const before of previous.groups) {
      const group = planned.find(g => g.id === before.id);
      if (!group) continue;
      for (const offer of before.models) {
        if (!offer.ready || (offer.source !== 'plaza' && offer.tiers.length < 2)) continue;
        const next = group.models.find(m => m.id === offer.id && m.platform === offer.platform);
        if (!next || next.tiers.length < offer.tiers.length) throw new CatalogError('Sub2API returned an incomplete list. The published catalog was kept.');
      }
    }
  }
  for (const group of planned) group.models.sort((a, b) => a.id.localeCompare(b.id) || a.platform.localeCompare(b.platform));
  planned.sort((a, b) => a.name.localeCompare(b.name));
  const snapshot: CatalogSnapshot = { revision: previous.revision, publishedAt: previous.publishedAt, groups: planned };
  return { snapshot, warnings };
}
