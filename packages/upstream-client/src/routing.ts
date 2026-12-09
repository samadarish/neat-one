import type { OwnAccount, OwnGroup, RoutingSource } from '@kineticrouter/portal-contract/upstreams';
import type { OwnAccountRaw, OwnGroupRaw } from './own.js';
import { hostOf, originOf, registrableDomain } from './domains.js';
import { requestCount, requestsOf, type Traffic } from './rollup.js';

/**
 * What routing needs to know about each provider in the dashboard. routes:
 * its extra API addresses. aliases (Sub2API panels): a group's own name → the
 * name the sync lists, for groups the panel shows translated
 * (UpstreamGroup.ownName); Sub2API's group check answers with the own name.
 */
export type ProviderRef = { upstreamId: string; upstreamName: string; baseUrl: string; groups: string[]; routes?: string[]; aliases?: Record<string, string> };
export type ManualRouting = Array<{ upstreamId: string; group: string; share: number }>;
/** Account ID → the provider group you said it buys from. */
export type AccountGroups = Record<string, { upstreamId: string; group: string }>;

/**
 * What your Sub2API's group check answered for one account's key, as the BFF
 * keeps it: `POST admin/accounts/upstream-billing-probe/group-preview` with
 * the account's id, which makes Sub2API call the provider's
 * `/v1/sub2api/billing?include=group` with the account's own stored key.
 * Only Sub2API providers can answer it.
 */
export type GroupCheck = {
  accountId: string;
  /** The provider the account was matched to when it was asked. */
  upstreamId: string;
  /** found: the provider named a group; unsupported: it gave no group name; failed: no answer. */
  outcome: 'found' | 'unsupported' | 'failed';
  /** found: the group's name as the provider gave it. Else null. */
  group: string | null;
  /** unsupported or failed: why, in a few plain words from a fixed list (never the reply itself). */
  reason: string | null;
  /** When it was asked (ISO). */
  at: string;
  /** What would change the answer, as the account was when it was asked: its address, and Sub2API's `updated_at` (a new key moves it). */
  fingerprint: { baseUrl: string | null; updatedAt: string | null };
  /** failed (or no group name after a found one): answers like it in a row, for the back-off. */
  failures?: number;
  /**
   * unsupported or failed: the group an earlier check of this provider
   * found, and when. It is kept, and used, while later checks fail or give no
   * group name, so a blip at the provider never takes a known group away.
   */
  lastFound?: { group: string; at: string };
};

/** The group a stored check names: the one it found, else the one an earlier check found (`lastFound`). Null when none. */
export const checkedGroup = (check: GroupCheck): string | null => check.outcome === 'found' ? check.group : check.lastFound?.group ?? null;

/**
 * The group an account's key shows in its provider's own logs (keys.ts
 * `keyLogGroups`): the newest request's, and any others it showed. The group
 * may be one the provider's last sync does not list: matchAccount then uses none.
 */
export type KeyLogsGroup = { key: string; name: string | null; group: string; others: string[] };

/** What is known of one account's key besides Sub2API's billing snapshot: its group check, and its requests in the provider's logs. */
export type GroupEvidence = { check?: GroupCheck; keyLogs?: KeyLogsGroup };

/**
 * A stored group check still speaks for an account while it buys from the
 * same provider. Another of that provider's addresses (an address switch)
 * keeps the key, so the answer stands until the check is made again, which
 * the BFF does at once when the address changed.
 */
export const checkHolds = (check: GroupCheck, upstreamId: string) => check.upstreamId === upstreamId;

/**
 * Sub2API's per-group Model Routing (a model → the accounts to use first)
 * applies in Anthropic (Claude) groups only: Sub2API 0.2.26 sends OpenAI
 * groups through its OpenAI gateway, which never reads `model_routing`
 * (server/routes/gateway.go:212-259). That is what makes a backup possible:
 * the listed accounts are used first while they have room; the group's other
 * accounts that serve the model take the overflow and outages.
 */
