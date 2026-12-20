import { publicCatalog } from '@/data/public-catalog';
import { LiveCatalog } from '@/components/live-catalog';
import { localizedPageMetadata } from '@/data/locale';
import { ModelCatalog } from '@/components/model-catalog';
import { SiteFrame } from '@/components/site-frame';

export async function generateMetadata() { return localizedPageMetadata('/models'); }

export default async function ModelsPage() {
  return <SiteFrame seoRoute="/models">
    <LiveCatalog initial={await publicCatalog()}><ModelCatalog /></LiveCatalog>
  </SiteFrame>;
}
