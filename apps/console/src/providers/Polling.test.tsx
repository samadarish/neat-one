// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, type QueryKey } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Upstream } from '@kineticrouter/portal-contract/upstreams';
import { PortalApiError, portalApi } from '../lib/api';
import { BACKGROUND_READ, backgroundReadMs, readAgainMs, syncFollowMs, touchedBy, upstreamKeys, useSyncUpstream, useTestRoutes, useUpstreams } from './lib/upstreams';
import { sampleUpstream } from './test-fixtures';

/**
 * How often the provider list and a provider's page read again, and which
 * reads a change loads again. A sync is followed only while the server says
 * it runs, with a back-off and an end; background syncs bring one read again
 * shortly after they are due; a change reloads only what it can alter.
 * Nothing here reaches the network: portalApi answers from the data below.
 */

vi.mock('../lib/api', async importOriginal => ({ ...await importOriginal<object>(), portalApi: vi.fn() }));

const NOW = Date.UTC(2026, 11, 8, 12);
const at = (ms: number) => new Date(NOW + ms).toISOString();
const waiting: Upstream = { ...sampleUpstream('wait-1', 'Waiting Panel', 'sub2api'), auth: { method: 'browser_session', account: null, connectedAt: null, state: 'needs_connect', reason: null }, lastSync: { status: 'never', at: null, message: null, dataFrom: null } };
const syncing: Upstream = { ...sampleUpstream('sync-1', 'Syncing Panel'), syncing: true, lastSync: { status: 'never', at: null, message: null, dataFrom: null } };

