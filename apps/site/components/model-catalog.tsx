'use client';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { prefersReducedMotion, useSlidingIndicator } from '@kineticrouter/brand-ui';
import { filterModels, supports, type Capability, type CatalogSort } from '../data/live-models';
import { ModelCard, providerName } from './model-card';
import { CatalogNotice, useCatalog } from './live-catalog';
import { PricingComparison } from './pricing-comparison';
import { ProviderLogo } from './provider-logo';
import { SiteLink } from './site-link';
import { ArrowRightIcon, CheckIcon, ChevronDownIcon, FilterIcon, SearchIcon } from './icons';

const capabilities: { id: Capability; label: string }[] = [
  { id: 'vision', label: 'Vision' }, { id: 'chat', label: 'Chat' }, { id: 'cache', label: 'Cache pricing' },
  { id: 'image', label: 'Image generation' }, { id: 'video', label: 'Video generation' },
];
const billingModes = [
  { id: 'token', label: 'Per 1M tokens' }, { id: 'per_request', label: 'Per request' },
  { id: 'image', label: 'Per image' }, { id: 'video', label: 'Per video' },
];
const sorts: { id: CatalogSort; label: string }[] = [
  { id: 'recommended', label: 'Recommended' }, { id: 'newest', label: 'Newly added' },
  { id: 'name', label: 'Name A–Z' }, { id: 'input', label: 'Lowest input price' },
  { id: 'output', label: 'Lowest output price' }, { id: 'cacheRead', label: 'Lowest cache read' },
  { id: 'perRequest', label: 'Lowest request price' }, { id: 'multiplier', label: 'Lowest multiplier' },
  { id: 'context', label: 'Largest context' },
];

