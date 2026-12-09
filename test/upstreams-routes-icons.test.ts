import { describe, expect, it } from 'vitest';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore } from '../apps/bff/src/upstreams/store';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';
import { ICON_MAX_BYTES, defaultWebsite, findIcon, iconLinks, publicHttpsUrl, sniffImage, type IconFetcher } from '../apps/bff/src/upstreams/icons';
import { upstreamInputSchema } from '@kineticrouter/portal-contract/upstreams';
import { guessWebsite, registrableDomain, providerForAddress } from '@kineticrouter/upstream-client';
import { fastestRoute, testRoutes, type RouteProber } from '../apps/bff/src/upstreams/latency';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import { changesWorld } from './fixtures/upstreams-changes';

describe('provider icons', () => {
  const now = Date.UTC(2026, 10, 29, 12);
  const bytes = (text: string) => new TextEncoder().encode(text);

  it('works out the main website from the panel address', () => {
    expect(defaultWebsite('https://api.harbor-relay.example')).toBe('https://harbor-relay.example');
    expect(defaultWebsite('https://lumenapi.example')).toBe('https://lumenapi.example');
    expect(defaultWebsite('https://api.example')).toBe('https://api.example');
    expect(defaultWebsite('http://10.0.0.5:3000')).toBeNull();
  });

  it('only follows public HTTPS addresses', () => {
    for (const refused of ['http://site.example/x.ico', 'https://127.0.0.1/x.ico', 'https://[::1]/x.ico', 'https://localhost/x.ico', 'https://router.internal/x.ico', 'https://user:pw@site.example/x.ico', 'data:image/png;base64,AAAA']) {
      expect(publicHttpsUrl(refused), refused).toBeNull();
    }
    expect(publicHttpsUrl('/a.svg', 'https://site.example/')?.href).toBe('https://site.example/a.svg');
  });

  it('picks the best icon a page declares', () => {
    const html = `<link rel="icon" sizes="16x16" href="/16.png"><link rel="apple-touch-icon" href="/touch.png"><link rel="icon" sizes="32x32" href='/32.png'>`
      + `<link rel="icon" href="data:image/png;base64,AAA"><link rel="icon" href="http://site.example/plain.ico"><link rel="ICON" type="image/svg+xml" href=/mark.svg>`;
    expect(iconLinks(html, 'https://site.example/')).toEqual(['https://site.example/mark.svg', 'https://site.example/32.png', 'https://site.example/16.png', 'https://site.example/touch.png']);
  });

  it('trusts the bytes, not the content type', () => {
    expect(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(sniffImage(new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16]))).toBe('image/x-icon');
    expect(sniffImage(bytes('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('image/svg+xml');
    expect(sniffImage(bytes('<!doctype html><html>Not found</html>'))).toBeNull();
  });

  it('finds each demo provider’s icon the way its site declares it', async () => {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0));
    await service.seed(now);
    const byId = Object.fromEntries((await service.list()).map(upstream => [upstream.id, upstream]));
    expect(byId['harbor-relay']).toMatchObject({ website: 'https://harbor-relay.example', websiteAuto: true, icon: { from: 'https://harbor-relay.example/assets/harbor-mark.svg', site: 'website' } });
    expect(byId['harbor-relay']!.icon!.url.startsWith('data:image/svg+xml;base64,')).toBe(true);
    expect(byId['lumen-api']!.icon?.from).toBe('https://static.lumenapi.example/lumen.svg');
    expect(byId['cobalt-hub']!.icon?.from).toBe('https://cobalt-hub.example/favicon.ico');
    expect(byId['cobalt-hub']!.icon!.url.startsWith('data:image/x-icon;base64,')).toBe(true);
    expect(byId['pine-proxy']!.icon?.from).toBe('https://pine-proxy.example/icons/64.svg');
    expect(byId['orbit-gate']!.icon).toBeNull();
  });

  it('falls back to the panel address, and skips fakes and oversized files', async () => {
    const fetcher: IconFetcher = {
      async get(url) {
        const { hostname, pathname } = new URL(url);
        const ok = (body: Uint8Array, contentType = 'image/png') => ({ status: 200, contentType, body, url });
        if (hostname === 'brand.example' && pathname === '/') return ok(bytes('<link rel="icon" sizes="32x32" href="/big.png"><link rel="icon" href="/fake.png">'), 'text/html');
        if (pathname === '/big.png') return ok(new Uint8Array(ICON_MAX_BYTES + 1).fill(0x89, 0, 1));
        if (pathname === '/fake.png') return ok(bytes('<html>Not an image</html>'));
        if (hostname === 'panel.example' && pathname === '/favicon.ico') return ok(new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16, 0, 0]), 'image/x-icon');
        return { status: 404, contentType: 'text/html', body: new Uint8Array(), url };
      },
    };
    expect(await findIcon(fetcher, 'https://brand.example', 'https://panel.example', now)).toMatchObject({ from: 'https://panel.example/favicon.ico', site: 'panel' });
    expect(await findIcon(fetcher, 'https://brand.example', 'https://empty.example', now)).toBeNull();
    expect(await findIcon({ get: async () => { throw new Error('down'); } }, 'https://brand.example', 'https://panel.example', now)).toBeNull();
  });

  it('reads a bare domain as the HTTPS website and refuses plain HTTP', () => {
    const input = { name: 'X', platform: 'newapi', baseUrl: 'https://x.example', auth: { method: 'access_token', userId: '1', accessToken: 'abcdefgh12' }, funding: { unit: 'USD', basis: 'average', purchases: [{ paid: { amount: 1, currency: 'USD' }, received: 1 }] } };
    expect(upstreamInputSchema.parse({ ...input, website: 'harbor-relay.com/about' }).website).toBe('https://harbor-relay.com');
    expect(upstreamInputSchema.parse(input).website).toBe('');
    expect(upstreamInputSchema.safeParse({ ...input, website: 'http://harbor-relay.com' }).success).toBe(false);
  });
});

