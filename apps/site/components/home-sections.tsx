'use client';
import { SiteLink } from './site-link';
import { ArrowRightIcon } from './icons';
import { CodexCard } from './home-codex-card';
import { CatalogNotice, useCatalog } from './live-catalog';
import { ModelCard } from './model-card';
import { homepageModels, homepageRate } from '../data/live-models';

export function HomeSections() {
  const { models } = useCatalog();
  const featured = homepageModels(models);
  return (
    <>
      <section className="border-y border-border/60 bg-muted/25 py-10 md:py-14"><div data-reveal className="page-container mx-auto max-w-4xl"><CodexCard /></div></section>
      <section className="border-b border-border/60 py-10 md:py-14"><div data-reveal className="page-container"><div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center"><div><h2 className="text-2xl font-semibold tracking-tight">Model prices</h2><CatalogNotice /></div><SiteLink href="/models" className="site-press inline-flex items-center gap-2 rounded-lg border border-border px-4 py-2 text-xs text-muted-foreground transition hover:text-foreground sm:ml-auto">View full model pricing <ArrowRightIcon className="h-4 w-4" /></SiteLink></div><div className="mc-home-grid">
        {featured.length ? featured.map(item => <ModelCard key={item.id} model={item} choice={homepageRate(item)} />)
          : <p className="text-sm text-muted-foreground">No model prices available.</p>}
      </div></div></section>
    </>
  );
}
