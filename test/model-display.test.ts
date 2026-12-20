import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CatalogSnapshot, type DisplayUpdate, type ReviewedModel } from '@kineticrouter/portal-contract';
import { adminDisplay, recordPublication, visibleDisplay } from '../apps/bff/src/catalog/display';
import { SnapshotStore } from '../apps/bff/src/catalog/store';
import { visibleCatalog } from '../apps/bff/src/catalog/views';
import { filterModels, homepageModels, listModels, type CatalogFilters } from '../apps/site/data/live-models';

const offer = (id: string, ready = true): ReviewedModel => ({
  id, platform: 'openai', ready, chat: true, mode: 'token', source: 'channel',
  check: { status: 'unverified', components: [] }, conditions: [],
  tiers: [{ label: '', min: null, max: null, rates: { input: '2' } }],
});
function snapshot(revision: number, standard: string[], privateIds: string[] = []): CatalogSnapshot {
  return { revision, publishedAt: null, groups: [standard, privateIds].map((ids, index) => ({
    id: String(index + 1), public: index === 0, name: index ? 'Restricted' : 'Standard',
    multiplier: '1', platform: 'openai', configDigest: 'test', models: ids.map(id => offer(id)),
  })) };
}
const start = Date.parse('2026-12-01T10:00:00Z');
const day = 86400000;
const filters: CatalogFilters = { provider: '', group: '', billing: '', search: '', capabilities: [] };
afterEach(() => { vi.useRealTimers(); });

