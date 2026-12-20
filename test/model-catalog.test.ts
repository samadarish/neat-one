import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalogReviewSchema, publishedCatalogSchema, visionPanelSchema, type CatalogSnapshot } from '@kineticrouter/portal-contract';
import { PlaygroundClient, readCapabilities, Sub2ApiClient } from '@kineticrouter/sub2api-client';
import { publishedModelExamples } from '@kineticrouter/platform-config/models';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { createSession, type SessionStore } from '../apps/bff/src/session-store';
import { SnapshotStore } from '../apps/bff/src/catalog/store';
import { discover } from '../apps/bff/src/catalog/discovery';
import { quote, verifyPrice } from '../apps/bff/src/catalog/prices';
import { review, visibleCatalog } from '../apps/bff/src/catalog/views';
import { filterModels, listModels, type CatalogFilters } from '../apps/site/data/live-models';

const empty: CatalogSnapshot = { revision: 0, publishedAt: null, groups: [] };
const base = { status: 'active', platform: 'openai', subscription_type: 'standard', is_exclusive: false, rate_multiplier: 0.5 };
const usage = { request_id: 'client:abc', group_id: 1, api_key_id: 5, created_at: new Date().toISOString(),
  requested_model: 'new/chat', input_tokens: 1000, input_cost: 0.002, output_tokens: 100, output_cost: 0.0004,
  actual_cost: 0.0012, rate_multiplier: 0.5, billing_mode: 'token' };

function upstream() {
  const standard = { ...base, id: 1, name: 'Standard' };
  const privateGroup = { ...base, id: 2, name: 'Members', is_exclusive: true };
  const subscription = { ...base, id: 3, name: 'Subscriber', subscription_type: 'subscription' };
  const groups = [standard, privateGroup, subscription, { ...base, id: 4, name: 'Off', status: 'inactive' }];
  const mapping: Record<string, string> = { 'new/chat': 'backend-id', 'gpt-test': 'gpt-test', 'tool': 'tool' };
  const accounts = [{ id: 7, platform: 'openai', status: 'active', group_ids: [1,2,3,4], credentials: { model_mapping: mapping, api_key: 'SECRET' } }];
  const rate = { models: ['new/chat'], platform: 'openai', billing_mode: 'token', input_price: 2e-6, cache_read_price: 0 };
  const channels = [{ id: 22, status: 'active', group_ids: [1], model_pricing: [
    rate, { models: ['waiting'], billing_mode: 'token', input_price: 1e-6 },
    { models: ['tool'], billing_mode: 'per_request', per_request_price: '0.013' },
  ] }];
  const read = vi.fn(async (path: string): Promise<unknown> => {
    switch (path.split('?')[0]) {
      case 'admin/groups/all': return groups;
      case 'admin/accounts': return { items: accounts, total: accounts.length };
      case 'admin/channels': return { items: channels, total: 1 };
      case 'admin/channels/model-pricing': return { found: true, input_price: 1e-6, output_price: 4e-6, cache_read_price: 0.25e-6 };
      case 'model-plaza': return { groups: [] };
      case 'admin/usage': return { items: [usage] };
      case 'groups/available': return [standard, privateGroup];
      case 'groups/rates': return { '2': 0.25 };
      case 'user/profile': return { id: 42, role: 'admin', status: 'active', username: 'Admin', email: 'admin@example.test' };
      case 'keys/5': return { id: 5, group_id: 1, user_id: 42, name: 'Admin', key: 'sk-fixture', status: 'active' };
      default: throw new Error('Unexpected path ' + path);
    }
  });
  return { standard, groups, mapping, accounts, channels, rate, read };
}