export const supportsModelRouting = (platform: string) => platform === 'anthropic';

/** `name` is the model itself, or a `prefix*` pattern that covers it. */
const covers = (name: string, model: string) => name === model || (name.endsWith('*') && model.startsWith(name.slice(0, -1)));

/**
 * Whether an account's model list lets it serve a model: an empty list means
 * every model; otherwise the model is in it, or a `prefix*` entry covers it
 * (Sub2API account.go:932-945).
 */
export function servesModel(models: string[] | undefined, model: string): boolean {
  return !models?.length || models.some(name => covers(name, model));
}

/**
 * How an account's model list covers a model: `all` (the list is empty, so
 * every model), `exact` (the model is in it), `pattern` (only a `prefix*`
 * entry covers it, so taking the model out needs the pattern changed), or
 * `none`.
 */
export function modelCoverage(models: string[] | undefined, model: string): { by: 'all' | 'exact' | 'pattern' | 'none'; pattern: string | null } {
  if (!models?.length) return { by: 'all', pattern: null };
  if (models.includes(model)) return { by: 'exact', pattern: null };
  const pattern = models.find(name => name.endsWith('*') && covers(name, model));
  return pattern ? { by: 'pattern', pattern } : { by: 'none', pattern: null };
}

/** `https://api.lumenapi.example/v1` and `https://lumenapi.example` are the same provider. */
export function hostKey(url: string | null): string | null {
  if (!url) return null;
  try { return new URL(url).hostname.toLowerCase().replace(/^(api|www|gateway|relay)\./, ''); } catch { return null; }
}

/**
 * The provider an address belongs to:
 * 1. one of its listed addresses (panel address or an extra route), exactly;
 * 2. the same host once api., www., gateway. or relay. is dropped;
 * 3. the same domain (cdd.xxx.com is xxx.com's), when only one provider has it.
 * 2 and 3 mean the account uses an address the provider's route list does not have yet.
 */
export function providerForAddress(url: string | null, providers: ProviderRef[]): { provider: ProviderRef; via: 'address' | 'domain'; route: string | null } | null {
  const host = hostOf(url);
  if (!host) return null;
  const addresses = (provider: ProviderRef) => [provider.baseUrl, ...(provider.routes ?? [])];
  for (const provider of providers) {
    const route = addresses(provider).find(address => hostOf(address) === host);
    if (route) return { provider, via: 'address', route: originOf(route) };
  }
  const key = hostKey(url);
  const sameHost = providers.filter(provider => addresses(provider).some(address => hostKey(address) === key));
  if (sameHost.length === 1) return { provider: sameHost[0]!, via: 'domain', route: null };
  const domain = registrableDomain(host);
  const sameDomain = providers.filter(provider => addresses(provider).some(address => { const other = hostOf(address); return other !== null && registrableDomain(other) === domain; }));
  if (sameDomain.length === 1) return { provider: sameDomain[0]!, via: 'domain', route: null };
  return null;
}

/**
 * Which provider, and which of its groups, an upstream account on your Sub2API
 * buys from. The provider: any of its addresses, or its domain. The group,
 * from the strongest source down:
 * 1. the key's own answer: Sub2API's billing snapshot, else its group check
 *    (`evidence.check`, for the provider it was made for; while later checks
 *    fail, the group an earlier one found). When it and your choice
 *    disagree, it wins (it is what the key really bills to) and your choice
 *    is kept in `conflict`; when they agree, the group is yours
 *    (`manual`), so the account stays trusted with changes as a choice
 *    always made it;
 * 2. your choice;
 * 3. the group of the key's newest requests in the provider's logs
 *    (`evidence.keyLogs`); when it disagrees with your choice, your choice
 *    stays and `note` says so;
 * 4. the panel's only group.
 * Only a group the provider's last sync lists is ever used (a group check's
 * name may also be a listed group's own, untranslated name: `aliases`). A
 * group check that names another group leaves the group empty, whatever 3
 * and 4 say: the key may have moved to a group the sync has not seen yet.
 * Key logs whose newest request is in another group give no group either.
 */
