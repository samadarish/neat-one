import { describe, expect, it } from 'vitest';
import type { DashboardSettings, GroupModelPrice } from '@kineticrouter/portal-contract/upstreams';
import { assemble, blended, catalogueModels, normalizeOwn, type OwnSnapshot, marginReport, matchAccount, matchAccounts, routeGroup, marginPct, usdPerRawUnit, newApiAdapter, oneApiAdapter, sub2apiAdapter } from '@kineticrouter/upstream-client';
import { demoSeeds, payloadsFor } from '../apps/bff/src/upstreams/fixtures/demo';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore } from '../apps/bff/src/upstreams/store';
import { OwnService } from '../apps/bff/src/upstreams/own';
import { ownPayloads } from '../apps/bff/src/upstreams/fixtures/own';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';

describe('your own Sub2API', () => {
  const own = normalizeOwn(ownPayloads(Date.UTC(2026, 10, 29, 12)));
  const price = (group: string, model: string) => own.prices.find(item => item.group === group && item.model === model)!;

  it('uses the first active channel and preserves the first appearance of each used model per group', () => {
    const channel = (model: string, status = 'active') => ({ status, group_ids: [1], model_pricing: [{ models: [model] }] });
    const payloads = {
      groups: [{ id: 1 }, { id: 2 }],
      channels: [channel('offline', 'disabled'), channel('priced'), channel('later')],
      usage: ['priced', 'later', 'offline', 'later'].map(model => ({ group_id: 1, model })),
    };
    expect(catalogueModels(payloads, [
      { groupId: '1', model: 'earlier' }, { groupId: '1', model: 'later' }, { groupId: '2', model: 'priced' },
    ])).toEqual(['later', 'offline', 'earlier', 'priced']);
  });

  it('resolves each price the way Sub2API does: group, then channel, then catalogue', () => {
    expect(price('codex', 'gpt-6-luna')).toMatchObject({ priceSource: 'group', base: { input: 0.12, output: 0.6 }, credits: { input: 0.072, output: 0.36 } });
    expect(price('claude', 'claude-sonnet-5-5')).toMatchObject({ priceSource: 'channel', credits: { input: 3, output: 15, cacheRead: 0.45 } });
    expect(price('gemini', 'gemini-2.5-pro')).toMatchObject({ priceSource: 'catalogue', credits: { input: 2.5, output: 20 } });
  });

  it('reads the sample accounts and groups with the fields Stage 3 checks, as Sub2API 0.2.26 gives them', () => {
    const account = (id: string) => own.accounts.find(item => item.id === id)!;
    expect(account('101')).toMatchObject({ concurrency: 5, priority: 1, autoPauseOnExpired: true, schedulable: true });
    // No load factor and no expiry set: Sub2API leaves load_factor out and gives expires_at null.
    for (const field of ['loadFactor', 'expiresAt', 'ignoresModelList', 'groupSync']) expect(account('101')).not.toHaveProperty(field);
    // Sub2API's 30-minute billing check is on exactly where the billing snapshots come from; harbor-codex (103) was made by hand, with it off.
    expect(own.accounts.filter(item => item.billingProbe).map(item => item.id)).toEqual(['102', '104']);
    expect(account('103').billingGroup).toBeNull();
    expect(account('101').updatedAt).toBe('2026-11-20T08:00:00.000Z');
    expect(own.groups.every(group => group.updatedAt === '2026-11-20T08:00:00.000Z' && !group.routingMissing)).toBe(true);
  });

  it('matches accounts to providers by address, and to groups only when it can tell', () => {
    const refs = [
      { upstreamId: 'lumen', upstreamName: 'Lumen API', baseUrl: 'https://lumenapi.example', groups: ['default', 'vip', 'svip'] },
      { upstreamId: 'orbit', upstreamName: 'Orbit Gate', baseUrl: 'https://orbitgate.example', groups: ['vip'] },
      { upstreamId: 'harbor', upstreamName: 'Harbor Relay', baseUrl: 'https://api.harbor-relay.example', groups: ['default', 'codex'] },
    ];
    const account = (baseUrl: string | null, extra: Partial<Parameters<typeof matchAccount>[0]> = {}) => ({ id: 'a', name: 'a', platform: 'openai', type: 'apikey', baseUrl, groupIds: [], status: 'active', costMultiplier: null, billingGroup: null, ...extra });
    expect(matchAccount(account('https://api.lumenapi.example/v1'), refs)).toMatchObject({ upstreamId: 'lumen', group: null, groupSource: null });
    expect(matchAccount(account('https://lumenapi.example'), refs, { upstreamId: 'lumen', group: 'vip' })).toMatchObject({ group: 'vip', groupSource: 'manual' });
    expect(matchAccount(account('https://orbitgate.example'), refs)).toMatchObject({ upstreamId: 'orbit', group: 'vip', groupSource: 'single_group' });
    expect(matchAccount(account('https://harbor-relay.example', { billingGroup: 'codex' }), refs)).toMatchObject({ upstreamId: 'harbor', group: 'codex', groupSource: 'billing_snapshot' });
    expect(matchAccount(account(null, { type: 'oauth' }), refs)).toMatchObject({ upstreamId: null, reason: expect.stringMatching(/subscription/) });
    expect(matchAccount(account('https://elsewhere.example'), refs).upstreamId).toBeNull();
  });

  it('splits a group between its sources by traffic, or as set by hand', () => {
    const refs = [{ upstreamId: 'p', upstreamName: 'P', baseUrl: 'https://p.example', groups: ['x'] }, { upstreamId: 'q', upstreamName: 'Q', baseUrl: 'https://q.example', groups: ['y'] }];
    const raw = [
      { id: 'a', name: 'a', platform: 'openai', type: 'apikey', baseUrl: 'https://p.example', groupIds: ['1'], status: 'active', costMultiplier: null, billingGroup: null },
      { id: 'b', name: 'b', platform: 'openai', type: 'apikey', baseUrl: 'https://q.example', groupIds: ['1'], status: 'active', costMultiplier: null, billingGroup: null },
    ];
    const usage = [...Array(3).fill('a'), 'b'].map((accountId, index) => ({ id: String(index), at: '2026-11-28T00:00:00Z', groupId: '1', accountId, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 0.01 }));
    const accounts = matchAccounts(raw, usage, refs);
    const group = { id: '1', name: 'g', description: '', platform: 'openai', multiplier: 1, status: 'active', exclusive: false, subscription: false };
    expect(routeGroup(group, accounts, usage, refs).sources.map(source => [source.upstreamId, source.share])).toEqual([['p', 75], ['q', 25]]);
    expect(routeGroup(group, accounts, usage, refs, [{ upstreamId: 'q', group: 'y', share: 1 }, { upstreamId: 'p', group: 'x', share: 3 }]).sources.map(source => [source.upstreamId, source.share])).toEqual([['q', 25], ['p', 75]]);
  });

  it('works out revenue, cost and realised profit by hand-checkable numbers', () => {
    const settings: DashboardSettings = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
    const snapshot: OwnSnapshot = {
      groups: [{ id: '1', name: 'g', description: '', platform: 'openai', multiplier: 2, status: 'active', exclusive: false, subscription: false }],
      prices: [{ groupId: '1', group: 'g', model: 'm', billing: 'token', priceSource: 'channel', base: { input: 1, output: 4 }, credits: { input: 2, output: 8 } }],
      accounts: [{ id: 'a', name: 'a', platform: 'openai', type: 'apikey', baseUrl: 'https://p.example', groupIds: ['1'], status: 'active', costMultiplier: null, billingGroup: null }],
      usage: [
        { id: '1', at: '2026-11-28T00:00:00Z', groupId: '1', accountId: 'a', model: 'm', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 2 },
        { id: '2', at: '2026-11-28T01:00:00Z', groupId: '1', accountId: 'a', model: 'm', inputTokens: 0, outputTokens: 500_000, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 4 },
      ],
      errors: [],
      unpriced: [],
    };
    const refs = [{ upstreamId: 'p', upstreamName: 'P', baseUrl: 'https://p.example', groups: ['x'] }];
    const providerPrice: GroupModelPrice = { upstreamId: 'p', group: 'x', model: 'm', vendor: 'unknown', catalogModelId: null, billing: 'token', listed: { input: 1, output: 4 }, real: { input: 0.05, output: 0.2 }, source: 'pricing_api', observedAt: '' };
    const report = marginReport({
      own: snapshot, accounts: matchAccounts(snapshot.accounts, snapshot.usage, refs), refs, manual: {}, settings,
      providers: [{ upstreamId: 'p', prices: [providerPrice] }], names: new Map([['p', 'P']]), now: new Date('2026-11-29T00:00:00Z'), days: 7,
    });
    const row = report.groups[0]!.rows[0]!;
    expect(report.revenuePerCredit).toBe(0.075);
    expect(row.revenue).toEqual({ input: 0.15, output: 0.6 });
    expect(row.cost).toEqual({ input: 0.05, output: 0.2 });
    expect(row.coverage).toBe('full');
    expect(row.margin).toMatchObject({ input: 66.7, output: 66.7, blended: 66.7 });
    expect(report.total).toMatchObject({ requests: 2, revenue: 0.45, cost: 0.15, profit: 0.3, marginPct: 66.7, unknownCostRequests: 0 });
  });

  it('runs end to end on the demo: a losing group, an unknown account, and costs that fill in once a group is chosen', async () => {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0));
    await service.seed(Date.UTC(2026, 10, 29, 12));
    const ownService = new OwnService(service, () => 0);
    await ownService.refresh(Date.UTC(2026, 10, 29, 12), true);
    const before = await ownService.margins(new Date(Date.UTC(2026, 10, 29, 12)));
    const group = (report: typeof before, name: string) => report.groups.find(item => item.group.name === name)!;
    expect(group(before, 'claude-max').rows.every(row => (row.margin.blended ?? 0) < 0)).toBe(true);
    expect(group(before, 'claude-max').group.routing.unknownShare).toBeGreaterThan(0);
    expect(group(before, 'cn-models').rows.find(row => row.model === 'kimi-k3.1-pro')?.coverage).toBe('none');
    // harbor-claude-spare's key is refused by Harbor, so its group check failed and its group is still to choose.
    expect(before.unmatchedAccounts.map(account => account.name).sort()).toEqual(['claude-max-oauth-3', 'harbor-claude-spare', 'lumen-kimi', 'quickrelay-glm']);

    await ownService.setAccountGroup('107', { upstreamId: 'lumen-api', group: 'vip' });
    const after = await ownService.margins(new Date(Date.UTC(2026, 10, 29, 12)));
    const kimi = group(after, 'cn-models').rows.find(row => row.model === 'kimi-k3.1-pro')!;
    expect(kimi.coverage).toBe('full');
    expect(kimi.margin.output).toBeGreaterThan(kimi.margin.input!);
    expect(after.total.unknownCostRequests).toBeLessThan(before.total.unknownCostRequests);

    const compare = await ownService.compare('11');
    expect(compare.sellingGroup?.name).toBe('claude');
    const sonnet = compare.rows.find(row => row.catalogModelId === 'anthropic/claude-sonnet-5-5')!;
    expect(sonnet.sources[sonnet.cheapest!]).toMatchObject({ upstreamName: 'Lumen API', group: 'svip' });
  });
});

