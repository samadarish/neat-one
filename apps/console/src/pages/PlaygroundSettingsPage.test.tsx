// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PlaygroundModel, PlaygroundSettings, PlaygroundSettingsUpdate } from '@kineticrouter/portal-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { portalApi } from '../lib/api';
import { playgroundAdminSettingsKey } from '../lib/playground-admin';
import { PlaygroundSettingsPage } from './PlaygroundSettingsPage';

const keyState = vi.hoisted(() => ({
  items: [{ id: '11', name: 'First key' }, { id: '12', name: 'Second key' }, { id: '13', name: 'Empty key' }, { id: '14', name: 'Unavailable catalog' }],
  hasNextPage: false,
  fetchNextPage: vi.fn(),
}));
vi.mock('../lib/auth', () => ({ useAuth: () => ({ user: { id: '7', role: 'admin', status: 'active' }, playgroundEnabled: true }) }));
vi.mock('../lib/playground-queries', () => ({ usePlaygroundKeys: () => ({
  data: { pages: [{ items: keyState.items }] }, isSuccess: true, error: null,
  hasNextPage: keyState.hasNextPage, isFetchingNextPage: false, fetchNextPage: keyState.fetchNextPage, refetch: vi.fn(),
}) }));
vi.mock('../lib/api', async importOriginal => ({ ...await importOriginal<typeof import('../lib/api')>(), portalApi: vi.fn() }));

