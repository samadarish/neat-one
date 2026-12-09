import type { Platform, Upstream, UpstreamsMeta } from '@kineticrouter/portal-contract/upstreams';

/**
 * Sample data for the console's provider dashboard tests. Only the provider
 * list and /meta answer; every other read stays loading, which each page shows
 * as its loading state. Nothing here reaches the network.
 */
const now = new Date().toISOString();

export function sampleUpstream(id: string, name: string, platform: Platform = 'newapi'): Upstream {
  const baseUrl = `https://${id}.example.test`;
  return {
    id, name, platform, baseUrl, website: null, websiteAuto: true, icon: null,
    routes: [{ url: baseUrl, label: 'Panel', panel: true, test: null }],
    route: { fastest: null, preferred: baseUrl, pinned: false, testedAt: null, mode: null },
    auth: { method: 'password', login: 'owner@example.test' },
    funding: { unit: 'USD', unitsPerRawUnit: 1, purchases: [{ paid: { amount: 10, currency: 'USD' }, received: 20 }], basis: 'average' },
    usdPerUnit: 0.5, usdPerRawUnit: 0.5, notes: '', balanceRaw: 12.5, syncing: false,
    lastSync: { status: 'ok', at: now, message: null, dataFrom: now },
    counts: { groups: 2, models: 12, fromApi: 12, fromLogs: 0, missing: 0, unmatched: 0 },
  };
}

export const sampleUpstreams = [sampleUpstream('alpha-1a2b3c', 'Alpha Relay'), sampleUpstream('beta-4d5e6f', 'Beta Cloud', 'sub2api')];

export const demoMeta: UpstreamsMeta = { enabled: true, mode: 'demo', writes: false, background: false };

/** A portalApi stand-in: the list and /meta answer, everything else never settles. */
export function upstreamsApi(meta: UpstreamsMeta = demoMeta, upstreams: Upstream[] = sampleUpstreams) {
  return async (path: string): Promise<unknown> => {
    if (path === '/admin/upstreams') return upstreams;
    if (path === '/admin/upstreams/meta') return meta;
    return new Promise(() => undefined);
  };
}

export const isUpstreamsRead = (call: unknown[]) => typeof call[0] === 'string' && call[0].startsWith('/admin/upstreams');