const stores: SessionStore[] = [];
afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });
async function fixture(role: 'admin' | 'user' = 'admin') {
  const api = upstream();
  const account = vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    const data = await api.read(url.pathname.slice('/api/v1/'.length) + url.search);
    return Response.json({ code: 0, data });
  });
  const gateway = vi.fn<typeof fetch>(async input => String(input).endsWith('/models')
    ? Response.json({ data: [{ id: 'new/chat' }] })
    : Response.json({ choices: [] }, { headers: { 'x-client-request-id': 'abc' } }));
  const instance = createApp(undefined, {
    client: new Sub2ApiClient('https://account.invalid/api/v1', account),
    playgroundClient: new PlaygroundClient('https://gateway.invalid/v1', gateway),
    catalogStore: new SnapshotStore(), analyticsEnabled: false,
  });
  stores.push(instance.store);
  const session = createSession({
    user: { id: '42', role, status: 'active', username: 'Admin', email: 'admin@example.test', balance: '0', concurrency: 1, avatarUrl: null },
    tokens: { accessToken: 'fixture', refreshToken: 'fixture', expiresAt: Date.now() + 3600000 },
    capabilities: readCapabilities({}, { keys: true, profile: true, redeem: false }),
  });
  await instance.store.set(session);
  const headers = { cookie: config.sessionCookieName + '=' + session.id, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' };
  const request = (path: string, body?: unknown, method = 'POST') => instance.app.request('/portal/v1/' + path, {
    headers, ...(body ? { method, body: JSON.stringify(body) } : {}),
  });
  const published = async () => publishedCatalogSchema.parse((await (await instance.app.request('/portal/v1/public/model-catalog')).json()).data);
  return { ...api, request, published, account, gateway, app: instance.app, vision: instance.vision, session };
}