export function matchAccount(account: OwnAccountRaw, providers: ProviderRef[], chosen?: AccountGroups[string], evidence: GroupEvidence = {}): OwnAccount['match'] {
  const none = { upstreamId: null, upstreamName: null, group: null, groupSource: null, via: null, route: null } as const;
  const host = hostOf(account.baseUrl);
  if (!host) return { ...none, reason: account.type === 'oauth' || account.type === 'setup-token' ? 'Signs in to the vendor directly (a subscription account), not through a provider' : 'The account has no base URL' };
  const found = providerForAddress(account.baseUrl, providers);
  if (!found) return { ...none, reason: `No provider in this dashboard uses ${host}` };
  const { provider } = found;
  const name = provider.upstreamName;
  const base = { upstreamId: provider.upstreamId, upstreamName: name, via: found.via, route: found.route };
  const listed = (group: string | null | undefined) => group && provider.groups.includes(group) ? group : null;
  const choice = chosen && chosen.upstreamId === provider.upstreamId ? listed(chosen.group) : null;
  const check = evidence.check && checkHolds(evidence.check, provider.upstreamId) ? evidence.check : undefined;
  const asked = check ? { check: { outcome: check.outcome, group: check.group, at: check.at, ...(check.lastFound ? { lastFound: check.lastFound } : {}) } } : {};
  const billing = listed(account.billingGroup);
  const named = check ? checkedGroup(check) : null;
  // The check's name, or the listed group it is the untranslated name of.
  const checked = listed(named) ?? (named && provider.aliases ? listed(provider.aliases[named]) : null);
  const untranslated = checked && named !== checked ? ` (its untranslated name is “${named}”)` : '';
  const earlier = !check || check.outcome === 'found' ? '' : check.outcome === 'failed' ? '. The latest check got no answer, so this is from an earlier one' : '. The latest check gave no group name, so this is from an earlier one';
  const own = billing ? { group: billing, groupSource: 'billing_snapshot' as const, says: `Sub2API’s billing snapshot says this key bills to ${billing}`, then: '', agrees: 'Sub2API’s billing snapshot agrees' }
    : checked ? { group: checked, groupSource: 'group_check' as const, says: `Sub2API asked ${name} with this account’s key: it is in ${checked}${untranslated}`, then: earlier, agrees: 'Sub2API’s check of its key agrees' }
      : null;
  if (own) {
    const { says, then, agrees, ...group } = own;
    if (choice === own.group) return { ...base, group: choice, groupSource: 'manual', ...asked, reason: `Group chosen by you; ${agrees}` };
    if (choice) return { ...base, ...group, ...asked, reason: `${says}, not ${choice} as you chose${then}`, conflict: { chosen: choice } };
    return { ...base, ...group, ...asked, reason: `${says}${then}` };
  }
  const maybe = 'it may be new, renamed or named differently there';
  const unlisted = named ? `Sub2API says this key is in “${named}”, which ${name}’s last sync doesn’t list (${maybe})` : null;
  const keyLogs = evidence.keyLogs;
  const keyName = keyLogs ? keyLogs.name ?? keyLogs.key : '';
  const fromLogs = keyLogs ? listed(keyLogs.group) : null;
  const logsUnlisted = keyLogs && !fromLogs ? `Its key ${keyName}’s newest requests are in “${keyLogs.group}”, which ${name}’s last sync doesn’t list (${maybe})` : null;
  if (choice) {
    const note = unlisted ? `${unlisted}. Your choice is used meanwhile.`
      : fromLogs && fromLogs !== choice ? `Its key ${keyName} is in ${fromLogs} in ${name}’s logs, not ${choice}. Check which is right.`
        : logsUnlisted ? `${logsUnlisted}. Your choice is used meanwhile.` : null;
    return { ...base, group: choice, groupSource: 'manual', ...asked, reason: 'Group chosen by you', ...(note ? { note } : {}) };
  }
  if (unlisted) return { ...base, group: null, groupSource: null, ...asked, reason: `${unlisted}. Sync ${name}, or choose the group.` };
  if (fromLogs && keyLogs) {
    const others = keyLogs.others.length ? `; its older requests also show ${keyLogs.others.join(', ')}` : '';
    return { ...base, group: fromLogs, groupSource: 'key_logs', ...asked, reason: `Its key ${keyName} is in ${fromLogs} in ${name}’s logs${others}` };
  }
  if (provider.groups.length === 1) return { ...base, group: provider.groups[0]!, groupSource: 'single_group', ...asked, reason: 'The panel has one group', ...(logsUnlisted ? { note: `${logsUnlisted}.` } : {}) };
  const choose = 'choose which group this account’s key is in';
  const why = check?.outcome === 'unsupported' ? (check.reason ? `Sub2API couldn’t ask ${name} which group this account’s key is in (${check.reason}). So ${choose}` : `Sub2API asked ${name} with this account’s key, but ${name} gave no group name. So ${choose}`)
    : check?.outcome === 'failed' ? `Sub2API couldn’t get an answer from ${name} with this account’s key${check.reason ? ` (${check.reason})` : ''}. It tries again later; meanwhile ${choose}`
      : `Matched ${name} by address. Sub2API never shows account keys, so ${choose}`;
  return { ...base, group: null, groupSource: null, ...asked, reason: why, ...(logsUnlisted ? { note: `${logsUnlisted}. Sync ${name}, or choose the group.` } : {}) };
}