describe('website model display', () => {
  it('uses release dates only for undated arrivals and keeps Recommended independent of Newly added', () => {
    const data = visibleCatalog(snapshot(1, ['a', 'b', 'c', 'd', 'e', 'f', 'g']));
    data.display = [
      { id: 'a', manualRank: 4, addedAt: null, releaseDate: '2026-12-14' },
      { id: 'b', manualRank: 3, addedAt: null, releaseDate: '2026-10-17' },
      { id: 'c', manualRank: 2, addedAt: null, releaseDate: '2026-12-14' },
      { id: 'd', manualRank: 7, addedAt: null, pinRank: 1 },
      { id: 'e', manualRank: 1, addedAt: null },
      { id: 'f', manualRank: 6, addedAt: '2026-11-11T10:00:00.000Z', releaseDate: '2025-01-01' },
      { id: 'g', manualRank: 5, addedAt: '2026-11-01T10:00:00.000Z' },
    ];
    const models = listModels(data);
    const ids = (order: 'recommended' | 'newest' | 'name') => filterModels(models, filters, order).map(m => m.model.id);
    expect(ids('recommended')).toEqual(['d', 'e', 'c', 'b', 'a', 'g', 'f']);
    expect(ids('newest')).toEqual(['f', 'g', 'c', 'a', 'b', 'e', 'd']);
    expect(ids('name')).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(homepageModels(models).map(item => item.id)).toEqual(['d', 'e', 'c', 'b']);
  });

  it('keeps an edited legacy order across restarts, price changes, route removal and restoration', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'model-display-'));
    const file = join(directory, 'catalog.json');
    const ids = (s: CatalogSnapshot) => filterModels(listModels(visibleCatalog(s, undefined, undefined, '2')),
      filters, 'recommended').map(m => m.model.id);
    try {
      const legacy = snapshot(4, ['beta', 'alpha', 'charlie'], ['private', 'beta']);
      await writeFile(file, JSON.stringify(legacy));
      const store = new SnapshotStore(file);
      expect(ids(await store.read())).toEqual(['alpha', 'beta', 'charlie']);
      const saved = await store.saveDisplay({
        catalogRevision: 4, revision: 0, pins: ['beta'], badges: [],
        order: ['private', 'charlie', 'alpha', 'beta'],
        releases: [{ id: 'charlie', releaseDate: '2024-02-29' }, { id: 'private', releaseDate: '2026-01-23' }],
      });
      expect(saved.publishedAt).toBeNull();
      expect(saved.groups).toEqual(legacy.groups);
      const reopened = new SnapshotStore(file);
      const feed = visibleCatalog(await reopened.read(), undefined, undefined, '2');
      expect(feed.display?.find(row => row.id === 'charlie')).toMatchObject({
        releaseDate: '2024-02-29', manualRank: 1, addedAt: null, newUntil: undefined,
      });
      expect(JSON.stringify(feed)).not.toMatch(/private|2026-01-23/);
      expect(ids(saved)).toEqual(['beta', 'charlie', 'alpha']);
      const reduced = await reopened.publish(snapshot(4, ['alpha', 'delta'], ['private']));
      expect(ids(reduced)).toEqual(['delta', 'alpha']);
      expect(adminDisplay(reduced).pins).toEqual([]);
      await reopened.saveDisplay({ catalogRevision: 5, revision: 1, pins: [], badges: [], order: ['delta', 'alpha', 'private'] });
      const restored = snapshot(5, ['beta', 'alpha', 'charlie', 'delta'], ['private']);
      restored.groups[0]!.multiplier = '3';
      const latest = await reopened.publish(restored);
      expect(ids(latest)).toEqual(['beta', 'delta', 'alpha', 'charlie']);
      expect(adminDisplay(latest).models.find(m => m.id === 'charlie')).toMatchObject({
        releaseDate: '2024-02-29', addedAt: null, newUntil: undefined,
      });
      const fresh = await reopened.publish(snapshot(6, ['alpha', 'charlie', 'beta', 'delta', 'zulu', 'echo'], ['private']));
      expect(ids(fresh)).toEqual(['beta', 'echo', 'zulu', 'delta', 'alpha', 'charlie']);
      const moved = await reopened.saveDisplay({
        catalogRevision: 7, revision: 2, pins: ['beta'], badges: [],
        order: ['delta', 'alpha', 'beta', 'charlie', 'private', 'zulu', 'echo'],
        releases: [{ id: 'charlie', releaseDate: null }],
      });
      expect(ids(moved)).toEqual(['beta', 'delta', 'alpha', 'charlie', 'zulu', 'echo']);
      expect(adminDisplay(moved).models.find(m => m.id === 'charlie')?.releaseDate).toBeUndefined();
    } finally {
      await unlink(file);
      await rmdir(directory);
    }
  });

  it('baselines existing IDs, promotes the first public appearance, and retains dates when routes change', () => {
    vi.useFakeTimers({ now: start });
    const legacy = snapshot(4, ['old'], ['private']);
    legacy.groups[0]!.models.push(offer('waiting', false));
    expect(adminDisplay(legacy).models).toMatchObject([{ id: 'old', addedAt: null }, { id: 'private', addedAt: null }]);
    expect(adminDisplay(legacy).models.every(m => !m.newUntil)).toBe(true);
    const published = snapshot(5, ['old', 'private', 'waiting'], ['old', 'private']);
    published.display = recordPublication(legacy, published, new Date(start).toISOString());
    const stamp = new Date(start).toISOString();
    expect(adminDisplay(published).models.map(m => m.addedAt)).toEqual([null, stamp, stamp]);
    const removed = snapshot(6, ['old']);
    removed.display = recordPublication(published, removed, new Date(start + day).toISOString());
    const restored = snapshot(7, ['old', 'private', 'waiting']);
    restored.display = recordPublication(removed, restored, new Date(start + day * 2).toISOString());
    expect(adminDisplay(restored).models.map(m => m.addedAt)).toEqual([null, stamp, stamp]);
    vi.setSystemTime(start + day * 7);
    expect(adminDisplay(restored).models.every(m => !m.newUntil)).toBe(true);
  });

  it('merges display saves with pricing refreshes, scopes pins to visible IDs and expires manual labels', async () => {
    vi.useFakeTimers({ now: start });
    const store = new SnapshotStore();
    const initial = await store.publish(snapshot(0, ['alpha', 'beta'], ['secret', 'beta']));
    const change: DisplayUpdate = { revision: 0, catalogRevision: 1, pins: ['secret', 'beta', 'alpha'], badges: [{ id: 'beta', enabled: false }] };
    const saved = await store.saveDisplay(change);
    expect(saved.revision).toBe(1);
    expect(saved.publishedAt).toBe(initial.publishedAt);
    expect(saved.groups).toEqual(initial.groups);
    expect(adminDisplay(saved).revision).toBe(1);
    await expect(store.saveDisplay(change)).rejects.toMatchObject({ status: 409 });
    await expect(store.saveDisplay({ ...change, revision: 1, pins: ['missing'] })).rejects.toMatchObject({ status: 409 });
    await expect(store.saveDisplay({ ...change, revision: 1, badges: [{ id: 'missing', enabled: true }] })).rejects.toMatchObject({ status: 409 });
    vi.setSystemTime(start + day);
    const refreshed = await store.publish({ ...initial, groups: snapshot(1, ['alpha', 'beta', 'charlie'], ['secret', 'beta']).groups });
    await expect(store.saveDisplay({ ...change, revision: 1 })).rejects.toMatchObject({ status: 409 });
    const publicData = visibleCatalog(refreshed, undefined, undefined, '2');
    expect(JSON.stringify(publicData)).not.toContain('secret');
    expect(publicData.display?.find(m => m.id === 'beta')).toMatchObject({ pinRank: 1, newUntil: undefined });
    expect(publicData.display?.find(m => m.id === 'alpha')).toMatchObject({ pinRank: 2, addedAt: new Date(start).toISOString() });
    const subscriber = visibleCatalog(refreshed, { groups: [{ id: 2 }], rates: {} }, undefined, '2');
    expect(subscriber.display?.map(m => [m.id, m.pinRank])).toEqual([['secret', 1], ['beta', 2]]);
    vi.setSystemTime(start + day * 9);
    const marked = await store.saveDisplay({ ...change, catalogRevision: 2, revision: 1, badges: [{ id: 'beta', enabled: true }] });
    const dates = () => visibleDisplay(marked, new Set(['beta']))[0]!;
    expect(dates().addedAt).toBe(new Date(start).toISOString());
    expect(dates().newUntil).toBe(new Date(start + day * 16).toISOString());
    vi.setSystemTime(start + day * 16);
    expect(dates().newUntil).toBeUndefined();
  });

  it('keeps catalog sorts independent from code examples and fills all four homepage slots from one provider', () => {
    const feed = visibleCatalog(snapshot(1, ['gpt-a', 'gpt-b', 'gpt-c', 'gpt-d', 'gpt-e']));
    feed.display = [
      { id: 'gpt-e', pinRank: 1, addedAt: null }, { id: 'gpt-d', pinRank: 2, addedAt: null },
      { id: 'gpt-c', addedAt: '2026-12-02T00:00:00.000Z' }, { id: 'gpt-b', addedAt: '2026-12-01T00:00:00.000Z' },
    ];
    feed.groups[0]!.models.at(-1)!.tiers = [];
    const models = listModels(feed);
    expect(models[0]?.id).toBe('gpt-a');
    const sorted = (order: 'recommended' | 'newest' | 'name') => filterModels(models, filters, order).map(match => match.model.id);
    expect(sorted('recommended')).toEqual(['gpt-e', 'gpt-d', 'gpt-c', 'gpt-b', 'gpt-a']);
    expect(sorted('newest')).toEqual(['gpt-c', 'gpt-b', 'gpt-a', 'gpt-d', 'gpt-e']);
    expect(sorted('name')).toEqual(['gpt-a', 'gpt-b', 'gpt-c', 'gpt-d', 'gpt-e']);
    expect(homepageModels(models).map(m => m.id)).toEqual(['gpt-d', 'gpt-c', 'gpt-b', 'gpt-a']);
    expect(models[0]?.id).toBe('gpt-a');
  });
});
