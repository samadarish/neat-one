import type { DashboardSettings, GroupModelPrice, MarginGroup, MarginPcts, MarginReport, MarginRow, MarginSourceCost, OwnAccount, OwnGroup, PriceComponents, Realised } from '@kineticrouter/portal-contract/upstreams';
import { blended, guessVendor, matchCatalogModel, modelKey } from './catalog.js';
import { marginPct, revenuePerCredit, scalePrices } from './cost.js';
import { accountReal, blendPrices } from './keys.js';
import type { OwnSnapshot } from './own.js';
import { costOf, requestsOf, trafficOf } from './rollup.js';
import { accountServes, canSchedule, hostFirstText, routeGroup, routingFromSub2Api, ruleRouting, trustedWithChanges, type ManualRouting, type ProviderRef } from './routing.js';
import { tidy } from './units.js';

/**
 * Margins on your own Sub2API, per group and model.
 *
 * - Revenue: the balance dollars a customer is charged (base price × your group's
 *   multiplier) × what each balance dollar earned you ($15 for 200 credits = $0.075).
 * - Cost: what the providers serving that group charge for the model, in real USD
 *   after your top-ups, weighted by each one's share of the group's traffic.
 *   Who serves a model is what your Sub2API does: its Model Routing rule for
 *   the model when there is one (routing.ts `routingFromSub2Api`), else every
 *   account that can serve it, by traffic.
 * - Realised: your last days of requests, each priced at the provider and group
 *   whose account actually served it.
 * - Keys: where a provider's logs show several keys paying different prices
 *   (GroupModelPrice.byKey), an account matched to a key (OwnAccount.key)
 *   costs at its key's price, in realised cost, in a row's cost, and in the
 *   row's options and cheaper alternative, so a provider group is always
 *   priced the same way whether it serves the row or could.
 */
export type ProviderPrices = { upstreamId: string; prices: GroupModelPrice[] };

const COMPONENTS = ['input', 'output', 'cacheRead', 'cacheWrite', 'perRequest'] as const;

/** Provider and own model names meet on the catalog ID, or failing that on the normalised name. */
export function joinKey(model: string, mappings: Record<string, string>): string {
  return matchCatalogModel(model, mappings) ?? `raw:${modelKey(model)}`;
}

function weightedCost(sources: MarginSourceCost[]): PriceComponents | null {
  const cost: PriceComponents = {};
  for (const component of COMPONENTS) {
    let total = 0, weight = 0;
    for (const source of sources) {
      const value = source.real?.[component];
      if (value === undefined || source.share <= 0) continue;
      total += value * source.share; weight += source.share;
    }
    if (weight > 0) cost[component] = tidy(total / weight);
  }
  return Object.keys(cost).length ? cost : null;
}

/**
 * Whether a provider group's price gives what a row's cost is made of: a
 * per-call price for a per-call model, input and output prices (what
 * `blended` uses) for a token model. A price of the other kind leaves that
 * provider out of the row's cost, the same as no price.
 */
export function pricedFor(real: PriceComponents | null | undefined, billing: MarginRow['billing']): boolean {
  if (!real) return false;
  return billing === 'per_request' ? real.perRequest !== undefined : real.input !== undefined && real.output !== undefined;
}

/**
 * The providers serving a row whose cost for its model is not known yet (a
 * marketplace before any request, a price nobody listed, a price of the other
 * billing kind): the row's cost and margin leave them out. Named as the owner
 * reads them: the provider, with its group when the provider serves the row
 * through more than one group.
 */
export function unknownCostNames(row: Pick<MarginRow, 'sources' | 'billing'>): string[] {
  const serving = row.sources.filter(source => source.share > 0);
  const names = new Set<string>();
  for (const source of serving) {
    if (pricedFor(source.real, row.billing)) continue;
    const several = serving.filter(item => item.upstreamId === source.upstreamId).length > 1;
    names.add(several ? `${source.upstreamName} · ${source.group}` : source.upstreamName);
  }
  return [...names];
}

/**
 * What a row's cost leaves out: the providers whose cost is not known yet
 * (`unknownCostNames`) and the share of its traffic through accounts with no
 * known provider. While either is there the row's coverage is not 'full', and
 * its cost and margin are never shown as complete.
 */