let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
let persisted: PlaygroundSettings;
let catalogs: Map<string, PlaygroundModel[] | Error | Promise<PlaygroundModel[]>>;
const modelRows = (...ids: string[]) => ids.map(id => ({ id, name: id }));
const writes = () => vi.mocked(portalApi).mock.calls.filter(([, init]) => init?.method === 'PUT');
const rowIds = () => [...host.querySelectorAll('.playground-admin-model span')].map(span => span.textContent);
const row = (id: string) => [...host.querySelectorAll<HTMLElement>('.playground-admin-row')].find(item => item.querySelector('.playground-admin-model span')?.textContent === id)!;
const checkbox = (id: string) => row(id).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
function button(label: string, scope: ParentNode = host) {
  const found = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
const tab = (view: 'key' | 'saved') => host.querySelectorAll<HTMLButtonElement>('.playground-admin-tabs [role="tab"]')[view === 'key' ? 0 : 1]!;
const search = () => host.querySelector<HTMLInputElement>('.playground-admin input[aria-label="Search models"]')!;
const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]');
const nameField = () => dialog()!.querySelector<HTMLInputElement>('input:not([type="month"])')!;
const cutoffField = () => dialog()!.querySelector<HTMLInputElement>('input[type="month"]')!;
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); }
async function render(section = 'Playground') {
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}><PlaygroundSettingsPage /></QueryClientProvider></MemoryRouter>));
  await flush();
  if (section === 'Playground') await click(button(section));
}
async function click(element: HTMLElement) { await act(async () => { element.focus(); element.click(); }); await flush(); }
async function input(element: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush();
}
async function chooseKey(id: string) {
  await act(async () => {
    const select = host.querySelector<HTMLSelectElement>('.playground-admin select')!;
    select.value = id; select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
}
async function configure(id: string) {
  await click(row(id).querySelector<HTMLButtonElement>('button')!);
  await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
}
async function key(element: HTMLElement, value: string, shiftKey = false) {
  await act(async () => { element.dispatchEvent(new KeyboardEvent('keydown', { key: value, shiftKey, bubbles: true, cancelable: true })); });
  await flush();
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  keyState.items = [{ id: '11', name: 'First key' }, { id: '12', name: 'Second key' }, { id: '13', name: 'Empty key' }, { id: '14', name: 'Unavailable catalog' }];
  keyState.hasNextPage = false; keyState.fetchNextPage.mockReset();
  persisted = { revision: 3, playgroundEnabled: true, hiddenModelIds: ['legacy', 'shared'], enabledModelIds: ['legacy', 'shared'], modelIdentities: [
    { modelId: 'archived', name: 'Archived identity' }, { modelId: 'shared', name: 'Existing identity', knowledgeCutoff: '2025-06' },
  ] };
  catalogs = new Map([['11', modelRows('shared', 'alpha')], ['12', modelRows('shared', 'beta')], ['13', []]]);
  catalogs.set('14', new Error('Catalog failed'));
  vi.mocked(portalApi).mockReset().mockImplementation(async (path, init) => {
    if (path === '/admin/model-catalog') return { revision: 1, publishedAt: null, groups: [], warnings: [], changes: ['Group A · 1× → 2×'] };
    if (path === '/admin/model-catalog/refresh') return { revision: 2, publishedAt: new Date().toISOString(), groups: [], warnings: [], changes: [] };
    if (path === '/admin/playground/settings') {
      if (init?.method === 'PUT') {
        const update = JSON.parse(String(init.body)) as PlaygroundSettingsUpdate;
        if (update.revision !== persisted.revision) throw new Error('Settings changed. Reload saved settings.');
        persisted = { ...persisted, ...update, modelIdentities: update.modelIdentities ?? persisted.modelIdentities, revision: persisted.revision + 1 };
      }
      return structuredClone(persisted);
    }
    if (path.startsWith('/admin/playground/models?')) {
      const id = new URLSearchParams(path.split('?')[1]).get('apiKeyId')!;
      const catalog = catalogs.get(id);
      if (catalog instanceof Error) throw catalog;
      return await catalog;
    }
    throw new Error(`Unexpected API request: ${path}`);
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } });
  client.setQueryData(playgroundAdminSettingsKey('7'), structuredClone(persisted));
  client.setQueryData(['session'], { authenticated: true, csrfToken: 'session-one', user: { id: '7', role: 'admin', status: 'active' } });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); client.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('admin model settings', () => {
  it('arranges the selected provider once and keeps later manual edits in the saved website order', async () => {
    const first = 'deepseek-v4-pro', second = 'deepseek-v4.1-flash-1017', third = 'deepseek-v4.1-flash-1214';
    const ids = [first, 'gpt-6-astra', second, 'gpt-6-luna', third];
    const models = ids.map((id, index) => ({
      id, platform: 'openai', public: true, publicPriced: true, addedAt: null, manualRank: index + 1,
      releaseDate: id === first ? '2025-01-01' : undefined,
    }));
    const display = { catalogRevision: 2, revision: 0, models, pins: [] };
    await render('Catalog');
    const api = vi.mocked(portalApi);
    api.mockResolvedValueOnce(display);
    await click(button('Website display'));
    const provider = host.querySelector<HTMLSelectElement>('.display-tools select[aria-label="Provider"]')!;
    const selectProvider = async (id: string) => act(async () => {
      provider.value = id;
      provider.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const rows = () => Array.from(host.querySelectorAll('.display-model strong'), node => node.textContent);
    const dateField = (id: string) => host.querySelector<HTMLInputElement>(`[aria-label="Release date for ${id}"]`)!;
    const control = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
    await selectProvider('deepseek');
    expect(rows()).toEqual([first, second, third]);
    await click(control('Clear release date for ' + first));
    await input(dateField(third), '2026-12-14');
    await input(dateField(second), '2026-10-17');
    expect(rows()).toEqual([first, second, third]);
    await click(button('Arrange by release date'));
    expect(rows()).toEqual([third, second, first]);
    await click(control('Move ' + first + ' up'));
    expect(rows()).toEqual([third, first, second]);
    await selectProvider('');
    const finalOrder = [third, 'gpt-6-astra', first, 'gpt-6-luna', second];
    expect(rows()).toEqual(finalOrder);
    expect(Array.from(host.querySelectorAll('.model-preview li'), li => li.getAttribute('title'))).toEqual(finalOrder.slice(0, 4));
    await click(button('Playground'));
    await click(button('Website display'));
    expect(dateField(third).value).toBe('2026-12-14');
    expect(writes()).toHaveLength(0);
    api.mockResolvedValueOnce({ ...display, revision: 1 });
    await click(button('Save display changes'));
    expect(JSON.parse(String(writes()[0]![1]!.body))).toEqual({
      revision: 0, catalogRevision: 2, badges: [], pins: [], order: finalOrder,
      releases: [{ id: first, releaseDate: null }, { id: third, releaseDate: '2026-12-14' }, { id: second, releaseDate: '2026-10-17' }],
    });
  });

  it('keeps display drafts and Playground edits separate and previews only public priced models', async () => {
    const models = ['alpha', 'beta', 'private', 'unpriced'].map(id => ({
      id, platform: 'openai', addedAt: null, public: id !== 'private', publicPriced: id === 'alpha' || id === 'beta',
    }));
    const display = { revision: 3, catalogRevision: 1, models, pins: ['alpha', 'beta'] };
    await render();
    await chooseKey('11');
    await click(checkbox('alpha'));
    const api = vi.mocked(portalApi);
    api.mockResolvedValueOnce(display);
    await key(button('Playground'), 'Home');
    expect(document.activeElement).toBe(button('Catalog & prices'));
    await key(button('Catalog & prices'), 'ArrowRight');
    await flush();
    const action = (label: string) => host.querySelector<HTMLButtonElement>(`.display-panel button[aria-label="${label}"]`)!;
    const preview = () => Array.from(host.querySelectorAll('.model-preview li'), item => item.getAttribute('title'));
    expect(preview()).toEqual(['alpha', 'beta']);
    await click(action('Pin private'));
    await click(action('Pin unpriced'));
    await click(action('Move beta up'));
    await click(action('Mark beta as new'));
    expect(preview()).toEqual(['beta', 'alpha']);
    await click(button('Playground'));
    expect(checkbox('alpha').checked).toBe(true);
    await click(button('Website display'));
    expect(action('Clear New badge for beta')).toBeTruthy();
    expect(writes()).toHaveLength(0);
    api.mockResolvedValueOnce({ ...display, revision: 4, pins: ['beta', 'alpha', 'private', 'unpriced'] });
    await click(button('Save display changes'));
    await flush();
    expect(writes()).toHaveLength(1);
    expect(writes()[0]![0]).toBe('/admin/model-catalog/display?display=2');
    expect(JSON.parse(String(writes()[0]![1]!.body))).toEqual({
      catalogRevision: 1, revision: 3, pins: ['beta', 'alpha', 'private', 'unpriced'], badges: [{ id: 'beta', enabled: true }],
    });
    expect(button('Save display changes').disabled).toBe(true);
    await click(button('Playground'));
    expect(button('Save settings').disabled).toBe(false);
  });

  it('previews only matching Vision keys and requires a separate confirmation for the displayed count', async () => {
    Object.assign(keyState.items[0]!, { groupId: '1' });
    Object.assign(keyState.items[1]!, { groupId: '2' });
    const path = '/admin/model-catalog/vision';
    const id = '273c86c6-c187-4bf7-921b-f7ee4960a8a4';
    const groups = [{ id: '1', name: 'Standard', apiKeyId: '11', models: [{ model: 'new-chat', platform: 'openai' }] },
      { id: '3', name: 'Private', models: [{ model: 'other-chat', platform: 'openai' }] }];
    const panel = { revision: 1, groups, busy: false };
    const items = [{ groupId: '1', model: 'new-chat', platform: 'openai', status: 'queued' },
      { groupId: '3', model: 'other-chat', platform: 'openai', status: 'skipped' }];
    const batch = { id, items, phase: 'preview', expiresAt: Date.now() + 60000, revision: 1 };
    await render('catalog');
    const api = vi.mocked(portalApi);
    api.mockClear().mockResolvedValueOnce(panel).mockResolvedValueOnce({ ...panel, batch })
      .mockResolvedValueOnce({ ...panel, batch: { ...batch, phase: 'finished', items: [{ ...items[0], status: 'supported' }, items[1]] } });
    await click(button('Vision tests'));
    await flush();
    const choices = host.querySelectorAll<HTMLSelectElement>('.vision-keys select');
    expect(choices[0]?.value).toBe('11');
    expect(choices[0]?.textContent).not.toContain('Second key');
    expect(choices[1]?.disabled).toBe(true);
    expect(api.mock.calls.map(([url]) => url)).toEqual([path]);
    expect(host.textContent).not.toContain('Confirm paid tests');
    await click(button('Save keys and review requests'));
    await flush();
    expect(api.mock.calls.map(([url]) => url)).toEqual([path, path + '/preview']);
    expect(JSON.parse(String(api.mock.calls[1]?.[1]?.body))).toEqual({
      revision: 1, keys: [{ groupId: '1', apiKeyId: '11' }],
      targets: [{ groupId: '1', platform: 'openai', model: 'new-chat' }, { groupId: '3', platform: 'openai', model: 'other-chat' }],
    });
    expect(host.textContent).toContain('1 skipped');
    await click(button('Confirm paid tests (1)'));
    await flush();
    expect(api.mock.calls[2]?.[0]).toBe(path + '/start');
    expect(JSON.parse(String(api.mock.calls[2]?.[1]?.body))).toEqual({ batchId: id, requests: 1, confirmed: true });
    expect(host.textContent).toContain('Vision confirmed');
    expect(host.textContent).not.toContain('Confirm paid tests');
    expect(writes()).toHaveLength(0);
  });

  it('lists all Vision routes but only rechecks a confirmed result when selected', async () => {
    Object.assign(keyState.items[0]!, { groupId: '1' });
    const models = [
      { model: 'gpt-6-astra', platform: 'openai' },
      { model: 'deepseek-v4-pro', platform: 'openai', previous: true },
      { model: 'other', platform: 'openai', previous: false },
    ];
    const panel = { revision: 1, groups: [{ id: '1', name: 'Standard', apiKeyId: '11', models }], busy: false };
    const targets = models.map(model => ({ ...model, groupId: '1' }));
    const batch = {
      id: '273c86c6-c187-4bf7-921b-f7ee4960a8a4', revision: 1, phase: 'preview', expiresAt: Date.now() + 60000,
      items: targets.map(target => ({ ...target, status: 'queued' })),
    };
    await render('catalog');
    const api = vi.mocked(portalApi);
    api.mockClear().mockResolvedValueOnce(panel).mockResolvedValueOnce({ ...panel, batch });
    await click(button('Vision tests'));
    await flush();
    const boxes = Array.from(host.querySelectorAll<HTMLInputElement>('.vision-keys input[type="checkbox"]'));
    expect(boxes.map(box => box.checked)).toEqual([true, false, false]);
    expect(host.textContent).toContain('Vision confirmed');
    expect(host.textContent).toContain('Images unsupported');
    await click(button('All models (3)'));
    expect(boxes.every(box => box.checked)).toBe(true);
    await click(button('Save keys and review requests'));
    await flush();
    expect(JSON.parse(String(api.mock.calls[1]?.[1]?.body)).targets).toEqual(targets);
    expect(button('Confirm paid tests (3)').disabled).toBe(false);
    await click(boxes[0]!);
    expect(host.textContent).not.toContain('Confirm paid tests');
    await click(button('Clear selection'));
    expect(button('Save keys and review requests').disabled).toBe(true);
    await click(boxes[1]!);
    expect(boxes.map(box => box.checked)).toEqual([false, true, false]);
    await click(button('Unverified only (1)'));
    expect(boxes.map(box => box.checked)).toEqual([true, false, false]);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('starts with an explicit key choice and keeps saved models in their own tab', async () => {
    await render('catalog');
    expect(button('Catalog & prices').getAttribute('aria-selected')).toBe('true');
    expect(host.querySelector('.playground-admin')).toBeNull();
    expect(portalApi).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Unpublished changes');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(portalApi).toHaveBeenCalledTimes(1);
    await click(button('Refresh models and prices'));
    expect(host.textContent).toContain('Models and prices refreshed.');
    await click(button('Playground'));
    expect(rowIds()).toEqual([]);
    expect(host.textContent).toContain('Choose a source key to see its models.');
    await chooseKey('11');
    expect(rowIds()).toEqual(['alpha', 'shared']);
    expect(host.textContent).toContain('2 available for this key');
    expect(host.textContent).toContain('2 hidden from Playground');
    expect(host.querySelector('.playground-identity-fields')).toBeNull();
    await click(tab('saved'));
    expect(rowIds()).toEqual(['archived', 'legacy', 'shared']);
    expect(checkbox('archived').checked).toBe(false);
    expect(host.querySelector('.playground-admin select')).toBeNull();
    expect(host.querySelector<HTMLDetailsElement>('.playground-admin-advanced')?.open).toBe(false);
  });

  it('preserves selections and applied identities across keys and submits one combined save', async () => {
    await render(); await chooseKey('11'); await click(checkbox('alpha')); await configure('alpha');
    await input(nameField(), 'Alpha identity'); await click(button('Apply'));
    expect(dialog()).toBeNull(); expect(writes()).toHaveLength(0);
    expect(document.activeElement).toBe(row('alpha').querySelector('button'));
    await chooseKey('12');
    expect(rowIds()).toEqual(['beta', 'shared']); expect(checkbox('shared').checked).toBe(true);
    await click(tab('saved'));
    expect(rowIds()).toEqual(['alpha', 'archived', 'legacy', 'shared']);
    expect(row('alpha').textContent).toContain('Unsaved changes');
    await click(tab('key')); await chooseKey('11');
    expect(checkbox('alpha').checked).toBe(true);
    await configure('alpha'); expect(nameField().value).toBe('Alpha identity'); await click(button('Cancel'));
    await click(button('Save settings'));
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(String(writes()[0]![1]!.body))).toEqual({ revision: 3, playgroundEnabled: true,
      enabledModelIds: ['legacy', 'shared'], hiddenModelIds: ['alpha', 'legacy', 'shared'], modelIdentities: [
        { modelId: 'alpha', name: 'Alpha identity' }, { modelId: 'archived', name: 'Archived identity' },
        { modelId: 'shared', name: 'Existing identity', knowledgeCutoff: '2025-06' },
      ],
    });
    expect(button('Save settings').disabled).toBe(true);
    expect(row('alpha').textContent).not.toContain('Unsaved changes');
  });

  it('ignores late catalogs and keeps the current key isolated through empty and failed discovery', async () => {
    let finish!: (models: PlaygroundModel[]) => void;
    catalogs.set('11', new Promise(resolve => { finish = resolve; }));
    await render(); await chooseKey('11');
    expect(rowIds()).toEqual([]); expect(host.textContent).toContain('Loading model catalog');
    await chooseKey('12'); await click(checkbox('beta'));
    await act(async () => finish(modelRows('alpha', 'shared'))); await flush();
    expect(rowIds()).toEqual(['beta', 'shared']);
    await chooseKey('13'); expect(rowIds()).toEqual([]);
    expect(host.textContent).toContain('No models are available through this key.');
    await chooseKey('14'); expect(rowIds()).toEqual([]); expect(host.textContent).toContain('Catalog failed');
    catalogs.set('14', modelRows('recovered')); await click(button('Try again'));
    expect(rowIds()).toEqual(['recovered']); expect(writes()).toHaveLength(0);
    await click(tab('saved')); expect(checkbox('beta').checked).toBe(true);
  });

  it('resets search on key and tab changes and retains deselected rows until saved', async () => {
    await render(); await chooseKey('11'); await input(search(), ' ALPHA ');
    expect(rowIds()).toEqual(['alpha']);
    await chooseKey('12'); expect(search().value).toBe(''); expect(rowIds()).toEqual(['beta', 'shared']);
    await input(search(), 'missing'); expect(rowIds()).toEqual([]);
    await click(tab('saved')); expect(search().value).toBe('');
    await click(checkbox('legacy')); expect(rowIds()).toContain('legacy'); expect(checkbox('legacy').checked).toBe(false);
    await input(search(), 'archived'); expect(rowIds()).toEqual(['archived']);
    await click(tab('key')); expect(search().value).toBe(''); expect(rowIds()).toEqual(['beta', 'shared']);
    await click(tab('saved')); await click(button('Save settings'));
    expect(rowIds()).toEqual(['archived', 'legacy', 'shared']);
    expect(persisted.hiddenModelIds).toEqual(['shared']);
  });

  it('supports saved identities and manual model entry without an active key', async () => {
    keyState.items = []; await render();
    expect(host.textContent).toContain('No active keys found.');
    await click(tab('saved')); await configure('archived');
    expect(nameField().value).toBe('Archived identity');
    await input(nameField(), 'Updated archived identity'); await click(button('Apply'));
    const advanced = host.querySelector<HTMLDetailsElement>('.playground-admin-advanced')!;
    await click(advanced.querySelector('summary')!);
    await input(host.querySelector<HTMLInputElement>('input[placeholder="provider/model-id"]')!, 'manual/model');
    await click(button('Hide'));
    expect(checkbox('manual/model').checked).toBe(true);
    await click(tab('key')); expect(rowIds()).toEqual([]);
    await click(tab('saved')); await click(button('Save settings'));
    expect(persisted.hiddenModelIds).toContain('manual/model');
    expect(persisted.enabledModelIds).not.toContain('archived');
    expect(persisted.modelIdentities).toContainEqual({ modelId: 'archived', name: 'Updated archived identity' });
  });

  it('discards dialog edits on Cancel, Escape, and backdrop dismissal and restores focus', async () => {
    await render(); await click(tab('saved'));
    for (const dismissal of ['cancel', 'escape', 'backdrop']) {
      await configure('shared'); expect(document.activeElement).toBe(nameField());
      expect(dialog()!.closest('form')).toBeNull();
      await input(nameField(), 'Discard this');
      if (dismissal === 'cancel') await click(button('Cancel'));
      else if (dismissal === 'escape') await key(nameField(), 'Escape');
      else await click(host.querySelector<HTMLButtonElement>('.modal-backdrop')!);
      expect(dialog()).toBeNull(); expect(document.activeElement).toBe(row('shared').querySelector('button'));
      expect(button('Save settings').disabled).toBe(true);
    }
    await configure('shared'); expect(nameField().value).toBe('Existing identity'); expect(cutoffField().value).toBe('2025-06');
    expect(writes()).toHaveLength(0);
  });

  it('stages clearing identity independently from model enablement', async () => {
    await render(); await click(tab('saved')); await configure('archived');
    await click(button('Clear identity')); await click(button('Apply'));
    expect(rowIds()).toContain('archived'); expect(checkbox('archived').checked).toBe(false);
    expect(row('archived').textContent).toContain('Unsaved changes'); expect(writes()).toHaveLength(0);
    await click(button('Save settings'));
    expect(rowIds()).not.toContain('archived'); expect(persisted.enabledModelIds).toEqual(['legacy', 'shared']);
    expect(persisted.modelIdentities.map(identity => identity.modelId)).toEqual(['shared']);
  });

  it('blocks an incomplete native cutoff until corrected or explicitly cleared', async () => {
    await render(); await click(tab('saved')); await configure('shared');
    const field = cutoffField();
    Object.defineProperty(field, 'validity', { configurable: true, value: { badInput: true, valid: false } });
    await input(field, ''); await click(button('Apply'));
    expect(dialog()).not.toBeNull(); expect(dialog()!.textContent).toContain('enter a complete month and year');
    expect(document.activeElement).toBe(field); expect(writes()).toHaveLength(0);
    Reflect.deleteProperty(field, 'validity');
    await click(button('Clear identity')); expect(field.value).toBe(''); await click(button('Apply'));
    await configure('shared'); expect(nameField().value).toBe(''); expect(cutoffField().value).toBe('');
    await click(button('Cancel')); await click(button('Save settings'));
    expect(persisted.modelIdentities.map(identity => identity.modelId)).toEqual(['archived']);
  });

  it('keeps validation errors inside the dialog without staging invalid identity names', async () => {
    await render(); await chooseKey('11'); await configure('alpha');
    await input(nameField(), 'Invalid\u2028name'); await click(button('Apply'));
    expect(dialog()!.textContent).toContain('Use a single-line identity name.'); expect(document.activeElement).toBe(nameField());
    await click(button('Cancel')); expect(button('Save settings').disabled).toBe(true); expect(writes()).toHaveLength(0);
  });

  it('supports keyboard tabs and traps dialog focus', async () => {
    await render(); await key(tab('key'), 'ArrowRight');
    expect(tab('saved').getAttribute('aria-selected')).toBe('true'); expect(document.activeElement).toBe(tab('saved'));
    await key(tab('saved'), 'Home'); expect(tab('key').getAttribute('aria-selected')).toBe('true');
    await key(tab('key'), 'End'); await configure('shared');
    const close = dialog()!.querySelector<HTMLButtonElement>('.icon-button')!;
    const apply = button('Apply'); await act(async () => apply.focus()); await key(apply, 'Tab');
    expect(document.activeElement).toBe(close); await key(close, 'Tab', true); expect(document.activeElement).toBe(apply);
  });

  it('preserves pending changes on conflict and resets them after reloading saved settings', async () => {
    await render(); await chooseKey('11'); await click(checkbox('alpha'));
    persisted = { ...persisted, revision: 4, enabledModelIds: ['beta'], hiddenModelIds: ['beta'] };
    await click(button('Save settings')); expect(button('Save settings').disabled).toBe(true);
    expect(checkbox('alpha').checked).toBe(true); expect(host.textContent).toContain('Reload saved settings');
    await click(tab('saved')); expect(rowIds()).toContain('alpha');
    await click(button('Reload saved'));
    expect(rowIds()).toEqual(['archived', 'beta', 'shared']); expect(checkbox('beta').checked).toBe(true);
    expect(checkbox('shared').checked).toBe(false); expect(host.querySelector('.playground-model-unsaved')).toBeNull();
  });

  it('keeps the hide limit while leaving configuration available', async () => {
    persisted = { ...persisted, hiddenModelIds: Array.from({ length: 500 }, (_, index) => `model-${index}`) };
    client.setQueryData(playgroundAdminSettingsKey('7'), structuredClone(persisted));
    await render(); await chooseKey('11');
    expect(checkbox('alpha').disabled).toBe(true);
    await configure('alpha'); await input(nameField(), 'Identity only'); await click(button('Apply'));
    await click(button('Save settings'));
    expect(persisted.hiddenModelIds).toHaveLength(500);
    expect(persisted.modelIdentities).toContainEqual({ modelId: 'alpha', name: 'Identity only' });
  });

  it('hides a catalog when its key is unavailable and can recover through key pagination', async () => {
    await render(); await chooseKey('11'); await click(checkbox('alpha'));
    keyState.items = []; keyState.hasNextPage = true; await render();
    expect(rowIds()).toEqual([]); expect(host.textContent).toContain('Key unavailable. Choose another key.');
    keyState.fetchNextPage.mockImplementation(() => { keyState.items = [{ id: '11', name: 'First key' }]; keyState.hasNextPage = false; });
    await click(button('Load more keys')); await render();
    expect(rowIds()).toEqual(['alpha', 'shared']); expect(checkbox('alpha').checked).toBe(true);
    expect(keyState.fetchNextPage).toHaveBeenCalledTimes(1); expect(writes()).toHaveLength(0);
  });

  it('applies a cutoff-only edit without enabling its model', async () => {
    await render(); await click(tab('saved')); await configure('archived');
    await input(nameField(), ''); await input(cutoffField(), '2026-07'); await click(button('Apply'));
    expect(writes()).toHaveLength(0); expect(checkbox('archived').checked).toBe(false);
    await configure('archived'); expect(cutoffField().value).toBe('2026-07'); await click(button('Cancel'));
    await click(button('Save settings'));
    expect(persisted.enabledModelIds).toEqual(['legacy', 'shared']);
    expect(persisted.modelIdentities).toContainEqual({ modelId: 'archived', knowledgeCutoff: '2026-07' });
  });
});