describe('the demo providers end to end', () => {
  const now = Date.UTC(2026, 10, 29, 12);
  const adapters = { newapi: newApiAdapter, sub2api: sub2apiAdapter, oneapi: oneApiAdapter } as const;
  const assembled = Object.fromEntries(demoSeeds.map(seed => [seed.id, assemble({
    upstreamId: seed.id, sync: adapters[seed.kind.platform].normalize(payloadsFor(seed.kind, now), seed.id), usdPerRawUnit: 1, mappings: {}, observedAt: new Date(now).toISOString(),
  })]));
  const price = (id: string, group: string, model: string) => assembled[id]!.prices.find(item => item.group === group && item.model === model)!;

  it('recovers each provider’s real prices, wherever they came from', () => {
    expect(price('lumen-api', 'vip', 'kimi-k3.1-pro')).toMatchObject({ source: 'usage_logs', listed: { input: 1.6, output: 8, cacheRead: 0.16 } });
    expect(price('lumen-api', 'default', 'grok-4.7')).toMatchObject({ source: 'usage_logs', listed: { input: 2, output: 6 } });
    expect(price('lumen-api', 'vip', 'gemini-3.1-pro-high')).toMatchObject({ source: 'usage_logs', listed: { input: 1.6, output: 9.6 } });
    expect(price('orbit-gate', 'vip', 'gpt-6.1-sol')).toMatchObject({ source: 'usage_logs', listed: { input: 1.5, output: 7.5 } });
    expect(price('harbor-relay', 'codex', 'gpt-6-luna')).toMatchObject({ source: 'usage_logs', listed: { input: 0.025, output: 0.125 } });
    expect(price('harbor-relay', 'claude-pro', 'claude-sonnet-5-5')).toMatchObject({ source: 'pricing_api', listed: { input: 1.1, output: 5.5 } });
    expect(price('orbit-gate', 'vip', 'minimax-m3')).toMatchObject({ source: 'missing', derivation: { method: 'insufficient' } });
    expect(price('cobalt-hub', 'enterprise', 'claude-opus-5-5').logCheck?.diffPct).toBe(6);
  });

  it('reads a New API panel shown in ¥ and applies its rate to the real cost', async () => {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0));
    await service.seed(now);
    const lumen = (await service.detail('lumen-api')).upstream;
    expect(lumen.funding).toMatchObject({ unit: 'CNY', unitsPerRawUnit: 7.3 });
    expect(lumen.usdPerRawUnit).toBeCloseTo(300 / 7.1 / 3000 * 7.3, 5);
    expect((await service.detail('harbor-relay')).upstream.usdPerUnit).toBeCloseTo(30 / 206, 5);
  });

  it('keeps the last good data when a sync fails, and recovers once the sign-in is replaced', async () => {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0));
    await service.seed(now);
    const failed = await service.detail('pine-proxy');
    expect(failed.upstream.lastSync.status).toBe('error');
    expect(failed.prices.length).toBe(3);
    await service.update('pine-proxy', { name: 'Pine Proxy', platform: 'sub2api', baseUrl: 'https://pine-proxy.example', website: '', routes: [], preferredRoute: null, auth: { method: 'password', login: 'ops@kineticrouter.example', password: 'new-password' }, funding: failed.upstream.funding, notes: '' });
    expect((await service.sync('pine-proxy')).upstream.lastSync.status).toBe('ok');
  });
});

describe('a panel priced in ¥', () => {
  it('keeps Pine Proxy’s prices in ¥ per 1M tokens and converts them through what each ¥ cost you', async () => {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0));
    await service.seed(Date.UTC(2026, 10, 29, 12));
    const pine = await service.detail('pine-proxy');
    expect(pine.upstream.funding.unit).toBe('CNY');
    expect(pine.upstream.usdPerUnit).toBe(0.12);
    const pro = pine.prices.find(price => price.group === 'gemini-pro' && price.model === 'gemini-3.1-pro-high')!;
    expect(pro.listed).toMatchObject({ input: 2.1, output: 12.6 });
    expect(pro.real?.input).toBeCloseTo(0.252, 6);
  });
});
