import { listModels } from '@/data/live-models';
import { publicCatalog } from '@/data/public-catalog';
import type { MetadataRoute } from 'next';
import { indexableRoutes, routeSeo } from '@/data/seo';
import { canonicalUrl } from '@/data/seo-policy.mjs';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const data = await publicCatalog();
  return indexableRoutes(data ? listModels(data) : []).map((route) => ({ url: canonicalUrl(route), ...(routeSeo(route)?.modified ? { lastModified: routeSeo(route)!.modified } : {}) }));
}