let client: QueryClient, root: Root, host: HTMLDivElement;
let list: Upstream[];
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  list = [waiting];
  vi.mocked(portalApi).mockReset().mockImplementation(async (path: string) => {
    if (path === '/admin/upstreams') return list;
    if (path.endsWith('/sync') || path.endsWith('/routes/test')) return {};
    return new Promise(() => undefined);
  });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); client.clear(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function List() { useUpstreams(); return null; }
async function showList() {
  await act(async () => root.render(<QueryClientProvider client={client}><List /></QueryClientProvider>));
  await flush(); await flush();
}
/** The list's read-again interval as React Query works it out now. */
function interval(): number | false | undefined {
  const query = client.getQueryCache().find({ queryKey: upstreamKeys.list })!;
  const option = query.observers[0]!.options.refetchInterval;
  return typeof option === 'function' ? option(query) : option;
}

describe('following a sync', () => {
  it('backs off from every second to every 5 s, then stops after 3 minutes', () => {
    expect([0, 9_999, 10_000, 29_999, 30_000, 179_999].map(syncFollowMs)).toEqual([1_000, 1_000, 2_000, 2_000, 5_000, 5_000]);
    expect(syncFollowMs(180_000)).toBe(false);
  });

  it('does not poll for a provider waiting for Connect, whose first sync never comes', async () => {
    await showList();
    expect(interval()).toBe(false);
  });

  it('follows a sync the server says runs, backing off over time, and stops when it ends', async () => {
    list = [waiting, syncing];
    await showList();
    expect(interval()).toBe(1_000);
    vi.setSystemTime(NOW + 15_000);
    expect(interval()).toBe(2_000);
    vi.setSystemTime(NOW + 60_000);
    expect(interval()).toBe(5_000);
    // A sync stuck for more than 3 minutes is no longer followed.
    vi.setSystemTime(NOW + 181_000);
    expect(interval()).toBe(false);
    // Once it ends, the next sync is followed from the start again.
    // (The server answers the same from now on: the end of a sync reads the list again.)
    list = [waiting, { ...syncing, syncing: false }];
    await act(async () => { client.setQueryData(upstreamKeys.list, list); });
    expect(interval()).toBe(false);
    list = [waiting, syncing];
    await act(async () => { client.setQueryData(upstreamKeys.list, list); });
    expect(interval()).toBe(1_000);
  });

  it('loads the reports again once a followed sync ends, and only those', async () => {
    list = [syncing];
    await showList();
    seed([upstreamKeys.compare, upstreamKeys.margins, upstreamKeys.detail('sync-1'), [...upstreamKeys.health, '24h'], [...upstreamKeys.errors, '24h'], upstreamKeys.detail('other')]);
    await act(async () => { client.setQueryData(upstreamKeys.list, [{ ...syncing, syncing: false, lastSync: { status: 'ok', at: at(0), message: null, dataFrom: at(0) } }]); });
    expect(stale()).toEqual(['compare', 'margins', 'detail/sync-1'].sort());
  });
});

describe('background syncs', () => {
  it('reads again shortly after the earliest provider is due, from the last read', () => {
    expect(backgroundReadMs([{ nextSyncAt: undefined }, { nextSyncAt: null }], NOW, NOW)).toBe(false);
    expect(backgroundReadMs([{ nextSyncAt: at(20 * 60_000) }, { nextSyncAt: at(10 * 60_000) }], NOW, NOW)).toBe(10 * 60_000 + BACKGROUND_READ.settleMs);
    // A page drawn again later still reads at the same moment.
    expect(backgroundReadMs([{ nextSyncAt: at(10 * 60_000) }], NOW, NOW + 60_000)).toBe(9 * 60_000 + BACKGROUND_READ.settleMs);
    // Due within seconds: not sooner than a minute after the last read.
    expect(backgroundReadMs([{ nextSyncAt: at(5_000) }], NOW, NOW)).toBe(BACKGROUND_READ.minMs);
    // Already due when read: the background work is behind, so 5 minutes.
    expect(backgroundReadMs([{ nextSyncAt: at(-5_000) }], NOW, NOW)).toBe(BACKGROUND_READ.behindMs);
  });

  it('gives the list one read again after the next background sync, not a fast timer', async () => {
    list = [{ ...waiting, nextSyncAt: null }, { ...sampleUpstream('bg-1', 'Background Panel'), nextSyncAt: at(12 * 60_000) }];
    await showList();
    const ms = interval();
    expect(typeof ms).toBe('number');
    expect(ms as number).toBeGreaterThan(12 * 60_000);
    expect(ms as number).toBeLessThanOrEqual(12 * 60_000 + BACKGROUND_READ.settleMs);
  });

  it('after a failed read, waits minutes rather than polling every second, and stops for a provider that is gone', () => {
    const due = [{ ...sampleUpstream('bg-1', 'Background Panel'), nextSyncAt: at(-60_000) }];
    const failedAt = NOW + 120_000;
    const failed = (error: unknown) => ({ state: { status: 'error', dataUpdatedAt: NOW - 61_000, errorUpdatedAt: failedAt, error } });
    // Without the failure this read would be due in a second (the floor): the failure moves it 5 minutes on, from the failure.
    expect(readAgainMs({ state: { status: 'success', dataUpdatedAt: NOW - 61_000 * 10 } }, due, failedAt)).toBe(1_000);
    expect(readAgainMs(failed(new Error('Failed to fetch')), due, failedAt)).toBe(BACKGROUND_READ.behindMs);
    expect(readAgainMs(failed(new Error('Failed to fetch')), due, failedAt + 60_000)).toBe(BACKGROUND_READ.behindMs - 60_000);
    // Removed by someone else: not read again at all.
    expect(readAgainMs(failed(new PortalApiError({ status: 404, code: 'NOT_FOUND', message: 'Not found' })), due, failedAt)).toBe(false);
    // A sync being followed is not followed through failures either.
    expect(readAgainMs(failed(new Error('Failed to fetch')), [{ ...syncing }], failedAt)).toBe(BACKGROUND_READ.behindMs);
    // Background work off and nothing syncing: nothing polls, failed or not.
    expect(readAgainMs(failed(new Error('Failed to fetch')), [waiting], failedAt)).toBe(false);
  });

  it('a provider list whose read starts failing is not read again every second', async () => {
    list = [{ ...sampleUpstream('bg-1', 'Background Panel'), nextSyncAt: at(5_000) }];
    await showList();
    vi.setSystemTime(NOW + 10 * 60_000);
    vi.mocked(portalApi).mockImplementation(async () => { throw new PortalApiError({ status: 503, code: 'UNAVAILABLE', message: 'Stopped' }); });
    await act(async () => { await client.refetchQueries({ queryKey: upstreamKeys.list }).catch(() => undefined); });
    await flush();
    expect(client.getQueryCache().find({ queryKey: upstreamKeys.list })!.state.status).toBe('error');
    expect(interval()).toBe(BACKGROUND_READ.behindMs);
  });
});

/** Puts data under these keys, so each can be seen going stale. */
function seed(keys: QueryKey[]) { for (const key of keys) client.setQueryData(key, { seeded: true }); }
/** The seeded keys made stale since, as short names. */
function stale(): string[] {
  return client.getQueryCache().findAll().filter(query => query.state.isInvalidated && (query.state.data as { seeded?: boolean } | undefined)?.seeded)
    .map(query => (query.queryKey as string[]).slice(1).filter(part => typeof part === 'string' && part !== '' && part !== '24h').join('/')).sort();
}

describe('a change reloads only what it can alter', () => {
  const everyRead: QueryKey[] = [upstreamKeys.detail('a'), upstreamKeys.detail('b'), upstreamKeys.logs('a', {}), [...upstreamKeys.history('a'), 'g', 'm'], upstreamKeys.compare, [...upstreamKeys.changes, ''], upstreamKeys.margins, upstreamKeys.own,
    [...upstreamKeys.health, '24h'], [...upstreamKeys.errors, '24h'], upstreamKeys.runway, upstreamKeys.verdicts, upstreamKeys.changeLog, upstreamKeys.settings, upstreamKeys.meta, upstreamKeys.catalog, upstreamKeys.summary];

  function Hooks({ use }: { use: (hooks: { sync: ReturnType<typeof useSyncUpstream>; test: ReturnType<typeof useTestRoutes> }) => void }) {
    use({ sync: useSyncUpstream(), test: useTestRoutes() });
    return null;
  }
  async function run(act1: (hooks: { sync: ReturnType<typeof useSyncUpstream>; test: ReturnType<typeof useTestRoutes> }) => Promise<unknown>) {
    let hooks!: { sync: ReturnType<typeof useSyncUpstream>; test: ReturnType<typeof useTestRoutes> };
    await act(async () => root.render(<QueryClientProvider client={client}><Hooks use={value => { hooks = value; }} /></QueryClientProvider>));
    seed([upstreamKeys.list, ...everyRead]);
    await act(async () => { await act1(hooks); });
    await flush();
  }

  it('a sync reloads that provider, the reports its prices and balance feed and the tabs’ counts, not Health, Errors or other providers', async () => {
    await run(hooks => hooks.sync.mutateAsync('a'));
    expect(stale()).toEqual(['list', 'detail/a', 'logs/a', 'history/a/g/m', 'compare', 'changes', 'margins', 'own', 'runway', 'verdicts', 'change-log', 'summary'].sort());
  });

  it('a quick address test reloads only that provider', async () => {
    await run(hooks => hooks.test.mutateAsync({ id: 'a' }));
    expect(stale()).toEqual(['detail/a', 'list']);
  });

  it('lists what each kind of change touches', () => {
    const names = (keys: QueryKey[]) => keys.map(key => (key as string[]).slice(1).join('/'));
    // Compare prices' "In use" marks come from your groups' margins, so routing and account changes reload it too.
    expect(names(touchedBy.routing)).toEqual(['own', 'margins', 'compare', 'verdicts', 'changes', 'summary']);
    expect(names(touchedBy.account)).toEqual(['own', 'margins', 'compare', 'verdicts', 'changes', 'runway', 'health', 'errors', 'summary']);
    expect(names(touchedBy.connect('a'))).toEqual(['list', 'detail/a', 'summary']);
    expect(names(touchedBy.ownRead)).not.toContain('list');
    expect(touchedBy.everything).toEqual([upstreamKeys.all]);
  });
});