export function unknownCostOf(row: Pick<MarginRow, 'sources' | 'billing' | 'unknownShare'>): { unknownCost: string[]; unknownShare: number } {
  return { unknownCost: unknownCostNames(row), unknownShare: row.unknownShare > 0 ? row.unknownShare : 0 };
}

function margins(revenue: PriceComponents, cost: PriceComponents | null, revenueBlended: number | null, costBlended: number | null): MarginPcts {
  return {
    input: marginPct(revenue.input, cost?.input), output: marginPct(revenue.output, cost?.output),
    cacheRead: marginPct(revenue.cacheRead, cost?.cacheRead), cacheWrite: marginPct(revenue.cacheWrite, cost?.cacheWrite),
    blended: revenue.perRequest !== undefined ? marginPct(revenue.perRequest, cost?.perRequest) : marginPct(revenueBlended, costBlended),
  };
}

const emptyRealised = (): Realised => ({ requests: 0, revenue: 0, cost: 0, profit: 0, marginPct: null, unknownCostRequests: 0, unknownCostRevenue: 0 });
function finish(realised: Realised): Realised {
  const knownRevenue = realised.revenue - realised.unknownCostRevenue;
  const profit = knownRevenue - realised.cost;
  return {
    ...realised, revenue: round2(realised.revenue), cost: round2(realised.cost), profit: round2(profit),
    unknownCostRevenue: round2(realised.unknownCostRevenue), marginPct: knownRevenue > 0 ? Math.round(profit / knownRevenue * 1000) / 10 : null,
  };
}
const round2 = (value: number) => Math.round(value * 10_000) / 10_000;