/**
 * Every account matched (matchAccount), with its requests of the traffic
 * given. `evidence`: by account id, its group check and key logs.
 */
export function matchAccounts(accounts: OwnAccountRaw[], usage: Traffic[], providers: ProviderRef[], chosen: AccountGroups = {}, evidence: Record<string, GroupEvidence> = {}): OwnAccount[] {
  const requests = new Map<string, number>();
  for (const item of usage) requests.set(item.accountId, (requests.get(item.accountId) ?? 0) + requestsOf(item));
  return accounts.map(raw => {
    const { billingGroup: _billingGroup, modelMapping, schedulable, priority, updatedAt: _updatedAt, ...account } = raw;
    return {
      ...account, schedulable: schedulable !== false, priority: priority ?? null, models: Object.keys(modelMapping ?? {}),
      requests: requests.get(account.id) ?? 0, match: matchAccount(raw, providers, chosen[account.id], evidence[account.id]),
    };
  });
}

/**
 * An account Sub2API may send requests to: active, not paused, and not
 * expired. An `expires_at` at or before `now` with auto-pause on (Sub2API's
 * default) makes it unschedulable from that moment (account.go:195-201), which
 * is how a new account is made "expired from birth" until its set-up ends.
 */
export const canSchedule = (account: Pick<OwnAccount, 'status'> & { schedulable?: boolean; expiresAt?: string | null; autoPauseOnExpired?: boolean }, now: number = Date.now()) => {
  if (account.status !== 'active' || account.schedulable === false) return false;
  if (account.autoPauseOnExpired !== false && account.expiresAt) {
    const expires = Date.parse(account.expiresAt);
    if (Number.isFinite(expires) && expires <= now) return false;
  }
  return true;
};

/** A model list that serves a model, counting an account whose model list Sub2API ignores (OpenAI passthrough) as serving every model. */
export const accountServes = (account: { models?: string[]; ignoresModelList?: boolean }, model: string) => account.ignoresModelList === true || servesModel(account.models, model);

/**
 * An account a change may touch: matched to its provider by one of the
 * provider's listed addresses, by your choice of group, or made by this
 * dashboard. One matched only by the same domain is not, so the plan
 * (apps/bff plan.ts) blocks any change that would rely on it, and the
 * chooser (margins.ts ServeOption.hostFirst) says so before it is chosen.
 */
export const trustedWithChanges = (account: Pick<OwnAccount, 'match' | 'madeHere'>): boolean =>
  account.match.via === 'address' || account.match.groupSource === 'manual' || account.match.groupSource === 'created' || Boolean(account.madeHere);

