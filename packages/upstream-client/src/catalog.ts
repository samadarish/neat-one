import { catalogPriceMultiplier, modelPriceProfiles, providerSellMultipliers, publicModelDefinitions } from '@kineticrouter/platform-config/models';
import { providerDisplayRegistry } from '@kineticrouter/platform-config/providers';
import type { Blend, PriceComponents, Vendor, VendorOrUnknown } from '@kineticrouter/portal-contract/upstreams';
import { vendors } from '@kineticrouter/portal-contract/upstreams';
import { tidy } from './units.js';

/**
 * kineticRouter's own selling prices, read from the same model-catalog.json the
 * public site uses: official base-tier price × the vendor's sell multiplier.
 */
export type CatalogModel = {
  id: string;
  slug: string;
  name: string;
  vendor: Vendor;
  lifecycle: 'active' | 'deprecated';
  official: PriceComponents;
  sell: PriceComponents;
  sellMultiplier: number;
};

type Profile = { prices: Array<{ component: string; usd: number; tierLabel: string; unit: string }> };

const componentKeys: Record<string, keyof PriceComponents> = {
  input: 'input', output: 'output', cache_read: 'cacheRead', cache_creation: 'cacheWrite',
};

export function sellMultiplierFor(vendor: Vendor): number {
  const overrides = providerSellMultipliers as Partial<Record<Vendor, number>>;
  return overrides[vendor] ?? catalogPriceMultiplier;
}

function scale(prices: PriceComponents, factor: number): PriceComponents {
  const result: PriceComponents = {};
  for (const [key, value] of Object.entries(prices) as Array<[keyof PriceComponents, number | undefined]>) {
    if (value !== undefined) result[key] = tidy(value * factor);
  }
  return result;
}

export const catalogModels: readonly CatalogModel[] = publicModelDefinitions.map(model => {
  if (!(vendors as readonly string[]).includes(model.provider)) throw new Error(`Unknown vendor ${model.provider}`);
  const vendor = model.provider as Vendor;
  const profile = (modelPriceProfiles as Record<string, Profile>)[model.pricingProfile];
  const official: PriceComponents = {};
  for (const price of profile?.prices ?? []) {
    const key = componentKeys[price.component];
    // Only the standard tier: long-context and off-peak tiers are not comparable to a flat panel price.
    if (key && !price.tierLabel && price.unit === 'per_1m_tokens' && official[key] === undefined) official[key] = price.usd;
  }
  const sellMultiplier = sellMultiplierFor(vendor);
  return {
    id: `${vendor}/${model.slug}`, slug: model.slug, name: model.name, vendor,
    lifecycle: (model as { lifecycle?: string }).lifecycle === 'deprecated' ? 'deprecated' : 'active',
    official, sell: scale(official, sellMultiplier), sellMultiplier,
  };
});

const byId = new Map(catalogModels.map(model => [model.id, model]));
export function catalogModel(id: string): CatalogModel | undefined {
  return byId.get(id);
}

/**
 * The comparison key for a model name: lower case, without a vendor prefix,
 * a date or `-latest` suffix, and with `.`/`_` read as `-`. So
 * `anthropic/Claude-Sonnet-5.5-20261001` and `claude-sonnet-5-5` meet.
 */
export function modelKey(name: string): string {
  return name.trim().toLowerCase()
    .replace(/^.*\//, '')
    .replace(/[-_@](?:\d{8}|\d{4}-\d{2}-\d{2}|latest)$/, '')
    .replace(/[._\s]+/g, '-')
    .replace(/-+/g, '-');
}

const byKey = new Map<string, string>();
for (const model of catalogModels) byKey.set(modelKey(model.slug), model.id);

/** Matches a provider's model name to a catalog model; a manual mapping wins. */
export function matchCatalogModel(name: string, mappings: Record<string, string> = {}): string | null {
  const manual = mappings[name.trim().toLowerCase()];
  if (manual && byId.has(manual)) return manual;
  return byKey.get(modelKey(name)) ?? null;
}

const vendorWords: Array<[string, Vendor]> = [];
for (const [id, provider] of Object.entries(providerDisplayRegistry.providers as Record<string, { aliases: string[] }>)) {
  if (!(vendors as readonly string[]).includes(id)) continue;
  for (const word of [id, ...provider.aliases]) vendorWords.push([word.toLowerCase(), id as Vendor]);
}
// Longest first, so `x-ai` is tried before `x`.
vendorWords.sort((left, right) => right[0].length - left[0].length);

export function guessVendor(name: string): VendorOrUnknown {
  const matched = matchCatalogModel(name);
  if (matched) return catalogModel(matched)!.vendor;
  const lower = name.trim().toLowerCase();
  const prefix = lower.includes('/') ? lower.split('/')[0]! : '';
  for (const [word, vendor] of vendorWords) {
    if (prefix === word || lower.replace(/^.*\//, '').startsWith(word)) return vendor;
  }
  return 'unknown';
}

/** A blended price per 1M tokens, weighted by the input:output mix. Null for per-call prices. */
export function blended(prices: PriceComponents | null | undefined, blend: Blend): number | null {
  if (!prices || prices.input === undefined || prices.output === undefined) return null;
  const parts = blend.input + blend.output;
  return tidy((prices.input * blend.input + prices.output * blend.output) / parts);
}