export function marginReport(input: {
  own: OwnSnapshot;
  accounts: OwnAccount[];
  providers: ProviderPrices[];
  refs: ProviderRef[];
  manual: Record<string, ManualRouting>;
  settings: DashboardSettings;
  names: Map<string, string>;
  now: Date;
  days: number;
}): MarginReport {
  const { own, accounts, providers, refs, manual, settings } = input;
  const mappings = settings.mappings;
  const perCredit = revenuePerCredit(settings.sell, settings.usdPerCny);
  const index = new Map<string, GroupModelPrice>();
  const byModel = new Map<string, GroupModelPrice[]>();
  for (const provider of providers) for (const price of provider.prices) {
    const key = joinKey(price.model, mappings);
    index.set(`${provider.upstreamId}\u0000${price.group}\u0000${key}`, price);
    const list = byModel.get(key) ?? [];
    list.push(price); byModel.set(key, list);
  }
  const priceAt = (upstreamId: string, group: string, key: string) => index.get(`${upstreamId}\u0000${group}\u0000${key}`);
  const accountsById = new Map(accounts.map(account => [account.id, account]));
  const since = input.now.getTime() - input.days * 86_400_000;
  // Requests one by one, or 10-minute totals (rollup.ts): every figure below is a sum, so both count the same.
  const usage = trafficOf(own).filter(item => Date.parse(item.at) >= since);
  const total = emptyRealised();
  const now = input.now.getTime();
  const routes = routingFromSub2Api(own.groups, accounts, own.prices);
  const groupNames = new Map(own.groups.map(group => [group.id, group.name]));

  const groups: MarginGroup[] = own.groups.map(group => {
    const routing = routeGroup(group, accounts, usage, refs, manual[group.id], undefined, { now });
    const sold = own.prices.filter(price => price.groupId === group.id);
    const groupUsage = usage.filter(entry => entry.groupId === group.id);
    const traffic = new Map<string, MarginRow['traffic']>();
    // Each model's requests by account, to weigh accounts that pay different key prices.
    const byAccount = new Map<string, Map<string, number>>();
    for (const item of groupUsage) {
      const sum = traffic.get(item.model) ?? { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      sum.requests += requestsOf(item); sum.inputTokens += item.inputTokens; sum.outputTokens += item.outputTokens; sum.cacheReadTokens += item.cacheReadTokens; sum.cacheWriteTokens += item.cacheWriteTokens;
      traffic.set(item.model, sum);
      const counts = byAccount.get(item.model) ?? new Map<string, number>();
      counts.set(item.accountId, (counts.get(item.accountId) ?? 0) + requestsOf(item));
      byAccount.set(item.model, counts);
    }
    /**
     * A provider group's cost for a model: its price, or, when its logs show
     * several keys priced differently, your accounts in this group that buy
     * from it, each at its key's price, weighted by its requests for the model
     * (equally when it has none).
     */
    const sourceReal = (found: GroupModelPrice | undefined, source: { upstreamId: string; group: string }, model: string) => {
      if (!found?.byKey?.length) return found?.real ?? null;
      const members = accounts.filter(account => account.groupIds.includes(group.id) && account.match.upstreamId === source.upstreamId && account.match.group === source.group);
      const counts = byAccount.get(model);
      const served = members.reduce((sum, account) => sum + (counts?.get(account.id) ?? 0), 0);
      return blendPrices(members.map(account => ({ real: accountReal(found, account.key?.key), weight: served ? counts?.get(account.id) ?? 0 : 1 }))) ?? found.real;
    };
    const ownGroup: OwnGroup = { ...group, modelCount: sold.length, routing };

    const rows: MarginRow[] = sold.map(price => {
      const key = joinKey(price.model, mappings);
      const credits = price.credits;
      const revenue = scalePrices(credits, perCredit)!;
      const route = routes[group.id]?.[price.model];
      const ruled = route?.mode === 'rule' ? route : null;
      const routingMode: MarginRow['routingMode'] = ruled ? 'model' : manual[group.id]?.length ? 'group' : 'auto';
      const modelRouting = ruled ? ruleRouting(ruled, accounts) : manual[group.id]?.length ? routing : routeGroup(group, accounts, usage, refs, undefined, price.model, { now });
      const sources: MarginSourceCost[] = modelRouting.sources.map(source => {
        const found = priceAt(source.upstreamId, source.group, key);
        // Under a Model Routing rule, a provider group with no share is a backup.
        const role = routingMode === 'model' && source.share <= 0 ? 'backup' as const : 'on' as const;
        return { upstreamId: source.upstreamId, upstreamName: source.upstreamName, group: source.group, share: source.share, role, model: found?.model ?? null, source: found?.source ?? null, real: sourceReal(found, source, price.model) };
      });
      const cost = weightedCost(sources);
      // Priced the way this model is sold, as unknownCostNames reads it, so coverage, cost and the names left out agree.
      const priced = sources.filter(source => pricedFor(source.real, price.billing) && source.share > 0);
      const coverage: MarginRow['coverage'] = !priced.length ? 'none' : priced.length === sources.filter(source => source.share > 0).length && modelRouting.unknownShare === 0 ? 'full' : 'partial';
      const revenueBlended = blended(revenue, settings.blend);
      const costBlended = blended(cost, settings.blend);
      // Every provider group that sells the model, at what your accounts in this group pay there: their keys' prices, as in `sources`.
      const offers = (byModel.get(key) ?? []).map(option => ({ ...option, real: sourceReal(option, option, price.model) }));
      let alternative: MarginRow['alternative'] = null;
      if (price.billing === 'token') {
        for (const option of offers) {
          // A provider group that said it does not serve the model is never the cheaper alternative.
          if (option.notServed) continue;
          const optionBlended = option.billing === 'token' ? blended(option.real, settings.blend) : null;
          if (optionBlended === null || (alternative && optionBlended >= alternative.realBlended)) continue;
          alternative = { upstreamId: option.upstreamId, upstreamName: input.names.get(option.upstreamId) ?? option.upstreamId, group: option.group, realBlended: optionBlended, marginPct: marginPct(revenueBlended, optionBlended) };
        }
        if (alternative && costBlended !== null && alternative.realBlended >= costBlended * 0.995) alternative = null;
      }
      return {
        groupId: group.id, model: price.model, vendor: guessVendor(price.model), catalogModelId: matchCatalogModel(price.model, mappings), billing: price.billing, priceSource: price.priceSource,
        credits, revenue, cost, coverage, sources, revenueBlended, costBlended, margin: margins(revenue, cost, revenueBlended, costBlended), alternative,
        routingMode, routingRule: route?.rule ?? null, composite: route?.composite ?? null, unknownShare: modelRouting.unknownShare,
        options: offers.map(option => {
          const realBlended = option.real ? (price.billing === 'per_request' ? option.real.perRequest ?? null : blended(option.real, settings.blend)) : null;
          const revenueFor = price.billing === 'per_request' ? revenue.perRequest ?? null : revenueBlended;
          // Your accounts in this group at that provider that Sub2API may send requests to: not paused or expired.
          const atProvider = accounts.filter(account => account.groupIds.includes(group.id) && account.match.upstreamId === option.upstreamId && canSchedule(account, now));
          // Those that could take this model's requests: the model in their list (or a list Sub2API ignores).
          const serving = atProvider.filter(account => accountServes(account, price.model));
          // Choosing a provider group whose accounts here leave the model out adds it to their lists, as the plan does (plan.ts Builder.members).
          const inGroup = atProvider.filter(account => account.match.group === option.group);
          const state = serving.some(account => account.match.group === option.group) ? 'yes' as const : inGroup.length ? 'add' as const : serving.length ? 'provider' as const : 'no' as const;
          // While one of those is matched only by its domain, the plan touches none of them and blocks with this reason (plan.ts Builder.trusted).
          const untrusted = inGroup.find(account => !trustedWithChanges(account));
          return {
            upstreamId: option.upstreamId, upstreamName: input.names.get(option.upstreamId) ?? option.upstreamId, group: option.group, source: option.source, real: option.real,
            realBlended, marginPct: marginPct(revenueFor, realBlended), account: state,
            ...(state === 'add' ? { addTo: inGroup.map(account => ({ id: account.id, name: account.name, sharedWith: account.groupIds.filter(id => id !== group.id).map(id => groupNames.get(id) ?? id) })) } : {}),
            ...(untrusted ? { hostFirst: hostFirstText(untrusted) } : {}),
            ...(option.notServed ? { notServed: option.notServed } : {}),
          };
        }).sort((left, right) => Number(Boolean(left.notServed)) - Number(Boolean(right.notServed)) || (left.realBlended ?? Infinity) - (right.realBlended ?? Infinity)),
        traffic: traffic.get(price.model) ?? { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    });

    const realised = emptyRealised();
    for (const item of groupUsage) {
      const earned = item.chargedCredits * perCredit;
      const requests = requestsOf(item);
      realised.requests += requests; realised.revenue += earned;
      const account = accountsById.get(item.accountId);
      let upstreamId = account?.match.upstreamId ?? null;
      let providerGroup = account?.match.group ?? null;
      // An account matched to a provider but not to a group takes the group set by hand for that provider.
      if (upstreamId && !providerGroup) providerGroup = manual[group.id]?.find(source => source.upstreamId === upstreamId)?.group ?? null;
      if (!upstreamId && manual[group.id]?.length === 1) { upstreamId = manual[group.id]![0]!.upstreamId; providerGroup = manual[group.id]![0]!.group; }
      const found = upstreamId && providerGroup ? priceAt(upstreamId, providerGroup, joinKey(item.model, mappings)) : undefined;
      // The account's own key, when it is matched to one at this provider, may pay its own price.
      const real = accountReal(found, account && account.match.upstreamId === upstreamId ? account.key?.key : null);
      const spent = real ? costOf(item, real) : null;
      if (spent === null) { realised.unknownCostRequests += requests; realised.unknownCostRevenue += earned; continue; }
      realised.cost += spent;
    }
    for (const key of ['requests', 'revenue', 'cost', 'unknownCostRequests', 'unknownCostRevenue'] as const) total[key] += realised[key];
    return { group: ownGroup, rows, realised: finish(realised) };
  });

  return {
    generatedAt: input.now.toISOString(), days: input.days, sell: settings.sell, revenuePerCredit: perCredit, blend: settings.blend,
    total: finish(total), groups,
    unmatchedAccounts: accounts.filter(account => account.status === 'active' && (!account.match.upstreamId || !account.match.group)),
  };
}
