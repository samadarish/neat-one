import { catalogIdentity } from '@kineticrouter/platform-config/models';
import { compareDisplay, publishedCatalogSchema, type DisplayEntry, type CatalogGroup, type CatalogTier, type PublishedOffer, type PublishedCatalog } from '@kineticrouter/portal-contract';

export type GroupOffer = { group: Pick<CatalogGroup, 'id' | 'name'>; model: PublishedOffer };
export type ListedModel = ReturnType<typeof catalogIdentity> & Partial<DisplayEntry> & { offers: GroupOffer[] };
export type CatalogSort = 'recommended' | 'newest' | 'name' | 'input' | 'output' | 'cacheRead' | 'perRequest' | 'multiplier' | 'context';
export type Capability = 'chat' | 'vision' | 'cache' | 'image' | 'video';
export type CatalogFilters = { provider: string; group: string; billing: string; search: string; capabilities: Capability[] };
export type RateChoice = GroupOffer & { tier?: CatalogTier };

/** Exact request IDs are distinct even if their display names coincide. */
export function listModels(data: PublishedCatalog): ListedModel[] {
  const display = new Map(data.display?.map(entry => [entry.id, entry]));
  const byId = new Map<string, ListedModel>();
  for (const group of data.groups) for (const model of group.models) {
    const id = model.id;
    const prior = byId.get(id);
    if (prior) { prior.offers.push({ group, model }); continue; }
    byId.set(id, { ...catalogIdentity(id, model.platform), ...display.get(id), offers: [{ group, model }] });
  }
  return [...byId.values()].sort(byName);
}

const byName = (a: ListedModel, b: ListedModel) => compareDisplay(a, b, 'name');

export function homepageModels(models: ListedModel[]) {
  return models.filter(item => item.offers.some(o => o.model.tiers.length))
    .sort((a, b) => compareDisplay(a, b, 'recommended')).slice(0, 4);
}

// The homepage highlights models that have an eligible priced offer.
export function homepageRate(item: ListedModel) {
  return startingRate({ ...item, offers: item.offers.filter(offer => offer.model.tiers.length) });
}

export function supports(offer: PublishedOffer, capability: Capability) {
  if (capability === 'chat') return offer.chat;
  if (capability === 'vision') return offer.vision === true;
  if (capability === 'cache') return offer.tiers.some(tier =>
    Object.keys(tier.rates).some(key => key.startsWith('cache')));
  return offer.mode === capability;
}

function cost(choice: RateChoice, sort: CatalogSort) {
  if (sort === 'multiplier') return Number(choice.model.appliedMultiplier ?? Infinity);
  const component = sort === 'input' || sort === 'output' || sort === 'cacheRead' || sort === 'perRequest'
    ? sort : choice.model.mode === 'token' ? 'input' : 'perRequest';
  return Number(choice.tier?.rates[component] ?? Infinity);
}

// Compare like units only. Each choice supplies every displayed component, its group and its factor.
export function startingRate(item: ListedModel, sort: CatalogSort = 'name'): RateChoice {
  const modes: PublishedOffer['mode'][] = sort === 'perRequest' ? ['per_request', 'image', 'video', 'token'] :
    ['token', 'per_request', 'image', 'video'];
  const mode = modes.find(m => item.offers.some(o => o.model.mode === m));
  const options = item.offers.filter(o => sort === 'multiplier' || o.model.mode === mode)
    .flatMap<RateChoice>(offer => offer.model.tiers.length ? offer.model.tiers.map(tier => ({ ...offer, tier })) : [offer]);
  return options.sort((a, b) => cost(a, sort) - cost(b, sort) || (a.model.mode === b.model.mode ? cost(a, 'name') - cost(b, 'name') : 0))[0]!;
}

export function filterModels(models: ListedModel[], filters: CatalogFilters, sort: CatalogSort) {
  const term = filters.search.trim().toLowerCase();
  const matches = models.flatMap(item => {
    if (filters.provider && item.provider !== filters.provider) return [];
    if (![item.name, item.id, item.provider].some(value => value.toLowerCase().includes(term))) return [];
    const offers = item.offers.filter(({ group, model }) =>
      (!filters.group || group.id === filters.group) && (!filters.billing || model.mode === filters.billing) &&
      filters.capabilities.every(cap => supports(model, cap)));
    if (!offers.length) return [];
    const model = { ...item, offers };
    const start = startingRate(model, sort);
    const value = sort === 'context' ? -(item.reference?.context ?? -Infinity) : cost(start, sort);
    return [{ model, start, value }];
  });
  if (sort === 'recommended' || sort === 'newest' || sort === 'name') {
    return matches.sort((a, b) => compareDisplay(a.model, b.model, sort));
  }
  return matches.sort((a, b) => {
    // Request, image and video prices have different denominators.
    if (sort === 'perRequest' && a.start.model.mode !== b.start.model.mode) {
      const modes = ['per_request', 'image', 'video', 'token'];
      if (a.value === Infinity || b.value === Infinity) return a.value - b.value || byName(a.model, b.model);
      return modes.indexOf(a.start.model.mode) - modes.indexOf(b.start.model.mode);
    }
    return a.value - b.value || byName(a.model, b.model);
  });
}

export async function fetchCatalog(origin: string, signedIn: boolean, signal: AbortSignal) {
  const url = new URL(signedIn ? '/portal/v1/model-catalog' : '/portal/v1/public/model-catalog', origin);
  url.searchParams.set('display', '2');
  const response = await fetch(url, {
    cache: 'no-store', headers: { Accept: 'application/json' }, credentials: signedIn ? 'include' : 'omit', redirect: 'manual', signal,
  });
  if (!response.ok) throw new Error('Model catalog unavailable');
  const envelope = await response.json() as { ok: boolean; data: unknown };
  if (!envelope.ok) throw new Error('Model catalog unavailable');
  return publishedCatalogSchema.parse(envelope.data);
}
