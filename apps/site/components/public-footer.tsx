import { SiteLink } from './site-link';
import { Brand } from './brand';
import { ProviderLogo } from './provider-logo';
import { FooterSocialLinks } from './footer-social-links';
import { ExternalIcon } from './icons';
import { publicCatalog } from '@/data/public-catalog';
import { listModels } from '@/data/live-models';
import { providerLabel } from './provider-logo';
import type { SiteConfig } from '@/data/site-config';

export async function PublicFooter({ content }: { content: SiteConfig }) {
  const { brand, home, navigation } = content;
  const data = await publicCatalog();
  const providers = new Set(data ? listModels(data).map(model => model.provider) : []);
  const columns = navigation.footerColumns.filter(c => c.id !== 'providers' || providers.size).map(column => {
    if (column.id !== 'providers') return column;
    const links = [...providers].map((id, order) => ({
      id, label: providerLabel(id) === 'Unknown provider' ? id : providerLabel(id), href: '/models/' + id, enabled: true, order, external: false,
    }));
    return { ...column, links };
  });
  return (
    <footer className="overflow-hidden border-t border-border/70 bg-background pt-12">
      <div className="page-container grid gap-10 lg:grid-cols-[minmax(280px,.95fr)_minmax(0,1.55fr)]">
        <div className="min-w-0">
          <SiteLink href="/" aria-label={`${brand.displayName} home`} className="inline-flex max-w-full">
            <Brand className="w-[180px] max-w-full" label={brand.displayName} />
          </SiteLink>
          <p className="mt-4 text-xs text-muted-foreground">© 2026 {brand.legalName}. All rights reserved.</p>
          <p className="mt-3 max-w-sm text-xs leading-5 text-muted-foreground">{home.footerDescription || brand.tagline}</p>
          <FooterSocialLinks />
        </div>
        <div className={`grid min-w-0 grid-cols-2 gap-8 ${columns.length > 2 ? 'sm:grid-cols-3' : ''}`}>
          {columns.map((column) => (
            <div key={column.id}>
              <h2 className="text-xs font-semibold">{column.title}</h2>
              <ul className="mt-5 space-y-3.5">
                {column.links.map((link) => {
                  const provider = column.id === 'providers' ? link.id : undefined;
                  return (
                    <li key={link.id}>
                      <SiteLink href={link.href} target={link.external ? '_blank' : undefined} rel={link.external ? 'noreferrer' : undefined} className={`inline-flex items-center gap-2 text-xs text-muted-foreground transition hover:text-foreground ${provider === 'anthropic' ? 'text-[#D97757]' : ''}`}>
                        {provider && <ProviderLogo provider={provider} className="h-3.5 w-3.5" />}
                        {link.label}
                        {link.external && <ExternalIcon className="h-3 w-3" />}
                      </SiteLink>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </div>
      <div aria-hidden="true" className="footer-watermark page-container -mb-[.09em] mt-10 select-none text-center">{brand.displayName}</div>
    </footer>
  );
}
