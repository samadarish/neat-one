// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelCard } from '../apps/site/components/model-card';
import { ModelCatalog } from '../apps/site/components/model-catalog';
import { SiteNoticeProvider } from '../apps/site/components/site-notices';
import { useCatalog } from '../apps/site/components/live-catalog';
import { listModels } from '../apps/site/data/live-models';
import type { PublishedCatalog } from '@kineticrouter/portal-contract';

vi.mock('../apps/site/components/site-link', () => ({ SiteLink: () => null }));
vi.mock('../apps/site/components/support-notifications', () => ({ SupportNotifications: () => null }));
vi.mock('../apps/site/components/provider-logo', () => ({ ProviderLogo: () => null, providerLabel: (id: string) => id }));
vi.mock('../apps/site/components/live-catalog', () => ({
  CatalogNotice: () => null,
  useCatalog: vi.fn(() => ({ data, models: listModels(data), loading: false, warning: '' })),
}));

const data: PublishedCatalog = {
  revision: 1, publishedAt: null, groups: ['openai', 'gemini'].map((platform, index) => ({
    id: String(index + 1), name: platform, platform, models: [{
      id: platform + '/example', platform, chat: true, mode: 'token', conditions: [],
      appliedMultiplier: '1.5', vision: index === 0,
      tiers: [{ label: '', min: null, max: null, rates: { input: String(index + 1), output: '3' } }],
    }],
  })),
};
let host: HTMLDivElement;
let root: Root;
const writeText = vi.fn(async (_id: string) => {});
const get = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const click = (node: HTMLElement) => act(async () => { node.click(); });
const sort = async (value: string) => {
  const select = get('select[aria-label="Sort by"]') as HTMLSelectElement;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
};

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<ModelCatalog />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.mocked(useCatalog).mockReset();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('catalog interactions', () => {
  it('shows the chosen group without a count and switches the whole price when filtered', async () => {
    const first = data.groups[0]!;
    const alternate = {
      ...first, id: '3', name: 'Priority',
      models: [{ ...first.models[0]!, appliedMultiplier: '3',
        tiers: [{ label: '', min: null, max: null, rates: { input: '2', output: '6' } }] }],
    };
    const catalog = { ...data, groups: [first, alternate] };
    vi.mocked(useCatalog).mockReturnValue({ data: catalog, models: listModels(catalog), loading: false, warning: '' });
    await act(async () => root.render(<ModelCatalog />));
    expect(host.querySelectorAll('.model-card')).toHaveLength(1);
    expect(get('.mc-group').textContent).not.toMatch(/\+\d/);
    expect(get('.mc-group strong').textContent).toBe('openai');
    expect(get('.mc-factor').textContent).toBe('1.5×');
    const rates = () => Array.from(host.querySelectorAll('.mc-rates dd'), node => node.textContent);
    expect(rates()).toEqual(['$1', '$3', '—']);
    expect(host.querySelectorAll('.mc-rates dd small')).toHaveLength(2);
    const group = get('select[aria-label="Group"]') as HTMLSelectElement;
    await act(async () => {
      group.value = alternate.id;
      group.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(get('.mc-group strong').textContent).toBe('Priority');
    expect(get('.mc-factor').textContent).toBe('3×');
    expect(rates()).toEqual(['$2', '$6', '—']);
  });

  it('shows the exact API ID once as the heading and copies it without the display name or badges', async () => {
    const model = listModels(data).find(item => item.offers[0]?.model.vision)!;
    await act(async () => root.render(<ModelCard model={{ ...model, name: 'Friendly name', newUntil: '2030-01-01T00:00:00Z' }} />));
    expect(get('.mc-identity .mc-group strong').textContent).toBe('openai');
    expect(get('.mc-identity .mc-new').textContent).toBe('New');
    expect(get('.mc-identity .mc-vision').textContent).toBe('Vision');
    expect(get('h3').textContent).toBe(model.id);
    expect(get('article').textContent).not.toContain('Friendly name');
    expect(get('article').textContent!.split(model.id)).toHaveLength(2);
    expect(get('article').getAttribute('aria-labelledby')).toBe(get('h3').id);
    await click(get('.mc-copy'));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(model.id);
  });

  it('copies once from anywhere on the card and replaces the previous notice until it expires', async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<SiteNoticeProvider><ModelCatalog /></SiteNoticeProvider>));
    const cards = host.querySelectorAll<HTMLElement>('.model-card');
    const ids = Array.from(cards, card => card.querySelector('h3')!.textContent);
    await click(cards[0]!.querySelector('h3')!);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(ids[0]);
    expect(get('.public-notice strong').textContent).toBe('Copied');
    expect(get('.public-notice span').textContent).toBe(ids[0]);
    await act(async () => { vi.advanceTimersByTime(1800); });
    await click(cards[1]!.querySelector<HTMLElement>('.mc-rates dd')!);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith(ids[1]);
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(host.querySelectorAll('.public-notice')).toHaveLength(1);
    expect(get('.public-notice span').textContent).toBe(ids[1]);
    await act(async () => { vi.advanceTimersByTime(1600); });
    expect(get('.public-notice')).toBeNull();
  });

  it('reports a blocked copy and keeps the ID available for manual selection', async () => {
    writeText.mockRejectedValueOnce(new Error('Blocked'));
    await act(async () => root.render(<SiteNoticeProvider><ModelCatalog /></SiteNoticeProvider>));
    await click(get('.model-card'));
    expect(get('.mc-copy').dataset.copy).toBe('failed');
    expect(get('.public-notice strong').textContent).toBe('Copy failed');
    expect(get('.public-notice span').textContent).toBe(get('h3').textContent);
    await click(get('.public-notice button'));
    expect(get('.public-notice')).toBeNull();
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it('keeps one sliding selection, the confirmed text-only badge and copy feedback', async () => {
    const indicator = get('.catalog-providers .site-indicator');
    expect(indicator).toBeTruthy();
    expect(host.querySelectorAll('.mc-vision')).toHaveLength(1);
    expect(get('.mc-vision').textContent).toBe('Vision');
    expect(get('.mc-vision').children).toHaveLength(0);
    await click(get('[data-provider="openai"]'));
    expect(get('.catalog-providers .site-indicator')).toBe(indicator);
    expect(get('.catalog-providers [data-active]').dataset.provider).toBe('openai');
    expect(get('.site-results').hasAttribute('data-changed')).toBe(true);
    expect(host.querySelectorAll('.model-card')).toHaveLength(1);
    expect(host.querySelector('.model-card a, .model-card footer, .mc-all, .model-card [aria-expanded]')).toBeNull();
    expect(get('.mc-id button').getAttribute('aria-label')).toBe('Copy ID');
    expect(get('.mc-factor').textContent).toBe('1.5×');
    await click(get('.mc-copy'));
    expect(writeText).toHaveBeenCalledWith('openai/example');
    expect(get('.mc-copy .site-swap').dataset.swap).toBe('in');
    expect(get('.mc-copy-hint').textContent).toBe('Copied');
    await click(get('[data-provider="gemini"]'));
    expect(get('.mc-vision')).toBeNull();
  });

  it('realigns scrolled results with the sticky filters without moving an already visible or mobile catalog', async () => {
    const panel = get('.catalog-layout');
    const scrollIntoView = vi.fn();
    Object.assign(panel, { scrollIntoView });
    panel.style.scrollMarginTop = '112px';
    const bounds = vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 135));
    await click(get('[data-provider="openai"]'));
    expect(scrollIntoView).not.toHaveBeenCalled();

    bounds.mockReturnValue(new DOMRect(0, -224));
    await click(get('[data-provider="gemini"]'));
    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'start', behavior: 'instant' });
    expect(get('.mc-title').textContent).toBe('gemini/example');
    await click(get('.catalog-features input'));
    expect(scrollIntoView).toHaveBeenCalledTimes(2);

    panel.style.scrollMarginTop = '0px';
    await click(get('.catalog-providers button'));
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it('keeps independent Vision phases when sorted and displays a release date without a reference profile', async () => {
    const models = listModels(data);
    for (const model of models) model.offers[0]!.model.vision = true;
    models[0]!.releaseDate = '2026-12-14';
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const renderModels = () => act(async () => root.render(models.map(model => <ModelCard key={model.id} model={model} />)));
    await renderModels();
    expect(get('time').getAttribute('datetime')).toBe('2026-12-14');
    expect(get('time').textContent).toMatch(/Dec.*14.*2026|14.*Dec.*2026/);
    expect(host.querySelectorAll('time')).toHaveLength(1);
    const phases = () => Array.from(host.querySelectorAll<HTMLElement>('.mc-vision'),
      badge => Number(badge.style.getPropertyValue('--vision-phase')));
    const initial = phases();
    expect(initial).toHaveLength(2);
    expect(initial[0]).not.toEqual(initial[1]);
    models.reverse();
    await renderModels();
    expect(phases()).toEqual(initial.reverse());
  });

  it('fades the grid as one unit, keeps card state, cancels rapid sorts and honors reduced motion', async () => {
    const grid = get('.catalog-grid');
    const animate = vi.fn(() => ({ cancel: vi.fn() }));
    Object.assign(grid, { animate });
    const cards = Array.from(grid.children);
    const moveCard = vi.fn();
    cards.forEach(card => Object.assign(card, { animate: moveCard }));
    await click(get('.mc-copy'));
    await sort('input');
    expect(grid.firstElementChild).toBe(cards[1]);
    expect(grid.dataset.changed).toBe('sort');
    expect(grid.classList.contains('site-results')).toBe(false);
    expect(animate).toHaveBeenCalledWith([{ opacity: 0.25 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
    expect(cards[0]!.querySelector('.mc-copy')?.getAttribute('data-copy')).toBe('copied');
    expect(moveCard).not.toHaveBeenCalled();
    await sort('name');
    expect(animate.mock.results[0]!.value.cancel).toHaveBeenCalledOnce();
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    await sort('input');
    expect(grid.firstElementChild).toBe(cards[1]);
    expect(animate).toHaveBeenCalledTimes(2);
    expect(animate.mock.results[1]!.value.cancel).toHaveBeenCalledOnce();
    expect(get('.catalog-preview')).toBeNull();
  });

  it('keeps filters separate from the sort fade and works without Web Animations', async () => {
    const grid = get('.catalog-grid');
    await sort('input');
    expect(grid.firstElementChild?.querySelector('code')?.textContent).toBe('openai/example');
    const cancel = vi.fn();
    const animate = vi.fn(() => ({ cancel }));
    Object.assign(grid, { animate });
    await click(get('[data-provider="openai"]'));
    expect(animate).not.toHaveBeenCalled();
    await sort('recommended');
    expect(animate).toHaveBeenCalledOnce();
    await click(get('[data-provider="openai"]'));
    expect(cancel).toHaveBeenCalledOnce();
    expect(animate).toHaveBeenCalledOnce();
    expect(grid.children).toHaveLength(2);
  });
});
