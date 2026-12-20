import { publicCatalog } from '@/data/public-catalog';
import { LiveCatalog } from '@/components/live-catalog';
import { localizedPageMetadata } from '@/data/locale';
import { ModelCatalog } from '@/components/model-catalog';
import { SiteFrame } from '@/components/site-frame';

export async function generateMetadata() { return localizedPageMetadata('/models/category/chat'); }

export default async function ChatModelsPage() {
  return <SiteFrame seoRoute="/models/category/chat">
    <LiveCatalog initial={await publicCatalog()}><ModelCatalog chat /></LiveCatalog>
  </SiteFrame>;
}