/** Why a change cannot use an account matched only by its domain, and what to do: the plan's block and the chooser's reason, word for word. */
export const hostFirstText = (account: Pick<OwnAccount, 'name' | 'baseUrl' | 'match'>): string =>
  `Add ${hostOf(account.baseUrl) ?? 'its address'} to ${account.match.upstreamName ?? 'its provider'} first: ${account.name} is matched to it only by its domain.`;

const DAY = 86_400_000;
/** An account this dashboard made counts as new, with no traffic yet, for this long. */
export const NEW_ACCOUNT_DAYS = 7;

type Weighted = { upstreamId: string; upstreamName: string; group: string; weight: number; requests: number; accounts: string[] };

/**
 * The sources serving one of your groups, with each one's share of traffic.
 * Auto: the group's accounts that can be scheduled (and, with `model`, whose
 * model list serves it), weighted by the requests each handled. With no
 * traffic yet they share equally, among those Sub2API tries first (the lowest
 * priority value). An account made here in the last 7 days that has no
 * traffic yet takes an equal share of what is to come, since Sub2API spreads
 * requests evenly over accounts that are equally free. Manual: exactly as set.
 * `model` narrows auto shares to that model's own traffic, when it has any.
 */
export function routeGroup(group: OwnGroupRaw, accounts: OwnAccount[], usage: Traffic[], providers: ProviderRef[], manual?: ManualRouting, model?: string, options: { now?: number } = {}): OwnGroup['routing'] {
  if (manual?.length) {
    const total = manual.reduce((sum, source) => sum + source.share, 0) || 1;
    return {
      mode: 'manual', unknownShare: 0, detail: 'Set by hand',
      sources: manual.map(source => ({
        upstreamId: source.upstreamId, upstreamName: providers.find(provider => provider.upstreamId === source.upstreamId)?.upstreamName ?? source.upstreamId,
        group: source.group, share: round(source.share / total * 100), accounts: [], requests: 0,
      })),
    };
  }
  const members = accounts.filter(account => account.groupIds.includes(group.id) && canSchedule(account, options.now) && (!model || accountServes(account, model)));
  const groupUsage = usage.filter(item => item.groupId === group.id);
  const scoped = model ? groupUsage.filter(item => item.model === model) : [];
  const traffic = scoped.length ? scoped : groupUsage;
  const counts = new Map<string, number>();
  for (const item of traffic) counts.set(item.accountId, (counts.get(item.accountId) ?? 0) + requestsOf(item));
  const total = requestCount(traffic);
  const now = options.now;
  const fresh = new Set(now === undefined ? [] : members
    .filter(account => account.madeHere && !counts.has(account.id) && now - Date.parse(account.madeHere.at) < NEW_ACCOUNT_DAYS * DAY)
    .map(account => account.id));
  const first = Math.min(...members.map(account => account.priority ?? Infinity));
  const tried = (account: OwnAccount) => account.priority === null || account.priority === undefined || account.priority === first || !Number.isFinite(first);
  // With traffic, a new account gets 1/n of all of it and the others share the rest by their traffic.
  const freshWeight = total && fresh.size < members.length ? total / (members.length - fresh.size) : 1;
  const weight = (account: OwnAccount) => fresh.has(account.id) ? freshWeight : total ? counts.get(account.id) ?? 0 : tried(account) ? 1 : 0;
  const totalWeight = members.reduce((sum, account) => sum + weight(account), 0) || 1;
  const sources = new Map<string, Weighted>();
  let unknown = 0;
  for (const account of members) {
    const share = weight(account);
    if (!account.match.upstreamId || !account.match.group) { unknown += share; continue; }
    const key = `${account.match.upstreamId}\u0000${account.match.group}`;
    const entry = sources.get(key) ?? { upstreamId: account.match.upstreamId, upstreamName: account.match.upstreamName!, group: account.match.group, weight: 0, requests: 0, accounts: [] };
    entry.weight += share; entry.requests += counts.get(account.id) ?? 0; entry.accounts.push(account.name);
    sources.set(key, entry);
  }
  const list: RoutingSource[] = [...sources.values()]
    .map(({ weight: amount, ...source }) => ({ ...source, share: round(amount / totalWeight * 100), requests: total ? source.requests : 0 }))
    .filter(source => source.share > 0 || !total)
    .sort((left, right) => right.share - left.share);
  return {
    mode: 'auto', sources: list, unknownShare: round(unknown / totalWeight * 100),
    detail: members.length
      ? `From ${members.length} account${members.length === 1 ? '' : 's'}${total ? ` and ${total.toLocaleString('en-US')} request${total === 1 ? '' : 's'}${scoped.length ? ' of this model' : ''} in the last 7 days` : '; no traffic yet, so shared equally'}${fresh.size && total ? `; ${fresh.size === 1 ? 'a new account' : `${fresh.size} new accounts`} with no traffic yet counted at an equal share` : ''}`
      : 'No upstream accounts serve this group',
  };
}

