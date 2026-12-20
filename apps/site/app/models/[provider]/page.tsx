import { publicCatalog } from '@/data/public-catalog';
import { LiveCatalog } from '@/components/live-catalog';
import { localizedPageMetadata } from '@/data/locale';
import { ModelCatalog } from '@/components/model-catalog';
import { SiteFrame } from '@/components/site-frame';
import { listModels } from '@/data/live-models';
import { notFound } from 'next/navigation';

type Props = { params: Promise<{ provider: string }> };
export async function generateMetadata({ params }: Props) {
  const { provider } = await params;
  return localizedPageMetadata('/models/' + provider);
}
export default async function ProviderModelsPage({ params }: Props) {
  const { provider } = await params;
  const data = await publicCatalog();
  if (data && !listModels(data).some(m => m.provider === provider)) notFound();
  return <SiteFrame seoRoute={'/models/' + provider}>
    <LiveCatalog initial={data}><ModelCatalog initialProvider={provider} /></LiveCatalog>
  </SiteFrame>;
}
