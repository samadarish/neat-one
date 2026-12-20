import { catalogIdentity } from '@kineticrouter/platform-config/models';
import {
  compareDisplay, reorderSubset, type CatalogSnapshot, type DisplayEntry, type DisplayState, type DisplayUpdate, type ModelDisplay,
} from '@kineticrouter/portal-contract';

const week = 7 * 24 * 60 * 60 * 1000;
type OrderedDisplay = DisplayState & { order: string[] };
type HistoryEntry = DisplayState['history'][number];

function activeModels(snapshot: CatalogSnapshot) {
  const models = new Map<string, { platform: string; public: boolean; publicPriced: boolean }>();
  for (const group of snapshot.groups) for (const model of group.models) {
    if (!model.ready) continue;
    const prior = models.get(model.id);
    models.set(model.id, {
      platform: prior && (prior.public || !group.public) ? prior.platform : model.platform,
      public: group.public || !!prior?.public,
      publicPriced: (group.public && model.tiers.length > 0) || !!prior?.publicPriced,
    });
  }
  return models;
}

const added = (row: HistoryEntry) => row.publicAt !== undefined ? row.publicAt : row.addedAt;

// The first save or publication freezes the previous default ordering. Older
// snapshots don't have per-model dates, so their fallback remains alphabetical.
function baseline(snapshot: CatalogSnapshot, active = activeModels(snapshot)): OrderedDisplay {
  const state: DisplayState = snapshot.display ?? {
    revision: 0, pins: [],
    history: Array.from(active, ([id, model]) => ({ id, addedAt: null, publicAt: model.public ? null : undefined })),
  };
  const order = state.order ?? state.history.map(row => ({
    ...catalogIdentity(row.id, active.get(row.id)?.platform ?? ''), addedAt: added(row),
  })).sort((a, b) => compareDisplay(a, b, 'recommended')).map(row => row.id);
  return { ...state, order };
}

export function recordPublication(previous: CatalogSnapshot, next: CatalogSnapshot, now: string): DisplayState {
  const display = baseline(previous);
  const history = new Map(display.history.map(entry => [entry.id, entry]));
  const arrivals = [];
  for (const [id, model] of activeModels(next)) {
    const prior = history.get(id);
    const entry: HistoryEntry = prior ? { ...prior } : { id, addedAt: now };
    const firstPublic = model.public && entry.publicAt === undefined;
    if (!prior || firstPublic) arrivals.push(catalogIdentity(id, model.platform));
    if (firstPublic) {
      entry.publicAt = now;
      delete entry.badgeUntil;
    }
    history.set(id, entry);
  }
  const front = new Set(arrivals.sort((a, b) => compareDisplay(a, b, 'name')).map(row => row.id));
  // Keep inactive slots so a restored route returns to its previous place.
  const order = [...front, ...display.order.filter(id => !front.has(id))];
  return { ...display, order, history: [...history.values()] };
}

function entries(display: OrderedDisplay, ids: Set<string>, includeOrder: boolean): DisplayEntry[] {
  const now = Date.now();
  const byId = new Map(display.history.map(row => [row.id, row]));
  // Compact both ranks after access filtering. Gaps could reveal restricted models.
  const ranks = (list: string[]) => new Map(list.filter(id => ids.has(id)).map((id, index) => [id, index + 1]));
  const positions = ranks(display.pins);
  const manual = includeOrder ? ranks(display.order) : undefined;
  return Array.from(ids, id => {
    const row = byId.get(id);
    const addedAt = row ? added(row) : null;
    const until = row?.badgeUntil !== undefined ? (row.badgeUntil ? Date.parse(row.badgeUntil) : 0)
      : addedAt ? Date.parse(addedAt) + week : 0;
    return {
      id, addedAt, pinRank: positions.get(id), newUntil: until > now ? new Date(until).toISOString() : undefined,
      ...(manual && { manualRank: manual.get(id), releaseDate: row?.releaseDate }),
    };
  });
}

export function visibleDisplay(snapshot: CatalogSnapshot, ids: Set<string>, includeOrder = true) {
  return entries(baseline(snapshot), ids, includeOrder);
}

export function adminDisplay(snapshot: CatalogSnapshot, includeOrder = true): ModelDisplay {
  const active = activeModels(snapshot);
  const state = baseline(snapshot, active);
  return {
    catalogRevision: snapshot.revision, revision: state.revision, pins: state.pins.filter(id => active.has(id)),
    models: entries(state, new Set(active.keys()), includeOrder).map(row => ({ ...row, ...active.get(row.id)! })),
  };
}

export function changedDisplay(snapshot: CatalogSnapshot, input: DisplayUpdate): DisplayState | undefined {
  const active = activeModels(snapshot);
  const current = baseline(snapshot, active);
  if (input.catalogRevision !== snapshot.revision || input.revision !== current.revision) return;
  // The contract also checks uniqueness, so this must cover every active ID exactly once.
  if (input.order && (input.order.length !== active.size || input.order.some(id => !active.has(id)))) return;
  if (input.pins.some(id => !active.has(id)) || input.badges.some(change => !active.has(change.id)) ||
      input.releases?.some(change => !active.has(change.id))) return;

  const requested = new Set(input.pins);
  const keptPins = current.pins.filter(id => !active.has(id) || requested.has(id));
  const kept = new Set(keptPins);
  const pins = reorderSubset([...keptPins, ...input.pins.filter(id => !kept.has(id))], input.pins);
  const changes = new Map(input.badges.map(({ id, enabled }) => [id, enabled]));
  const dates = new Map(input.releases?.map(({ id, releaseDate }) => [id, releaseDate]));
  const until = new Date(Date.now() + week).toISOString();
  return {
    revision: current.revision + 1, pins,
    order: input.order ? reorderSubset(current.order, input.order) : current.order,
    history: current.history.map(row => ({
      ...row,
      ...(changes.has(row.id) && { badgeUntil: changes.get(row.id) ? until : null }),
      ...(dates.has(row.id) && { releaseDate: dates.get(row.id) ?? undefined }),
    })),
  };
}