/**
 * Who serves one model in one of your groups, as your Sub2API decides it.
 * - rule: the group's Model Routing lists accounts for this model, and at
 *   least one of them can serve it. Those are used first while they have
 *   room (`on`); every other account that can serve it is a backup: it takes
 *   the overflow when the listed ones are full, and their outages (Sub2API
 *   falls back to normal selection, gateway_scheduling.go:437-455, 514-519).
 * - sub2api: no rule (or the switch is off, or the group is not a Claude
 *   group, or no listed account can serve it). Sub2API picks among every
 *   account that can serve it, the lowest priority value first: those are
 *   `on`, accounts with a higher value are backups.
 * Accounts that are paused, expired, inactive, or whose model list leaves the
 * model out serve neither way.
 */
export type ModelRoute = {
  mode: 'rule' | 'sub2api';
  /** The Model Routing key that covers the model (routingRuleOf), when the switch is on. */
  rule: string | null;
  on: string[];
  backup: string[];
  /** The composite route that picks the platform for this model, as "pattern → platform". */
  composite: string | null;
  /** Two or more `prefix*` rules cover the model and none is exact: Sub2API picks one of them at random (Go map order). */
  ambiguous?: string[];
};

/**
 * The Model Routing key Sub2API applies to a model, from the group's map as
 * it stands (switch on or off), as group.go:245-280 looks it up:
 * - an exact key with a non-empty list wins (`exact`);
 * - an exact key with an empty list counts as absent (`emptyExact`: it should
 *   be deleted, never written);
 * - else the one `prefix*` key that covers it (`prefix`);
 * - two or more covering prefixes: Sub2API takes the first in Go map order,
 *   which is random (`ambiguous`, with `key` the longest, for costing only).
 */
export function routingRuleOf(group: Pick<OwnGroupRaw, 'modelRouting'>, model: string): { key: string | null; via: 'exact' | 'prefix' | 'ambiguous' | null; prefixes: string[]; emptyExact: boolean } {
  const routing = group.modelRouting ?? {};
  const exact = routing[model];
  const emptyExact = Array.isArray(exact) && exact.length === 0;
  const prefixes = Object.keys(routing).filter(key => key !== model && key.endsWith('*') && covers(key, model) && (routing[key]?.length ?? 0) > 0).sort((left, right) => right.length - left.length || left.localeCompare(right));
  if (exact?.length) return { key: model, via: 'exact', prefixes, emptyExact: false };
  if (prefixes.length === 1) return { key: prefixes[0]!, via: 'prefix', prefixes, emptyExact };
  if (prefixes.length > 1) return { key: prefixes[0]!, via: 'ambiguous', prefixes, emptyExact };
  return { key: null, via: null, prefixes, emptyExact };
}

