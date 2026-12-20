import { publicCatalog } from '@/data/public-catalog';
import { LiveCatalog } from '@/components/live-catalog';
import { localizedPageMetadata } from '@/data/locale';
import { ModelCatalog } from '@/components/model-catalog';
import { SiteFrame } from '@/components/site-frame';

export async function generateMetadata() { return localizedPageMetadata('/pricing'); }

export default async function PricingPage() {
  return <SiteFrame seoRoute="/pricing">
    <LiveCatalog initial={await publicCatalog()}><ModelCatalog pricing /></LiveCatalog>
  </SiteFrame>;
}
