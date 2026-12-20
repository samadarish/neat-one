import { z } from 'zod';
import { playgroundModelSchema } from './playground.js';
import { displayEntrySchema, displayStateSchema } from './model-display.js';

export const priceComponents = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'cacheWrite12h', 'imageInput', 'imageOutput', 'perRequest'] as const;
export type PriceComponent = typeof priceComponents[number];
export const componentNames: Record<PriceComponent, string> = {
  input: 'Input', output: 'Output', cacheRead: 'Cache read', cacheWrite: 'Cache write',
  cacheWrite1h: 'Cache write 1h', cacheWrite12h: 'Cache write 12h', imageInput: 'Image input',
  imageOutput: 'Image output', perRequest: 'Per request',
};
export function rateUnit(mode: CatalogOffer['mode']) {
  return mode === 'token' ? 'credits per 1M tokens' : mode === 'per_request' ? 'credits per request' : 'credits per ' + mode;
}
const amount = z.string().regex(/^\d+(?:\.\d+)?$/);
export const catalogTierSchema = z.object({
  label: z.string(), min: z.number().nullable(), max: z.number().nullable(),
  rates: z.partialRecord(z.enum(priceComponents), amount),
}).strict();
export type CatalogTier = z.infer<typeof catalogTierSchema>;
export const catalogModelSchema = z.object({
  id: playgroundModelSchema, platform: z.string(), chat: z.boolean(),
  mode: z.enum(['token', 'per_request', 'image', 'video']),
  tiers: z.array(catalogTierSchema), conditions: z.array(z.string()),
}).strict();
export type CatalogOffer = z.infer<typeof catalogModelSchema>;
// The website may show exactly the factor already applied to this offer.
export const publishedOfferSchema = catalogModelSchema.extend({
  appliedMultiplier: amount.optional(), vision: z.boolean().optional(),
});
export type PublishedOffer = z.infer<typeof publishedOfferSchema>;
const group = z.object({
  id: z.string(), name: z.string(), platform: z.string(), models: z.array(publishedOfferSchema),
}).strict();
export type CatalogGroup = z.infer<typeof group>;
export const publishedCatalogSchema = z.object({
  display: z.array(displayEntrySchema).optional(),
  revision: z.number().int().nonnegative(), publishedAt: z.string().nullable(), groups: z.array(group), visionVersion: z.string().optional(),
}).strict();
export type PublishedCatalog = z.infer<typeof publishedCatalogSchema>;
export const emptyCatalog: PublishedCatalog = { revision: 0, publishedAt: null, groups: [] };

export const priceCheckSchema = z.object({
  status: z.enum(['verified', 'unverified', 'mismatch', 'unavailable']),
  components: z.array(z.enum(priceComponents)), observedAt: z.string().optional(),
}).strict();
export type PriceCheck = z.infer<typeof priceCheckSchema>;
export const priceTestResultSchema = priceCheckSchema.extend({
  observed: catalogTierSchema.shape.rates.optional(), charged: amount.optional(),
});
export const reviewedModelSchema = catalogModelSchema.extend({
  source: z.enum(['group', 'channel', 'catalogue', 'plaza', 'unknown']),
  ready: z.boolean(), check: priceCheckSchema,
});
export type ReviewedModel = z.infer<typeof reviewedModelSchema>;
export const catalogReviewSchema = z.object({
  revision: z.number().int().nonnegative(), publishedAt: z.string().nullable(),
  changes: z.array(z.string()), warnings: z.array(z.string()),
  groups: z.array(group.extend({
    multiplier: amount, public: z.boolean(), models: z.array(reviewedModelSchema),
  })),
}).strict();
export type CatalogReview = z.infer<typeof catalogReviewSchema>;
/** Server storage. Never send the stored representation in a customer response. */
export const catalogSnapshotSchema = catalogReviewSchema.pick({ revision: true, publishedAt: true }).extend({
  display: displayStateSchema.optional(),
  groups: z.array(catalogReviewSchema.shape.groups.element.extend({
    imageRate: amount.optional(), videoRate: amount.optional(), configDigest: z.string(),
  })),
});
export type CatalogSnapshot = z.infer<typeof catalogSnapshotSchema>;
export const catalogRefreshSchema = z.object({ revision: z.number().int().nonnegative() }).strict();
export const priceTestSchema = z.object({
  groupId: z.string().regex(/^[1-9]\d*$/), apiKeyId: z.string().regex(/^[1-9]\d*$/),
  model: playgroundModelSchema, platform: z.string().max(100), confirmed: z.literal(true),
}).strict();

const numericId = z.string().regex(/^[1-9]\d*$/);
export const visionSelectionSchema = z.object({ groupId: numericId, apiKeyId: numericId }).strict();
const visionTargetSchema = z.object({
  groupId: numericId, model: playgroundModelSchema, platform: z.string(),
  // Only a conclusive test of this exact route can set this value.
  previous: z.boolean().optional(),
}).strict();
export type VisionTarget = z.infer<typeof visionTargetSchema>;
export function visionTargetId({ groupId, platform, model }: VisionTarget) {
  return JSON.stringify([groupId, platform, model]);
}
export const visionPreviewSchema = z.object({
  revision: z.number().int().nonnegative(),
  keys: z.array(visionSelectionSchema).refine(rows => new Set(rows.map(row => row.groupId)).size === rows.length),
  // Omitting targets retains the untested-only behavior of existing clients.
  targets: z.array(visionTargetSchema).min(1).refine(rows => new Set(rows.map(visionTargetId)).size === rows.length).optional(),
}).strict();
export const visionStartSchema = z.object({ batchId: z.uuid(), requests: z.number().int().positive(), confirmed: z.literal(true) }).strict();
export const visionItemSchema = visionTargetSchema.extend({
  status: z.enum(['queued', 'running', 'supported', 'unsupported', 'inconclusive', 'skipped']),
}).strict();
export type VisionItem = z.infer<typeof visionItemSchema>;
export const visionBatchSchema = z.object({
  id: z.uuid(), revision: z.number(), phase: z.enum(['preview','running','finished']),
  items: z.array(visionItemSchema), expiresAt: z.number(),
}).strict();
export type VisionBatch = z.infer<typeof visionBatchSchema>;
export const visionPanelSchema = z.object({
  revision: z.number(), groups: z.array(z.object({
    id: numericId, name: z.string(), apiKeyId: numericId.optional(),
    models: z.array(visionTargetSchema.omit({ groupId: true })),
  })),
  batch: visionBatchSchema.optional(), busy: z.boolean(),
}).strict();
export type VisionPanel = z.infer<typeof visionPanelSchema>;

/** Discovery is positive evidence for unknown chat IDs. Explicit non-chat routes always win. */
export function isChatModel(id: string, mode?: CatalogOffer['mode']) {
  return mode !== 'image' && mode !== 'video' && !id.includes('*') &&
    !/(?:^|[/:_.-])(?:image[s]?|imagen|embedding[s]?|embed|rerank(?:er)?|tts|whisper|transcribe|moderation|audio|realtime|video|sora|veo|seedance|seedream|kling|flux|imagine|auto-review)(?:[/:_.-]|\d|$)/i.test(id);
}