/** The Model Routing key Sub2API applies to a model in a group (routingRuleOf), or null without one, with the switch off, or outside Claude groups. */
export function routingRuleFor(group: OwnGroupRaw, model: string): string | null {
  if (!group.modelRoutingEnabled || !supportsModelRouting(group.platform)) return null;
  return routingRuleOf(group, model).key;
}

/**
 * Per-model routing as your Sub2API has it, for every model each group sells
 * (`sold`, e.g. the snapshot's prices): your group id → model → ModelRoute.
 */
export function routingFromSub2Api(groups: OwnGroupRaw[], accounts: Array<Pick<OwnAccount, 'id' | 'groupIds' | 'status' | 'models'> & { schedulable?: boolean; priority?: number | null; expiresAt?: string | null; autoPauseOnExpired?: boolean; ignoresModelList?: boolean }>, sold: Array<{ groupId: string; model: string }>, now?: number): Record<string, Record<string, ModelRoute>> {
  const routes: Record<string, Record<string, ModelRoute>> = {};
  for (const group of groups) {
    const members = accounts.filter(account => account.groupIds.includes(group.id) && canSchedule(account, now));
    const byModel: Record<string, ModelRoute> = {};
    for (const { model } of sold.filter(item => item.groupId === group.id)) {
      const serving = members.filter(account => accountServes(account, model));
      const rule = routingRuleFor(group, model);
      const listed = rule ? group.modelRouting![rule]! : [];
      const routed = listed.filter(id => serving.some(account => account.id === id));
      const composite = group.composite?.find(route => covers(route.model, model));
      const ambiguous = rule ? routingRuleOf(group, model) : null;
      const shared = { rule, composite: composite ? `${composite.model} → ${composite.platform}` : null, ...(ambiguous?.via === 'ambiguous' ? { ambiguous: ambiguous.prefixes } : {}) };
      if (routed.length) {
        byModel[model] = { mode: 'rule', ...shared, on: [...new Set(routed)], backup: serving.filter(account => !routed.includes(account.id)).map(account => account.id) };
        continue;
      }
      const first = Math.min(...serving.map(account => account.priority ?? Infinity));
      const tried = (account: (typeof serving)[number]) => account.priority === null || account.priority === undefined || account.priority === first || !Number.isFinite(first);
      byModel[model] = { mode: 'sub2api', ...shared, on: serving.filter(tried).map(account => account.id), backup: serving.filter(account => !tried(account)).map(account => account.id) };
    }
    routes[group.id] = byModel;
  }
  return routes;
}

/**
 * The provider groups behind a rule, for costing: each provider group the
 * rule lists gets a share by its number of listed accounts (Sub2API spreads
 * requests over equally free accounts); routed accounts with no known
 * provider group make up `unknownShare`. Backups follow with share 0.
 */
export function ruleRouting(route: ModelRoute, accounts: OwnAccount[]): OwnGroup['routing'] {
  const byId = new Map(accounts.map(account => [account.id, account]));
  const sources = new Map<string, RoutingSource>();
  let unknown = 0;
  const add = (id: string, on: boolean) => {
    const account = byId.get(id);
    if (!account) return;
    if (!account.match.upstreamId || !account.match.group) { if (on) unknown += 1; return; }
    const key = `${account.match.upstreamId}\u0000${account.match.group}`;
    const entry = sources.get(key) ?? { upstreamId: account.match.upstreamId, upstreamName: account.match.upstreamName ?? account.match.upstreamId, group: account.match.group, share: 0, accounts: [], requests: 0 };
    if (on) entry.share += 1;
    entry.accounts.push(account.name);
    sources.set(key, entry);
  };
  for (const id of route.on) add(id, true);
  for (const id of route.backup) add(id, false);
  const total = route.on.length || 1;
  return {
    mode: 'manual', unknownShare: round(unknown / total * 100),
    detail: `Sub2API’s Model Routing${route.rule ? ` (${route.rule})` : ''}`,
    sources: [...sources.values()].map(source => ({ ...source, share: round(source.share / total * 100) })),
  };
}

const round = (value: number) => Math.round(value * 10) / 10;
