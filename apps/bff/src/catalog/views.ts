import { type CatalogGroup, type CatalogOffer, type CatalogReview, type CatalogSnapshot, type PublishedCatalog, type ReviewedModel } from '@kineticrouter/portal-contract';
import { asRecord, priceProduct, stringValue } from '@kineticrouter/sub2api-client';
import { visionFor, type VisionResults } from './vision.js';
import { visibleDisplay } from './display.js';
import { rows, withMultiplier } from './prices.js';

type Group = CatalogSnapshot['groups'][number];
const modelKey = (model: CatalogOffer) => JSON.stringify([model.id, model.platform]);
const rateFor = (g: Group, model: CatalogOffer, factor = g.multiplier) =>
  (model.mode === 'image' ? g.imageRate : model.mode === 'video' ? g.videoRate : undefined) ?? factor;

// Construct an explicit allowlist. Source, routing state, checks and raw rates stay in the admin service.
export function visibleCatalog(snapshot: CatalogSnapshot, access?: { groups: unknown; rates: unknown }, vision?: VisionResults, displayVersion?: string): PublishedCatalog {
  const eligible = new Map(rows(access?.groups).filter(g => !g.status || g.status === 'active').map(g => [stringValue(g.id), g]));
  const rates = asRecord(access?.rates);
  const groups: CatalogGroup[] = [];
  for (const g of snapshot.groups) {
    const current = eligible.get(g.id);
    if (access ? !current : !g.public) continue;
    const factor = priceProduct(rates[g.id]) ?? g.multiplier;
    const models = g.models.filter(m => m.ready).map(({ id, platform, chat, mode, tiers, conditions }) => {
      const model = { id, platform, chat, mode, tiers, conditions };
      const appliedMultiplier = rateFor(g, model, factor);
      const priced = withMultiplier(model, appliedMultiplier);
      return vision ? { ...priced, appliedMultiplier, vision: chat ? visionFor(vision, g.id, platform, id) : undefined } : priced;
    });
    if (models.length) groups.push({ id: g.id, name: stringValue(current?.name) || g.name, platform: g.platform, models });
  }
  return { revision: snapshot.revision, publishedAt: snapshot.publishedAt, groups,
    ...(displayVersion === '1' || displayVersion === '2' ? {
      display: visibleDisplay(snapshot, new Set(groups.flatMap(g => g.models.map(m => m.id))), displayVersion === '2'),
    } : {}),
    ...(vision && vision.version !== '0' ? { visionVersion: vision.version } : {}) };
}

function changes(previous: CatalogSnapshot, draft: CatalogSnapshot) {
  const result: string[] = [];
  const remaining = new Map(previous.groups.map(g => [g.id, g]));
  for (const g of draft.groups) {
    const before = remaining.get(g.id);
    remaining.delete(g.id);
    if (!before) { result.push(g.name + ' · New group'); continue; }
    if (g.name !== before.name || g.platform !== before.platform || g.public !== before.public) result.push(g.name + ' · Group details or visibility changed');
    if (before.multiplier !== g.multiplier) result.push(g.name + ' · ' + before.multiplier + '× → ' + g.multiplier + '×');
    const old = new Map(before.models.map(m => [modelKey(m), m]));
    let prices = 0;
    for (const m of g.models) {
      const was = old.get(modelKey(m));
      old.delete(modelKey(m));
      const label = g.name + ' · ' + m.id + ' · ';
      if (!was) result.push(label + (m.ready ? 'New model' : 'Waiting for route'));
      else if (was.ready !== m.ready || was.chat !== m.chat) result.push(label + (m.ready ? 'Route changed' : 'Waiting for route'));
      else if (was.source !== m.source || was.mode !== m.mode || rateFor(before, was) !== rateFor(g, m) ||
        JSON.stringify([was.tiers, was.conditions]) !== JSON.stringify([m.tiers, m.conditions])) {
        prices++;
        const describe = (model: ReviewedModel, group: Group) => {
          const first = withMultiplier(model, rateFor(group, model)).tiers[0]?.rates;
          return first?.perRequest ?? [first?.input ?? '—', first?.output ?? '—'].join(' / ');
        };
        const from = describe(was, before), to = describe(m, g);
        result.push(label + (from === to ? 'Pricing details changed' : from + ' → ' + to));
      }
    }
    for (const m of old.values()) result.push(g.name + ' · ' + m.id + ' · Removed');
    if (!prices && g.configDigest !== before.configDigest) result.push(g.name + ' · Group or channel configuration changed');
  }
  for (const g of remaining.values()) result.push(g.name + ' · Group removed');
  return result;
}

export function review(previous: CatalogSnapshot, draft: CatalogSnapshot, warnings: string[]): CatalogReview {
  return {
    revision: previous.revision, publishedAt: previous.publishedAt, warnings, changes: changes(previous, draft),
    groups: draft.groups.map(g => ({
      id: g.id, name: g.name, platform: g.platform, multiplier: g.multiplier, public: g.public,
      models: g.models.map(model => withMultiplier(model, rateFor(g, model))),
    })),
  };
}