describe('API addresses (routes)', () => {
  const now = Date.UTC(2026, 10, 29, 12);
  const quickService = async () => {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
    await service.seed(now);
    return service;
  };

  it('knows which addresses share a domain', () => {
    expect(registrableDomain('cf.harbor-relay.example')).toBe('harbor-relay.example');
    expect(registrableDomain('api.xxx.com.cn')).toBe('xxx.com.cn');
    expect(registrableDomain('relay-a.vercel.app')).toBe('relay-a.vercel.app');
    expect(registrableDomain('10.0.0.8')).toBe('10.0.0.8');
    expect(guessWebsite('https://cdd.xxx.com/v1')).toBe('https://xxx.com');
    expect(guessWebsite('http://xxx.com')).toBeNull();
  });

  it('recognises a provider by any of its addresses, or by domain when only one provider has it', () => {
    const providers = [
      { upstreamId: 'a', upstreamName: 'A', baseUrl: 'https://console.alpha.example', groups: [], routes: ['https://cf.alpha.example', 'https://cdn.alpha.example'] },
      { upstreamId: 'b', upstreamName: 'B', baseUrl: 'https://b1.shared.vercel.app', groups: [] },
      { upstreamId: 'c', upstreamName: 'C', baseUrl: 'https://c1.shared.vercel.app', groups: [] },
    ];
    expect(providerForAddress('https://cdn.alpha.example/v1', providers)).toMatchObject({ provider: { upstreamId: 'a' }, via: 'address', route: 'https://cdn.alpha.example' });
    expect(providerForAddress('https://cdd.alpha.example', providers)).toMatchObject({ provider: { upstreamId: 'a' }, via: 'domain', route: null });
    // Two different customers of the same host are not the same provider.
    expect(providerForAddress('https://b2.shared.vercel.app', providers)).toBeNull();
    expect(providerForAddress('https://b1.shared.vercel.app', providers)).toMatchObject({ provider: { upstreamId: 'b' }, via: 'address' });
  });

  it('times every address and picks the fastest that answered every attempt', async () => {
    const speeds: Record<string, Array<number | null>> = {
      'https://a.example': [300, 310, 305, 320, 300],
      'https://b.example': [90, null, 95, 92, 91],   // fastest, but dropped one request
      'https://c.example': [140, 150, 145, 142, 148],
      'https://d.example': [null, null, null, null, null],
    };
    const prober: RouteProber = { async ping(url, _mode, attempt) { const ms = speeds[url]![attempt]!; return ms === null ? { ok: false, ms: null, error: 'Timed out after 8 s' } : { ok: true, ms }; } };
    const results = await testRoutes(prober, Object.keys(speeds), 'quick', now);
    const byUrl = Object.fromEntries(results.map(result => [result.url, result]));
    expect(byUrl['https://a.example']).toMatchObject({ status: 'slow', medianMs: 305, minMs: 300, maxMs: 320, ok: 5 });
    expect(byUrl['https://b.example']).toMatchObject({ status: 'unstable', ok: 4, error: 'Timed out after 8 s' });
    expect(byUrl['https://c.example']).toMatchObject({ status: 'ok', medianMs: 145 });
    expect(byUrl['https://d.example']).toMatchObject({ status: 'down', medianMs: null });
    expect(fastestRoute(results)).toBe('https://c.example');
  });

  it('shows each demo provider’s addresses, fastest first choice, and a pin that wins', async () => {
    const service = await quickService();
    const harbor = (await service.list()).find(upstream => upstream.id === 'harbor-relay')!;
    expect(harbor.routes.map(route => [route.url, route.panel, route.test?.status])).toEqual([
      ['https://api.harbor-relay.example', true, 'slow'], ['https://cf.harbor-relay.example', false, 'ok'], ['https://hk.harbor-relay.example', false, 'unstable'],
    ]);
    expect(harbor.route).toMatchObject({ fastest: 'https://cf.harbor-relay.example', preferred: 'https://cf.harbor-relay.example', pinned: false });
    const lumen = (await service.list()).find(upstream => upstream.id === 'lumen-api')!;
    expect(lumen.route.fastest).toBe('https://cdn.lumenapi.example');
    expect(lumen.routes.find(route => route.url === 'https://cf.lumenapi.example')!.test!.status).toBe('down');
    expect(lumen).toMatchObject({ website: 'https://lumen-ai.example', websiteAuto: false });
    expect((await service.list()).find(upstream => upstream.id === 'orbit-gate')!.route).toMatchObject({ fastest: null, preferred: 'https://orbitgate.example', testedAt: null });

    const input = { name: harbor.name, platform: harbor.platform, baseUrl: harbor.baseUrl, website: '', routes: [{ url: 'https://cf.harbor-relay.example', label: 'Cloudflare' }, { url: 'https://hk.harbor-relay.example', label: 'Hong Kong' }, { url: 'https://api.harbor-relay.example', label: 'dup of panel' }], preferredRoute: 'https://hk.harbor-relay.example', auth: { method: 'password' as const, login: 'ops@kineticrouter.example' }, funding: harbor.funding, notes: '' };
    const pinned = await service.update('harbor-relay', input);
    expect(pinned.routes).toHaveLength(3);
    expect(pinned.route).toMatchObject({ preferred: 'https://hk.harbor-relay.example', pinned: true, fastest: 'https://cf.harbor-relay.example' });
    await expect(service.update('harbor-relay', { ...input, preferredRoute: 'https://other.example' })).rejects.toThrow(/one of this provider/);
  });

  it('tests addresses typed into the form before saving, and plans a model speed test only with a working sign-in', async () => {
    const service = await quickService();
    const draft = await service.testRouteDraft({ baseUrl: 'https://console.newprov.example', routes: [{ url: 'https://cf.newprov.example', label: '' }, { url: 'https://offline.newprov.example', label: '' }] });
    expect(draft.results.map(result => result.status)).toContain('down');
    expect(draft.fastest).not.toBe('https://offline.newprov.example');
    // A model speed test spends balance through a temporary key, so it is a change with its own preview (probe-live.ts).
    expect((await service.testContext('pine-proxy')).blocked).toMatch(/sign-in/);
    expect((await service.testContext('cobalt-hub')).blocked).toBeNull();
  });

  it('matches your accounts through any address and moves them to the fastest, keeping the path', async () => {
    const w = await changesWorld(now);
    const byName = async (name: string) => (await w.own.platform()).accounts.find(account => account.name === name)!;
    expect((await byName('lumen-claude-svip')).match).toMatchObject({ upstreamId: 'lumen-api', via: 'address', route: 'https://cdn.lumenapi.example' });
    expect((await byName('harbor-codex')).match).toMatchObject({ upstreamId: 'harbor-relay', via: 'domain', route: null });
    const cobalt = (await byName('cobalt-enterprise')).id;
    expect((await w.apply({ kind: 'accounts_route', accountIds: [cobalt], url: 'https://cdd.cobalt-hub.example' })).state).toBe('applied');
    expect(await byName('cobalt-enterprise')).toMatchObject({ baseUrl: 'https://cdd.cobalt-hub.example/v1', match: { upstreamId: 'cobalt-hub', route: 'https://cdd.cobalt-hub.example' } });
    await expect(w.changes.plan(w.scope, { kind: 'accounts_route', accountIds: [cobalt], url: 'https://cf.harbor-relay.example' })).rejects.toThrow(/not one of Cobalt Hub/);
    // An account matched only by its domain is not moved: its address is added to the provider first.
    const domain = await w.changes.plan(w.scope, { kind: 'accounts_route', accountIds: [(await byName('harbor-codex')).id], url: 'https://hk.harbor-relay.example' });
    expect(domain.blocked).toMatch(/^Add edge\.harbor-relay\.example to Harbor Relay first/);
  });
});
