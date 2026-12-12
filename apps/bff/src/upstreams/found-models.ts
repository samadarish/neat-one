import type { FindableGroup, Platform } from '@kineticrouter/portal-contract/upstreams';
import { list, record, text, type NormalizedSync } from '@kineticrouter/upstream-client';

/**
 * Models found by asking a Sub2API panel which models a group serves (the
 * owner's question, 9 Dec 2026: a group the panel lists no model for, with
 * its model plaza off and no channel list, showed with no models at all).
 *
 * - **How**: a price test's run makes the group's temporary key and sends
 *   `GET /v1/models` with it (probe-live.ts, `mode: 'models'`). Sub2API
 *   answers with the models its accounts in that group are set up for, or
 *   its default list for the group's type when they take every model
 *   (handler/gateway_handler.go Models). It calls no model: nothing is
 *   charged.
 * - **Kept** on the provider's record, per group, the newest ask replacing
 *   the one before (`mergeFound`).
 * - **Used** (`withFound`) as models without a price, only for groups the
 *   panel's own lists (model plaza, channel list) name no model in: once a
 *   sync reads a list for a group, that list is what counts. A group a later
 *   sync no longer has is ignored (assemble keeps only the sync's groups).
 */

/** One group's models as the panel named them, and when (ISO). */
export type FoundModels = { group: string; models: string[]; at: string };

/** The most models kept for one group (a panel's default lists run to about a hundred). */
export const MAX_FOUND_MODELS = 500;

/** The groups whose models the panel's own lists name (the sync's listed and unpriced pairs). */
export function listedGroups(sync: Pick<NormalizedSync, 'listed' | 'unpricedModels'> | undefined): Set<string> {
  return new Set([...sync?.listed ?? [], ...sync?.unpricedModels ?? []].map(item => item.group));
}

/** The sync, with each found group's models added as models without a price, for groups its lists name none in. */
export function withFound<T extends Pick<NormalizedSync, 'listed' | 'unpricedModels'>>(sync: T, found: FoundModels[] | undefined): T {
  if (!found?.length) return sync;
  const listed = listedGroups(sync);
  const added = found.filter(entry => !listed.has(entry.group)).flatMap(entry => entry.models.map(model => ({ group: entry.group, model })));
  return added.length ? { ...sync, unpricedModels: [...sync.unpricedModels, ...added] } : sync;
}

/** The record's found models with a run's answers: each group asked again is replaced; a group whose ask failed keeps what it had. */
export function mergeFound(previous: FoundModels[] | undefined, answers: Map<string, { models: string[] } | { error: string }>, at: string): FoundModels[] {
  const next = new Map((previous ?? []).map(entry => [entry.group, entry]));
  for (const [group, answer] of answers) if ('models' in answer && answer.models.length) next.set(group, { group, models: answer.models, at });
  return [...next.values()];
}

/**
 * The model ids of a `/v1/models` reply: `data[].id` (OpenAI and Anthropic
 * shapes), else `models[].name` (Gemini's, `models/` dropped). Trimmed,
 * at most 200 characters each, without repeats, at most MAX_FOUND_MODELS.
 */
export function modelIdsOf(body: unknown): string[] {
  let value = body;
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown; } catch { return []; }
  }
  const reply = record(value);
  const rows = Array.isArray(reply.data) ? list(reply.data).map(item => text(record(item).id))
    : list(reply.models).map(item => text(record(item).name).replace(/^models\//, ''));
  const ids: string[] = [];
  for (const raw of rows) {
    const id = raw.trim();
    if (!id || id.length > 200 || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length >= MAX_FOUND_MODELS) break;
  }
  return ids;
}

/**
 * The groups a price test can find models for (Sub2API panels only): every
 * group the panel's lists name no model in. `known`: the pairs the
 * provider's prices hold (its logs and earlier finds included).
 */
export function findableGroups(input: { platform: Platform; groups: string[]; sync: Pick<NormalizedSync, 'listed' | 'unpricedModels'> | undefined; known: Array<{ group: string }>; found: FoundModels[] | undefined }): FindableGroup[] | undefined {
  if (input.platform !== 'sub2api') return undefined;
  const listed = listedGroups(input.sync);
  const known = new Set(input.known.map(item => item.group));
  return input.groups.filter(group => !listed.has(group)).map(group => {
    const found = input.found?.find(entry => entry.group === group);
    return { group, empty: !known.has(group), ...(found ? { found: { count: found.models.length, at: found.at } } : {}) };
  });
}
