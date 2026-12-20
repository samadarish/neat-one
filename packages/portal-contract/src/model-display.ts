import { z } from 'zod';
import { playgroundModelSchema } from './playground.js';

const revision = z.number().int().nonnegative();
const timestamp = z.iso.datetime();
const uniqueIds = z.array(playgroundModelSchema).refine(ids => new Set(ids).size === ids.length);
// A calendar date, independent of the viewer's time zone and of publication time.
export const releaseDateSchema = z.iso.date().refine(value => !value.startsWith('0000-'));

// A null date denotes an existing model with no recorded publication time.
// An absent publicAt means it has never been offered publicly.
export const displayStateSchema = z.object({
  revision, pins: uniqueIds, order: uniqueIds.optional(),
  history: z.array(z.object({
    id: playgroundModelSchema, addedAt: timestamp.nullable(), publicAt: timestamp.nullable().optional(),
    badgeUntil: timestamp.nullable().optional(), releaseDate: releaseDateSchema.optional(),
  }).strict()),
}).strict();
export type DisplayState = z.infer<typeof displayStateSchema>;

export const displayEntrySchema = z.object({
  id: playgroundModelSchema, addedAt: timestamp.nullable(), pinRank: revision.optional(), newUntil: timestamp.optional(),
  manualRank: z.number().int().positive().optional(), releaseDate: releaseDateSchema.optional(),
}).strict();
export type DisplayEntry = z.infer<typeof displayEntrySchema>;

export const modelDisplaySchema = z.object({
  catalogRevision: revision, revision, pins: uniqueIds,
  models: z.array(displayEntrySchema.extend({
    platform: z.string(), public: z.boolean(), publicPriced: z.boolean(),
  })),
}).strict();
export type ModelDisplay = z.infer<typeof modelDisplaySchema>;

export const displayUpdateSchema = z.object({
  catalogRevision: revision, revision, pins: uniqueIds, order: uniqueIds.optional(),
  releases: z.array(z.object({ id: playgroundModelSchema, releaseDate: releaseDateSchema.nullable() }).strict())
    .refine(items => new Set(items.map(item => item.id)).size === items.length).optional(),
  badges: z.array(z.object({ id: playgroundModelSchema, enabled: z.boolean() }).strict())
    .refine(items => new Set(items.map(item => item.id)).size === items.length),
}).strict();
export type DisplayUpdate = z.infer<typeof displayUpdateSchema>;

// Reorder only the slots occupied by the supplied IDs. This keeps filtered-out
// providers in place in the console and temporarily unavailable IDs in storage.
export function reorderSubset(order: readonly string[], replacement: string[]) {
  const included = new Set(replacement);
  let index = 0;
  return order.map(id => included.has(id) ? replacement[index++]! : id);
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
type SortableModel = Pick<DisplayEntry, 'id' | 'pinRank' | 'manualRank' | 'releaseDate'> & { name: string; addedAt?: string | null };
export function compareDisplay(a: SortableModel, b: SortableModel, order: 'recommended' | 'newest' | 'name') {
  const manual = (a.manualRank ?? Infinity) - (b.manualRank ?? Infinity);
  if (order === 'recommended') {
    const rank = (a.pinRank ?? Infinity) - (b.pinRank ?? Infinity);
    if (rank) return rank;
    // Older feeds have no manual ranks and still sort by publication time.
    if (manual) return manual;
  }
  if (order !== 'name') {
    const date = (b.addedAt ?? '').localeCompare(a.addedAt ?? '');
    if (date) return date;
    if (order === 'newest' && !a.addedAt && !b.addedAt) {
      const release = (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '');
      if (release) return release;
    }
    if (order === 'newest' && manual) return manual;
  }
  return collator.compare(a.name, b.name) || collator.compare(a.id, b.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