export function ModelCatalog({ initialProvider = '', chat = false, pricing = false }: { initialProvider?: string; chat?: boolean; pricing?: boolean }) {
  const { data, models, warning, loading } = useCatalog();
  const [search, setSearch] = useState('');
  const [provider, selectProvider] = useState(initialProvider);
  const [group, selectGroup] = useState('');
  const [billing, setBilling] = useState('');
  const [features, setFeatures] = useState<Capability[]>([]);
  const layout = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const [sort, setSort] = useState<CatalogSort>('recommended');
  const [change, setChange] = useState<'filter' | 'sort'>();
  const providerList = useRef<HTMLDivElement>(null);
  useSlidingIndicator(providerList, '[data-active]');
  const [open, setOpen] = useState(false);
  const sidebar = useId();
  const providers = [...new Set(models.map(item => item.provider))].sort((a, b) => providerName(a).localeCompare(providerName(b), 'en'));
  const enabled: Capability[] = chat ? [...features, 'chat'] : features;
  const matches = filterModels(models, { provider: '', group, billing, search, capabilities: enabled }, sort);
  const filtered = matches.filter(({ model }) => !provider || model.provider === provider);
  // Fade the grid in its new order without moving individual cards between slots.
  useLayoutEffect(() => {
    if (change !== 'sort' || !grid.current?.animate || prefersReducedMotion()) return;
    const fade = grid.current.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
    return () => fade.cancel();
  }, [change, sort]);

  const entering = !pricing && !change && filtered.length > 0;
  useEffect(() => {
    const element = grid.current;
    if (!element || !entering) return;
    // Start on a painted frame. A streamed response can otherwise consume the
    // entire entrance while the browser is still loading the page.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => { element.dataset.enter = ''; });
    });
    return () => cancelAnimationFrame(frame);
  }, [entering, grid]);

  const title = pricing ? 'Model pricing' : chat ? 'Chat models' : 'Models & pricing';
  const active = features.length + Number(!!provider);
  const canClear = active || group || search || billing;
  function filterFromSidebar() {
    // Align the results with the pinned filters before a shorter list can strand the viewport at the footer.
    const panel = layout.current;
    if (panel) {
      const pinnedTop = parseFloat(getComputedStyle(panel).scrollMarginTop);
      if (pinnedTop > 0 && panel.getBoundingClientRect().top < pinnedTop - 1) {
        panel.scrollIntoView({ block: 'start', behavior: 'instant' });
      }
    }
    setChange('filter');
  }
  function chooseProvider(id: string) { filterFromSidebar(); selectProvider(id === provider ? '' : id); }
  function reset() { setChange('filter'); setSearch(''); selectProvider(''); selectGroup(''); setBilling(''); setFeatures([]); }
  return <section className="page-container catalog-page py-10 md:py-14">
    <header className="catalog-title">
      <div>
        <p className="text-xs font-semibold text-primary">MODEL CATALOG</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight md:text-4xl">{title}</h1>
        <CatalogNotice />
      </div>
      <SiteLink className="brand-cta catalog-switch" href={pricing ? '/models' : '/pricing'}>
        {pricing ? 'Browse model cards' : 'Compare all rates'}<ArrowRightIcon />
      </SiteLink>
    </header>
    <div ref={layout} className="catalog-layout">
      <button type="button" className="catalog-mobile site-press" aria-controls={sidebar} aria-expanded={open} onClick={() => setOpen(!open)}>
        <FilterIcon />Filters{active > 0 && <span>{active}</span>}<ChevronDownIcon className="site-details-icon" />
      </button>
      <aside id={sidebar} className="catalog-side" data-open={open} aria-label="Filters">
        <div className="catalog-filter-panel">
          <h2>Providers</h2>
          <div ref={providerList} className="catalog-providers catalog-filters site-glide">
            <span aria-hidden="true" className="site-indicator catalog-filter-indicator" />
            <button type="button" aria-pressed={!provider} data-active={!provider || undefined} onClick={() => chooseProvider('')}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                {[3, 14].flatMap(x => [3, 14].map(y => <rect key={x + '-' + y} x={x} y={y} width="7" height="7" rx="1.6" />))}
              </svg>
              All providers<span>{matches.length}</span>
            </button>
            {providers.map(id => <button type="button" key={id} data-provider={id} aria-pressed={provider === id}
              data-active={provider === id || undefined} onClick={() => chooseProvider(id)}>
              <ProviderLogo provider={id} className="catalog-logo" />
              <b translate="no">{providerName(id)}</b>
              <span>{matches.filter(({ model }) => model.provider === id).length}</span>
            </button>)}
          </div>
          <h2>Capabilities</h2>
          <div className="catalog-features">{capabilities.map(({ id, label }) => {
            if (chat && id === 'chat') return null;
            const count = models.filter(item => (!provider || item.provider === provider) &&
              item.offers.some(o => (!group || group === o.group.id) && supports(o.model, id))).length;
            const checked = features.includes(id);
            if (!checked && !count && (id === 'image' || id === 'video')) return null;
            return <label key={id}>
              <input type="checkbox" checked={checked} onChange={() => { filterFromSidebar(); setFeatures(checked ? features.filter(key => key !== id) : [...features, id]); }} />
              <CheckIcon />{label}<span>{count}</span>
            </label>;
          })}</div>
        </div>
      </aside>
      <div className="catalog-body">
        <div className="catalog-bar">
          <label className="catalog-search"><SearchIcon />
            <input aria-label="Search models" type="search" placeholder="Search models or providers" value={search} onChange={e => { setChange('filter'); setSearch(e.target.value); }} />
          </label>
          <label><select aria-label="Group" value={group} onChange={e => { setChange('filter'); selectGroup(e.target.value); }}>
            <option value="">All groups</option>{data.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select><ChevronDownIcon /></label>
          <label><select aria-label="Billing" value={billing} onChange={e => { setChange('filter'); setBilling(e.target.value); }}>
            <option value="">All billing types</option>{billingModes.map(m => <option value={m.id} key={m.id}>{m.label}</option>)}
          </select><ChevronDownIcon /></label>
          <label className="catalog-sort">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 8 8 4l4 4M8 4v16m4-4 4 4 4-4M16 20V4" />
            </svg>
            <select aria-label="Sort by" value={sort} onChange={e => { setChange('sort'); setSort(e.target.value as CatalogSort); }}>
              {sorts.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select><ChevronDownIcon />
          </label>
        </div>
        <div className="catalog-count">
          <p aria-live="polite">{filtered.length} {filtered.length === 1 ? 'model' : 'models'}</p>
          {provider && <span translate="no">{providerName(provider)}</span>}
          {!!canClear && <button type="button" onClick={reset}>Clear filters</button>}
        </div>
        {filtered.length ? pricing ? <PricingComparison models={filtered.map(row => row.model)} /> :
          <div ref={grid} className={`catalog-grid${change === 'filter' ? ' site-results' : ''}`} data-changed={change}>
            {filtered.map(({ model, start }) => <ModelCard key={model.id} model={model} choice={start} />)}
          </div> :
          <div className="catalog-empty surface site-fade-in">
            <SearchIcon /><p>{models.length ? 'No models match these filters.' : warning || (loading ? 'Loading models…' : 'No models have been published for your groups yet.')}</p>
            {!!canClear && <button type="button" onClick={reset}>Clear filters</button>}
          </div>}
      </div>
    </div>
  </section>;
}
