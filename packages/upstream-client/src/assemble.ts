import { PRICE_WINDOW_MS, type GroupModelPrice, type PriceComponents, type UpstreamGroup, type UsageLog } from '@kineticrouter/portal-contract/upstreams';
import type { NormalizedSync } from './adapter.js';
import { catalogModel, guessVendor, matchCatalogModel } from './catalog.js';
import { realCost } from './cost.js';
import { checkListedPrice, deriveFromLogs, listingKey, priceWindow, type ListingStarts, type WindowInfo } from './derive.js';
import { isMarketplace, keyPrices, keySeries, labelSync, paidRequests, priceMove, sellerMultiplier } from './marketplace.js';

/** Whether a price gives a request's cost: a per-call price, or both input and output. */
const costKnown = (prices: PriceComponents) => prices.perRequest !== undefined || (prices.input !== undefined && prices.output !== undefined);

/**
 * Turns one sync into the dashboard's rows: every (group, model) the panel lists,
 * says is available, or shows in the logs.
 *
 * - Logs first count for the right group: one whose group is none of the
 *   panel's groups counts for your account's group (marketplace.ts
 *   `labelSync`), including logs kept from before that rule.
 * - A listed price wins, unless the panel's own logs, over the last 4 hours
 *   (derive.ts `priceWindow`), charge 2% or more away from it (either way):
 *   then costs use what the logs charge (`charged`: the average of what each
 *   request paid, see `checkListedPrice`), and `listed` stays the price list.
 *   When the logs cannot show the input or output price (a part the list
 *   shows as free), the cost is unknown (`real` null).
 * - A listed price no request has checked is `listedOnly`. On a marketplace
 *   panel (its logs carry seller multipliers) the list is a placeholder: one
 *   request that says what it paid replaces it, and with none the cost is
 *   unknown.
 * - `listings` (optional; the BFF builds it from its sync points, history.ts
 *   `listingStarts`): when each pair's current listed price began. Only the
 *   requests made while it was listed confirm or contradict it (derive.ts
 *   `sinceListing`), for the group's price and each key's; when that leaves
 *   requests out, the price says when the listing began (`listedChangedAt`),
 *   and with none left it is `listedOnly` again, costed at the new list. The
 *   seller multiplier, moves and the logs still see every request. Not on a
 *   marketplace, whose list is a placeholder. Left out: every request counts.
 * - Without a listed price, the price is worked out from that group's logs for
 *   that model (`deriveFromLogs`).
 * - Each price also gets the window it came from (`window`, `stale` when its
 *   newest request is more than 4 hours older than the sync), the seller
 *   multiplier on marketplace panels (`seller`, of the requests the price
 *   averaged), each key's price when the logs show several keys (`byKey`,
 *   by the same rules as the group's price: marketplace.ts `keyPrices`), and
 *   a 10% move of the 4-hour average (`move`, when the logs show one key;
 *   with several, each key's move is its own).
 */