describe('published Sub2API model catalog', () => {
  it('validates order and calendar dates and preserves the original feed for existing clients', async () => {
    const path = 'admin/model-catalog/display?display=2';
    const fx = await fixture();
    await fx.request('admin/model-catalog/refresh', { revision: 0 });
    const { data } = await (await fx.request(path)).json();
    const ids = data.models.map((m: { id: string }) => m.id);
    const order = ['tool', ...ids.filter((id: string) => id !== 'tool')];
    const release = { id: 'tool', releaseDate: '2024-02-29' };
    const input = { revision: 0, catalogRevision: 1, pins: [], badges: [], releases: [release], order };
    const save = (body: unknown) => fx.request(path, body, 'PUT');
    const regular = await fixture('user');
    expect((await regular.request(path, input, 'PUT')).status).toBe(403);
    expect((await fx.app.request('/portal/v1/' + path)).status).toBe(401);
    const headers = { cookie: config.sessionCookieName + '=' + fx.session.id, origin: config.portalOrigin, 'content-type': 'application/json' };
    const withoutToken = await fx.app.request('/portal/v1/' + path, { method: 'PUT', headers, body: JSON.stringify(input) });
    expect(withoutToken.status).toBe(403);
    for (const releaseDate of ['2025-02-29', '2026-02-31', '0000-01-01', '2026-12-14T00:00:00Z', '']) {
      expect((await save({ ...input, releases: [{ id: 'tool', releaseDate }] })).status).toBe(400);
    }
    expect((await save({ ...input, releases: [release, release] })).status).toBe(400);
    expect((await save({ ...input, releases: [{ ...release, id: 'waiting' }] })).status).toBe(409);
    expect((await save({ ...input, order: [...order, 'tool'] })).status).toBe(400);
    expect((await save({ ...input, order: order.slice(1) })).status).toBe(409);
    expect((await save({ ...input, order: ['waiting', ...order.slice(1)] })).status).toBe(409);
    const result = await (await save(input)).json();
    expect(result.data.models).toContainEqual(expect.objectContaining({ ...release, manualRank: 1 }));
    expect((await save(input)).status).toBe(409);
    // A legacy badge edit must preserve both new fields.
    const old = await fx.request('admin/model-catalog/display', {
      revision: 1, catalogRevision: 1, pins: [], badges: [{ id: 'tool', enabled: false }],
    }, 'PUT');
    expect(old.status).toBe(200);
    expect(JSON.stringify(await old.json())).not.toMatch(/manualRank|releaseDate/);
    for (const route of ['public/model-catalog', 'model-catalog']) {
      const previous = await (await fx.request(route + '?display=1')).json();
      expect(JSON.stringify(previous.data)).not.toMatch(/manualRank|releaseDate/);
      const latest = publishedCatalogSchema.parse((await (await fx.request(route + '?display=2')).json()).data);
      expect(latest.display).toContainEqual(expect.objectContaining({ ...release, manualRank: 1 }));
      expect(latest.groups).toEqual(previous.data.groups);
      expect(latest.publishedAt).toBe(previous.data.publishedAt);
    }
    expect(fx.gateway).not.toHaveBeenCalled();
  });

  it('saves display changes with admin access and optimistic locking, without refreshing or billing', async () => {
    const path = 'admin/model-catalog/display';
    const user = await fixture('user');
    expect((await user.request(path)).status).toBe(403);
    expect((await user.request(path, {}, 'PUT')).status).toBe(403);
    const fx = await fixture();
    await fx.request('admin/model-catalog/refresh', { revision: 0 });
    const prior = await fx.published();
    fx.read.mockClear();
    const { data } = await (await fx.request(path)).json();
    expect(data).toMatchObject({ catalogRevision: 1, revision: 0, pins: [] });
    expect(data.models.map((row: { id: string }) => row.id)).not.toContain('waiting');
    const update = { catalogRevision: 1, revision: 0, pins: ['tool', 'new/chat'], badges: [{ id: 'new/chat', enabled: false }] };
    const save = (input: unknown) => fx.request(path, input, 'PUT');
    expect((await save({ ...update, pins: ['tool', 'tool'] })).status).toBe(400);
    expect((await save({ ...update, pins: ['waiting'] })).status).toBe(409);
    const attempts = await Promise.all([save(update), save(update)]);
    expect(attempts.map(res => res.status).sort()).toEqual([200, 409]);
    const refreshed = (await (await fx.request(path)).json()).data;
    expect(refreshed).toMatchObject({ catalogRevision: 1, revision: 1, pins: update.pins });
    expect(new Set(fx.read.mock.calls.map(([url]) => url.split('?')[0]))).toEqual(new Set(['user/profile']));
    expect(fx.gateway).not.toHaveBeenCalled();
    expect(await fx.published()).toEqual(prior);
    for (const route of ['public/model-catalog?display=1', 'model-catalog?display=1']) {
      const view = publishedCatalogSchema.parse((await (await fx.request(route)).json()).data);
      expect(view.display?.find(row => row.id === 'tool')?.pinRank).toBe(1);
      expect(view.display?.find(row => row.id === 'new/chat')?.newUntil).toBeUndefined();
      expect(view.publishedAt).toBe(prior.publishedAt);
      expect(view.revision).toBe(1);
    }
  });

  it('reads both workflows, keeps waiting prices out of customer payloads, and applies the group multiplier once', async () => {
    const api = upstream();
    const { snapshot } = await discover(api.read, empty);
    const current = review(empty, snapshot, []);
    const standard = current.groups.find(g => g.id === '1')!;
    const model = standard.models.find(m => m.id === 'new/chat')!;
    expect(model).toMatchObject({ source: 'channel', ready: true, check: { status: 'verified', components: ['input', 'output'] } });
    expect(model.tiers[0]?.rates).toEqual({ input: '1', output: '2', cacheRead: '0' });
    expect(standard.models.find(m => m.id === 'gpt-test')).toMatchObject({ source: 'catalogue', tiers: [{ rates: { input: '0.5' } }] });
    expect(standard.models.find(m => m.id === 'tool')?.tiers[0]?.rates.perRequest).toBe('0.0065');
    expect(standard.models.find(m => m.id === 'waiting')?.ready).toBe(false);
    const view = visibleCatalog(snapshot);
    expect(view.groups.map(g => g.name)).toEqual(['Standard']);
    expect(JSON.stringify(view)).not.toMatch(/SECRET|backend-id|waiting|multiplier|configDigest|source|check|ready|api_key/);
    const account = visibleCatalog(snapshot, { groups: api.groups.slice(1, 3), rates: { 2: 0.25 } });
    expect(account.groups.map(g => g.name)).toEqual(['Members', 'Subscriber']);
    expect(account.groups[0]?.models[0]?.tiers[0]?.rates.input).toBe('0.25');
    api.mapping.waiting = 'waiting';
    expect(visibleCatalog((await discover(api.read, snapshot)).snapshot).groups[0]?.models.some(m => m.id === 'waiting')).toBe(true);
  });

  it('uses resolved tiers, restricts wildcard routes to listed IDs and flags incompatible usage', async () => {
    const api = upstream();
    Object.assign(api.standard, { model_allowlist: { enabled: true, models: ['new/*'] } });
    Object.assign(api.mapping, { 'new/*': 'mapped' });
    const data = await discover(api.read, empty);
    const models = visibleCatalog(data.snapshot).groups[0]!.models;
    expect(models.map(m => m.id)).toEqual(['new/chat']);
    const resolved = quote({}, {}, {}, { pricing: { billing_mode: 'token', intervals: [
      { max_tokens: 100, input_price: 1e-6, cache_write_1h_price: 2e-6 }, { min_tokens: 100, input_price: 2e-6, cache_write_12h_price: 5e-6 },
    ] } }, 'plaza');
    expect(resolved.tiers.map(t => t.rates)).toEqual([{ input: '1', cacheWrite1h: '2' }, { input: '2', cacheWrite12h: '5' }]);
    const model = { ...models[0]!, ...resolved };
    expect(verifyPrice(model, [{ ...usage, input_cost: 1 }]).status).toBe('mismatch');
    expect(verifyPrice(model, [{ ...usage, service_tier: 'priority' }]).status).toBe('unverified');
  });

  it('uses exact account routes and group overrides for composite and non-token offers', async () => {
    const api = upstream();
    Object.assign(api.standard, { platform: 'composite', image_rate_independent: true, image_rate_multiplier: 3, model_pricing: [
      { models: ['draw'], platform: 'openai', billing_mode: 'image', per_request_price: 0.015 },
      { models: ['new/chat'], platform: 'openai', billing_mode: 'token', input_price: 8e-6 },
    ] });
    api.mapping.draw = 'draw';
    const { snapshot } = await discover(async path => path.endsWith('/composite-routes')
      ? [{ id: 1, public_model: 'friendly', upstream_model: 'gpt-test', target_platform: 'openai', enabled: true }]
      : api.read(path), empty);
    const models = visibleCatalog(snapshot).groups[0]!.models;
    expect(models.find(m => m.id === 'friendly')).toMatchObject({ chat: true, tiers: [{ rates: { input: '0.5' } }] });
    expect(models.find(m => m.id === 'new/chat')?.tiers[0]?.rates.input).toBe('4');
    expect(models.find(m => m.id === 'draw')).toMatchObject({ chat: false, tiers: [{ rates: { perRequest: '0.045' } }] });
  });

  it('keeps complete schedules on a partial upstream outage and permits just one concurrent publication', async () => {
    const api = upstream();
    const { snapshot } = await discover(async path => path === 'model-plaza' ? { groups: [{ id: 1, models: [
      { name: 'gpt-test', platform: 'openai', pricing: { billing_mode: 'token', intervals: [
        { max_tokens: 100, input_price: 1e-6 }, { min_tokens: 100, input_price: 4e-6 },
      ] } },
    ] }] } : api.read(path), empty);
    const store = new SnapshotStore();
    const results = await Promise.allSettled([store.publish(snapshot), store.publish(snapshot)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const saved = await store.read();
    await expect(discover(async path => {
      if (path === 'model-plaza') throw new Error('upstream timeout');
      return api.read(path);
    }, saved)).rejects.toMatchObject({ status: 503 });
    expect((await store.read()).revision).toBe(1);
  });

  it('separates checking and publishing, rejects stale publishes, and preserves the last good snapshot on failure', async () => {
    const fx = await fixture();
    const path = 'admin/model-catalog';
    const check = async () => catalogReviewSchema.parse((await (await fx.request(path)).json()).data);
    expect((await check()).changes.length).toBeGreaterThan(0);
    expect(await fx.published()).toEqual(empty);
    expect((await fx.request(path + '/refresh', { revision: 0 })).status).toBe(200);
    const prior = await fx.published();
    expect(prior.revision).toBe(1);
    fx.account.mockClear();
    await fx.published();
    expect(fx.account).not.toHaveBeenCalled();
    fx.standard.rate_multiplier = 2;
    fx.rate.input_price = 3e-6;
    const changes = (await check()).changes.join(' ');
    expect(changes).toContain('0.5× → 2×');
    expect(changes).toContain('new/chat');
    expect(await fx.published()).toEqual(prior);
    expect((await fx.request(path + '/refresh', { revision: 0 })).status).toBe(409);
    expect((await fx.request(path + '/refresh', { revision: 1 })).status).toBe(200);
    const latest = await fx.published();
    expect(latest.groups[0]?.models.find(m => m.id === 'new/chat')?.tiers[0]?.rates.input).toBe('6');
    const signed = publishedCatalogSchema.parse((await (await fx.request('model-catalog')).json()).data);
    expect(signed.groups.map(g => g.name)).toEqual(['Members','Standard']);
    const rate = await fx.request('model-prices?apiKeyId=5&model=new%2Fchat');
    expect((await rate.json()).data).toMatchObject({ status: 'published', group: 'Standard', offer: { id: 'new/chat' } });
    fx.accounts.push(fx.accounts[0]!);
    expect((await fx.request(path + '/refresh', { revision: 2 })).status).toBe(503);
    expect(await fx.published()).toEqual(latest);
    expect(fx.gateway).not.toHaveBeenCalled();
  });

  it('requires a current admin, an explicit paid confirmation and the matching key, then verifies the exact log', async () => {
    const path = 'admin/model-catalog/test';
    const body = { groupId: '1', apiKeyId: '5', model: 'new/chat', platform: 'openai', confirmed: true };
    const user = await fixture('user');
    expect((await user.request(path, body)).status).toBe(403);
    expect((await user.request('admin/model-catalog')).status).toBe(403);
    expect(user.gateway).not.toHaveBeenCalled();
    const fx = await fixture();
    expect((await fx.request(path, { ...body, confirmed: false })).status).toBe(400);
    expect((await fx.request(path, { ...body, groupId: '2' })).status).toBe(400);
    expect(fx.gateway).not.toHaveBeenCalled();
    const result = await fx.request(path, body);
    expect((await result.json()).data).toMatchObject({ status: 'verified', components: ['input','output'], charged: '0.0012', observed: { input: '1', output: '2' } });
    const sends = fx.gateway.mock.calls.filter(([url]) => String(url).endsWith('chat/completions'));
    expect(sends).toHaveLength(1);
    expect(JSON.parse(String(sends[0]?.[1]?.body))).toMatchObject({ stream: false, max_completion_tokens: 16 });
  });

  it('requires an exact admin confirmation, remembers only key IDs, and publishes just a verified Vision result', async () => {
    const path = 'admin/model-catalog/vision';
    const user = await fixture('user');
    for (const suffix of ['', '/preview', '/start']) {
      expect((await user.request(path + suffix, suffix ? {} : undefined)).status).toBe(403);
    }
    const fx = await fixture();
    await fx.request('admin/model-catalog/refresh', { revision: 0 });
    const prior = await fx.published();
    expect(prior.groups[0]?.models.find(m => m.id === 'new/chat')).toMatchObject({ appliedMultiplier: '0.5' });
    expect(prior.groups[0]?.models.some(m => m.vision)).toBe(false);
    const signed = publishedCatalogSchema.parse((await (await fx.request('model-catalog')).json()).data);
    expect(signed.groups[0]?.models[0]?.appliedMultiplier).toBe('0.25');
    const selection = { apiKeyId: '5', groupId: '1' };
    const preview = (keys = [selection]) => fx.request(path + '/preview', { revision: 1, keys });
    expect((await preview([{ ...selection, groupId: '2' }])).status).toBe(400);
    expect((await preview([selection, selection])).status).toBe(400);
    const saved = visionPanelSchema.parse((await (await preview()).json()).data);
    const queued = saved.batch!.items.filter(row => row.status === 'queued');
    expect(queued).toEqual([{ groupId: '1', model: 'new/chat', platform: 'openai', status: 'queued' }]);
    expect(saved.batch!.items.some(row => row.groupId === '2' && row.status === 'skipped')).toBe(true);
    expect(saved.groups.find(g => g.id === '1')?.apiKeyId).toBe('5');
    expect(JSON.stringify(saved)).not.toContain('sk-fixture');
    expect((await fx.vision.status('another')).groups.some(g => g.apiKeyId)).toBe(false);
    const confirmation = { batchId: saved.batch!.id, requests: 1, confirmed: true };
    expect((await fx.request(path + '/start', { ...confirmation, confirmed: false })).status).toBe(400);
    expect((await fx.request(path + '/start', { ...confirmation, requests: 2 })).status).toBe(409);
    const paid = () => fx.gateway.mock.calls.filter(([url]) => String(url).endsWith('chat/completions'));
    expect(paid()).toHaveLength(0);

    // Our simulated gateway reads the actual pixels. No answer is supplied to the provider.
    fx.gateway.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/models')) return Response.json({ data: [{ id: 'new/chat' }] });
      const sent = JSON.parse(String(init?.body));
      const image = sent.messages[0].content[1].image_url.url;
      const { data, info } = await sharp(Buffer.from(image.split(',')[1], 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const content = Array.from({ length: 6 }, (_, i) => {
        const p = (70 * info.width + 50 + i * 100) * info.channels;
        return data[p]! > 200 ? data[p + 1]! > 200 ? 'Y' : 'R' : data[p + 2]! > 200 ? 'B' : 'G';
      }).join('');
      return Response.json({ choices: [{ message: { content } }] });
    });
    const events = await fx.app.request('/portal/v1/public/vision-events');
    const reader = events.body!.getReader();
    const next = async () => new TextDecoder().decode((await reader.read()).value);
    try {
      expect(await next()).toContain('data: 0');
      const starts = await Promise.all([fx.request(path + '/start', confirmation), fx.request(path + '/start', confirmation)]);
      expect(starts.map(res => res.status).sort()).toEqual([200, 409]);
      await vi.waitFor(async () => expect((await fx.vision.status('42')).batch?.phase).toBe('finished'));
      const latest = await fx.published();
      expect(latest.groups[0]?.models.find(m => m.id === 'new/chat')?.vision).toBe(true);
      expect(latest.revision).toBe(prior.revision);
      expect(latest.publishedAt).toBe(prior.publishedAt);
      expect(latest.groups[0]?.models[0]?.tiers).toEqual(prior.groups[0]?.models[0]?.tiers);
      expect(JSON.stringify(latest)).not.toMatch(/sk-fixture|apiKeyId|Members|queued|admin/);
      expect((await next()).trim()).toBe('data: ' + latest.visionVersion);
      const after = visionPanelSchema.parse((await (await preview()).json()).data);
      expect(after.batch?.items.some(row => row.status === 'queued')).toBe(false);
      expect(paid()).toHaveLength(1);
      expect(JSON.parse(String(paid()[0]?.[1]?.body))).toMatchObject({ max_completion_tokens: 32, model: 'new/chat', stream: false });
    } finally {
      await reader.cancel();
      await fx.vision.close();
    }
  });

  it('uses only exact route tests for Vision, including models the old registry listed as image or text only', async () => {
    const fx = await fixture();
    const path = 'admin/model-catalog/vision';
    const image = 'gpt-6-astra', text = 'deepseek-v4-pro';
    Object.assign(fx.mapping, { [image]: image, [text]: text, 'text-embedding-3': 'text-embedding-3' });
    fx.gateway.mockImplementation(async () => Response.json({ data: [{ id: image }, { id: text }] }));
    const check = vi.spyOn(PlaygroundClient.prototype, 'testVision')
      .mockImplementation(async (_key, model) => model === image ? 'unsupported' : 'supported');
    const preview = (targets?: unknown[]) => fx.request(path + '/preview', {
      revision: 1, keys: [{ groupId: '1', apiKeyId: '5' }], targets,
    });
    const confirm = async (batchId: string) => {
      const result = await fx.request(path + '/start', { batchId, requests: 2, confirmed: true });
      expect(result.status).toBe(200);
      await vi.waitFor(async () => expect((await fx.vision.status('42')).batch?.phase).toBe('finished'));
    };
    try {
      await fx.request('admin/model-catalog/refresh', { revision: 0 });
      const prior = await fx.published();
      expect(prior.groups[0]!.models.every(m => m.vision === undefined)).toBe(true);
      const filters: CatalogFilters = { provider: '', group: '', billing: '', capabilities: ['vision'], search: '' };
      expect(filterModels(listModels(prior), filters, 'name')).toEqual([]);
      const initial = visionPanelSchema.parse((await (await preview()).json()).data);
      const group = initial.groups.find(g => g.id === '1')!;
      expect(group.models.map(m => m.model)).toEqual(expect.arrayContaining([image, text, 'new/chat']));
      expect(group.models.map(m => m.model)).not.toContain('text-embedding-3');
      expect(group.models.map(m => m.model)).not.toContain('waiting');
      expect(initial.batch!.items.filter(i => i.status === 'queued').map(i => i.model)).toEqual([text, image]);
      expect(check).not.toHaveBeenCalled();
      await confirm(initial.batch!.id);
      const first = await fx.published();
      expect(first.groups[0]!.models.find(m => m.id === image)?.vision).toBe(false);
      expect(filterModels(listModels(first), filters, 'name').map(r => r.model.id)).toEqual([text]);
      const known = visionPanelSchema.parse((await (await preview()).json()).data);
      expect(known.batch!.items.some(i => i.status === 'queued')).toBe(false);
      expect(known.groups.find(g => g.id === '2')!.models.every(m => m.previous === undefined)).toBe(true);
      const targets = known.groups.find(g => g.id === '1')!.models.filter(m => m.previous !== undefined)
        .map(m => ({ ...m, groupId: '1' }));
      expect(targets.map(t => t.previous)).toEqual([true, false]);
      expect((await preview([targets[0], targets[0]])).status).toBe(400);
      expect((await preview([{ groupId: '1', platform: 'openai', model: 'waiting' }])).status).toBe(409);
      expect((await preview([{ groupId: '1', platform: 'openai', model: text }])).status).toBe(409);
      const retry = visionPanelSchema.parse((await (await preview(targets)).json()).data);
      expect(check).toHaveBeenCalledTimes(2);
      check.mockImplementation(async (_key, model) => model === image ? 'supported' : 'inconclusive');
      await confirm(retry.batch!.id);
      const final = await fx.published();
      expect(check).toHaveBeenCalledTimes(4);
      expect(final.groups[0]!.models.filter(m => m.vision).map(m => m.id)).toEqual([text, image]);
      expect(final.visionVersion).not.toBe(first.visionVersion);
      expect(final.revision).toBe(prior.revision);
      expect(final.publishedAt).toBe(prior.publishedAt);
      expect((await preview(targets)).status).toBe(409);
    } finally {
      check.mockRestore();
      await fx.vision.close();
    }
  });

  it('will not test a stale preview or send after admin access is revoked', async () => {
    const fx = await fixture();
    const root = 'admin/model-catalog';
    const review = async (revision: number) => {
      await fx.request(root + '/refresh', { revision });
      const result = await fx.request(root + '/vision/preview', { revision: revision + 1, keys: [{ apiKeyId: '5', groupId: '1' }] });
      return { batchId: (await result.json()).data.batch.id, requests: 1, confirmed: true as const };
    };
    const previous = await review(0);
    await fx.request(root + '/refresh', { revision: 1 });
    expect((await fx.request(root + '/vision/start', previous)).status).toBe(409);
    const current = await review(2);
    await fx.vision.start('42', current, async () => null);
    await vi.waitFor(async () => expect((await fx.vision.status('42')).batch?.phase).toBe('finished'));
    expect(fx.gateway.mock.calls.every(([url]) => String(url).endsWith('/models'))).toBe(true);
    expect((await fx.published()).visionVersion).toBeUndefined();
  });

  it('keeps uncertain Vision results retryable and only treats explicit image rejection as unsupported', async () => {
    const check = (status: number, body: unknown) => {
      const client = new PlaygroundClient('https://gateway.invalid/v1', async () => Response.json(body, { status }));
      return client.testVision('fixture', 'new/chat', 'data:image/png;base64,AA==', 'YYGGBB', new AbortController().signal);
    };
    expect(await check(200, { choices: [{ message: { content: 'I can see it.' } }] })).toBe('inconclusive');
    expect(await check(200, { choices: [{ message: { content: 'YYGGBR' } }] })).toBe('inconclusive');
    expect(await check(429, { error: { code: 'unsupported_image_input' } })).toBe('inconclusive');
    expect(await check(400, { error: { message: 'Invalid image URL.' } })).toBe('inconclusive');
    expect(await check(422, { error: { message: 'This model does not support images.' } })).toBe('unsupported');
  });

  it('compares matching offers without combining groups, tiers or units, including free and missing rates', async () => {
    const api = upstream();
    const { snapshot } = await discover(api.read, empty);
    const data = visibleCatalog(snapshot, { groups: api.groups.slice(0, 2), rates: { 2: 0.25 } }, { results: {}, version: '0' });
    const standard = data.groups.find(g => g.id === '1')!.models.find(m => m.id === 'new/chat')!;
    standard.vision = true;
    standard.tiers.push({ label: '>100K', min: 100000, max: null, rates: { input: '7', output: '0.01' } });
    const items = listModels(data);
    const options: CatalogFilters = { provider: '', search: 'new/chat', group: '', billing: '', capabilities: [] };
    const bestOutput = filterModels(items, options, 'output')[0]!;
    expect(bestOutput.start.tier?.rates).toEqual({ input: '7', output: '0.01' });
    expect(bestOutput.start.model.appliedMultiplier).toBe('0.5');
    expect(filterModels(items, options, 'input')[0]?.start.group.id).toBe('2');
    expect(filterModels(items, options, 'multiplier')[0]?.start.model.appliedMultiplier).toBe('0.25');
    expect(filterModels(items, options, 'cacheRead')[0]?.value).toBe(0);
    expect(filterModels(items, { ...options, group: '2', capabilities: ['vision'] }, 'name')).toHaveLength(0);
    expect(filterModels(items, { ...options, capabilities: ['vision','cache','chat'] }, 'name')[0]?.model.offers).toHaveLength(1);
    expect(filterModels(items, { ...options, search: '', billing: 'per_request' }, 'perRequest')[0]?.model.id).toBe('tool');
    expect(filterModels(items, { ...options, search: '' }, 'perRequest').at(-1)?.value).toBe(Infinity);
  });

  it('deduplicates across groups, keeps the exact ID without a detail URL and escapes example IDs', async () => {
    const api = upstream();
    const { snapshot } = await discover(api.read, empty);
    const data = visibleCatalog(snapshot, { groups: api.groups, rates: {} });
    const items = listModels(data);
    expect(items.filter(m => m.id === 'new/chat')).toHaveLength(1);
    expect(items.find(m => m.id === 'new/chat')?.offers).toHaveLength(3);
    const id = "alias/a/b'\"?#";
    data.groups[0]!.models[0]!.id = id;
    expect(listModels(data).find(m => m.id === id)).not.toHaveProperty('path');
    const examples = publishedModelExamples(id, 'https://api.kineticrouter.com/v1');
    expect(examples.node).toContain(JSON.stringify(id));
    expect(examples.curl).toContain("'\"'\"'");
  });
});