export function assemble(input: {
  upstreamId: string;
  sync: NormalizedSync;
  usdPerRawUnit: number;
  mappings: Record<string, string>;
  observedAt: string;
  listings?: ListingStarts;
}): { groups: UpstreamGroup[]; prices: GroupModelPrice[]; logs: UsageLog[] } {
  const { upstreamId, usdPerRawUnit, mappings, observedAt } = input;
  const sync = labelSync(input.sync);
  const marketplace = isMarketplace(sync.logs);
  const observed = Date.parse(observedAt);
  const stamped = (window: WindowInfo | undefined) => window ? { window: { ...window, stale: observed - Date.parse(window.to) > PRICE_WINDOW_MS } } : {};
  const key = (group: string, model: string) => `${group}\u0000${model}`;
  const logsByKey = new Map<string, UsageLog[]>();
  for (const log of sync.logs) {
    const entry = logsByKey.get(key(log.group, log.model));
    if (entry) entry.push(log); else logsByKey.set(key(log.group, log.model), [log]);
  }
  const listed = new Map(sync.listed.map(price => [key(price.group, price.model), price]));
  const groupNames = new Set(sync.groups.map(group => group.name));
  const pairs = new Map<string, { group: string; model: string }>();
  const add = (group: string, model: string) => { if (groupNames.has(group)) pairs.set(key(group, model), { group, model }); };
  for (const price of sync.listed) add(price.group, price.model);
  for (const pair of sync.unpricedModels) add(pair.group, pair.model);
  for (const log of sync.logs) add(log.group, log.model);

  const usedFor = new Map<string, string>();
  const prices: GroupModelPrice[] = [];
  for (const { group, model } of pairs.values()) {
    const logs = logsByKey.get(key(group, model)) ?? [];
    const catalogModelId = matchCatalogModel(model, mappings);
    const base = { upstreamId, group, model, vendor: guessVendor(model), catalogModelId, observedAt };
    // What only the logs show: the seller multiplier (of the requests the price averaged), a move of the 4-hour average.
    const catalogInput = catalogModelId ? catalogModel(catalogModelId)?.official.input : undefined;
    const billed = logs.filter(log => log.chargedQuotaUsd > 0);
    const seller = billed.length ? sellerMultiplier(paidRequests(priceWindow(billed)), catalogInput) : undefined;
    // Each key's requests are a series of their own: the whole price moves only when there is one.
    const series = keySeries(billed);
    const move = series.size === 1 ? priceMove([...series.values()][0]!, catalogInput) : undefined;
    // When the current listed price began: requests from before it neither confirm nor contradict it.
    const listing = marketplace ? undefined : input.listings?.[listingKey(group, model)];
    /** The extras, with each key's price under the group's rules: `basis` is the group's price (raw), `checked` a listed price the 2% rule applies to. */
    const extras = (basis: PriceComponents | null, checked?: { billing: 'token' | 'per_request'; prices: PriceComponents }) => {
      const byKey = billed.length ? keyPrices(billed, { usdPerRawUnit, observedAt, catalogInput, basis, ...(checked ? { listed: checked, ...(listing ? { listing } : {}) } : {}) }) : undefined;
      return { ...(seller ? { seller } : {}), ...(byKey ? { byKey } : {}), ...(move ? { move } : {}) };
    };
    const published = listed.get(key(group, model));
    if (published) {
      const { logCheck, charged, window, listedChangedAt } = checkListedPrice({ billing: published.billing, prices: published.listed }, logs, { marketplace, ...(listing ? { listing } : {}) });
      for (const id of charged?.logIds ?? []) usedFor.set(id, `${group}/${model}`);
      const listedOnly = !logCheck && !charged;
      const real = charged ? (costKnown(charged.prices) ? realCost(charged.prices, usdPerRawUnit) : null)
        : listedOnly && marketplace ? null
        : realCost(published.listed, usdPerRawUnit);
      const basis = charged ? charged.prices : listedOnly && marketplace ? null : published.listed;
      prices.push({
        ...base, billing: published.billing, listed: published.listed, real, source: 'pricing_api',
        ...(logCheck ? { logCheck } : {}), ...(charged ? { charged } : {}), ...(listedOnly ? { listedOnly: true as const } : {}),
        ...(listedChangedAt ? { listedChangedAt } : {}),
        ...stamped(window), ...extras(basis, marketplace ? undefined : { billing: published.billing, prices: published.listed }),
      });
      continue;
    }
    const derived = deriveFromLogs(logs, sync.chargeStep ? { chargeStep: sync.chargeStep } : {});
    for (const id of derived.derivation.logIds) usedFor.set(id, `${group}/${model}`);
    prices.push({
      ...base, billing: derived.billing, listed: derived.listed, real: realCost(derived.listed, usdPerRawUnit),
      source: derived.listed ? 'usage_logs' : 'missing', derivation: derived.derivation, ...stamped(derived.window), ...extras(derived.listed),
    });
  }
  prices.sort((left, right) => left.group.localeCompare(right.group) || left.model.localeCompare(right.model));

  const groups: UpstreamGroup[] = sync.groups.map(group => ({
    upstreamId, ...group, modelCount: prices.filter(price => price.group === group.name).length,
  }));
  const logs = sync.logs
    .map(log => usedFor.has(log.id) ? { ...log, usedFor: usedFor.get(log.id)! } : log)
    .sort((left, right) => right.at.localeCompare(left.at));
  return { groups, prices, logs };
}
