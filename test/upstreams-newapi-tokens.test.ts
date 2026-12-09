import { describe, expect, it, vi } from 'vitest';
import type { UpstreamInput } from '@kineticrouter/portal-contract/upstreams';
import { newApiAdapter, oneApiAdapter, sub2apiAdapter } from '@kineticrouter/upstream-client';
import { CLOUDFLARE_BLOCKED, CLOUDFLARE_CHALLENGE, cloudflareReplyOf, isCloudflareChallenge } from '../apps/bff/src/upstreams/cloudflare';
import { resolveAuth } from '../apps/bff/src/upstreams/connection';
import { payloadsFor, templateFor } from '../apps/bff/src/upstreams/fixtures/demo';
import { HttpTransport, tokenRefusal } from '../apps/bff/src/upstreams/http-transport';
import { sub2apiSessionClient } from '../apps/bff/src/upstreams/panel-session';
import type { SafeFetch } from '../apps/bff/src/upstreams/safe-fetch';
import { createCredentialBox } from '../apps/bff/src/upstreams/secrets';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type StoredAuth, type UpstreamRecord } from '../apps/bff/src/upstreams/store';
import { runSync } from '../apps/bff/src/upstreams/sync';
import { TransportError } from '../apps/bff/src/upstreams/transport';

/**
 * New API access tokens (legacy ones with a user ID, personal ones starting
 * nap_ without), the panel's own codes for a refused token, and Cloudflare's
 * bot check in front of a panel. Fake panels only: nothing here reaches a
 * network.
 */

const NOW = Date.UTC(2026, 11, 2, 12);
const BASE = 'https://panel.example.com';
const KEY = 'k'.repeat(24) + '-newapi-tokens-sealing-key';
const NAP = 'nap_' + 'A1b2C3d4'.repeat(5) + 'xyz';
const LEGACY = 'legacy-token-0123456789abcdef';
const funding = { unit: 'USD' as const, unitsPerRawUnit: 1, basis: 'average' as const, purchases: [{ paid: { amount: 5, currency: 'USD' as const }, received: 5 }] };

type Call = { path: string; query: Record<string, string>; authorization: string | null; user: string | null };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const challenge = (status = 403, headers: Record<string, string> = { 'cf-mitigated': 'challenge' }) => new Response(
  '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>',
  { status, headers: { 'content-type': 'text/html; charset=UTF-8', server: 'cloudflare', ...headers } },
);

/** A fake New API or One API panel answering the fixture's replies to any token; `route` answers first. */
function panel(platform: 'newapi' | 'oneapi', route?: (call: Call) => Response | undefined) {
  const payloads = payloadsFor(templateFor(platform, 'tokens'), NOW);
  const calls: Call[] = [];
  const fetch: SafeFetch = async (url, init = {}) => {
    const parsed = new URL(url);
    const headers = new Headers(init.headers);
    const call = { path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), authorization: headers.get('authorization'), user: headers.get('new-api-user') };
    calls.push(call);
    const special = route?.(call);
    if (special) return special;
    const key = platform === 'newapi'
      ? ({ '/api/status': 'status', '/api/user/self': 'self', '/api/user/self/groups': 'groups', '/api/pricing': 'pricing' } as Record<string, string>)[call.path] ?? (call.query.type === '5' ? 'errors' : 'logs')
      : ({ '/api/user/self': 'self', '/api/user/available_models': 'models' } as Record<string, string>)[call.path] ?? 'logs';
    return json(payloads[key]);
  };
  return { fetch, calls };
}

const recordOf = (platform: UpstreamRecord['platform'], extra: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: `p-${platform}`, name: 'Panel', platform, baseUrl: BASE, website: '', icon: null, iconCheckedAt: null, routes: [], routeTests: [], preferredRoute: null,
  errorLogRead: false, auth: { method: 'access_token', tokenHint: '…' }, funding, notes: '', createdAt: new Date(NOW - 86_400_000).toISOString(),
  lastSync: { status: 'never', at: null, message: null, dataFrom: null }, credentialsRejected: false, ...extra,
});
const transport = (fetch: SafeFetch) => new HttpTransport(fetch, { providersAtOnce: 4, wait: async () => {} });
const failureOf = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error as TransportError; }
  throw new Error('Expected the read to fail.');
};
const token = (accessToken: string, userId?: string): StoredAuth => ({ method: 'access_token', accessToken, ...(userId ? { userId } : {}) });

describe('New API personal access tokens', () => {
  it('needs no user ID for a nap_ token, and still asks for one with a legacy token', () => {
    expect(resolveAuth({ method: 'access_token', accessToken: NAP }, 'newapi')).toEqual({ method: 'access_token', accessToken: NAP });
    expect(resolveAuth({ method: 'access_token', accessToken: ` ${NAP}` }, 'newapi')).toMatchObject({ method: 'access_token' });
    expect(() => resolveAuth({ method: 'access_token', accessToken: LEGACY }, 'newapi')).toThrow(expect.objectContaining({ code: 'USER_ID_REQUIRED', message: expect.stringContaining('nap_') }));
    expect(resolveAuth({ method: 'access_token', userId: '7', accessToken: LEGACY }, 'newapi')).toEqual({ method: 'access_token', userId: '7', accessToken: LEGACY });
    // Editing a provider without retyping its token: the stored nap_ token still needs no user ID.
    expect(resolveAuth({ method: 'access_token' }, 'newapi', token(NAP))).toEqual({ method: 'access_token', accessToken: NAP });
    expect(() => resolveAuth({ method: 'access_token' }, 'newapi', token(LEGACY))).toThrow(expect.objectContaining({ code: 'USER_ID_REQUIRED' }));
    // One API never needs one.
    expect(resolveAuth({ method: 'access_token', accessToken: LEGACY }, 'oneapi')).toEqual({ method: 'access_token', accessToken: LEGACY });
  });

  it('always sends Authorization: Bearer, and New-Api-User only when a user ID is saved', async () => {
    const personal = panel('newapi');
    await transport(personal.fetch).readAll({ record: recordOf('newapi'), auth: token(NAP) }, newApiAdapter, NOW);
    const signed = personal.calls.filter(call => call.path !== '/api/status');
    expect(signed.length).toBeGreaterThan(3);
    expect(signed.every(call => call.authorization === `Bearer ${NAP}` && call.user === null)).toBe(true);
    const legacy = panel('newapi');
    await transport(legacy.fetch).readAll({ record: recordOf('newapi'), auth: token(LEGACY, '7') }, newApiAdapter, NOW);
    expect(legacy.calls.filter(call => call.path !== '/api/status').every(call => call.authorization === `Bearer ${LEGACY}` && call.user === '7')).toBe(true);
    // New API's status is public and goes out without the token.
    expect(legacy.calls.find(call => call.path === '/api/status')).toMatchObject({ authorization: null, user: null });
  });

  it.each([
    ['ACCESS_TOKEN_EXPIRED', 401, 'has expired'],
    ['ACCESS_TOKEN_LEGACY_RETIRED', 401, 'starts with nap_'],
    ['ACCESS_TOKEN_SCOPE_DENIED', 403, 'profile:read and usage:read'],
  ])('turns %s into plain words saying which token to create', async (code, status, words) => {
    const fake = panel('newapi', call => call.path === '/api/user/self' ? json({ success: false, message: 'Unauthorized', code }, status) : undefined);
    const error = await failureOf(transport(fake.fetch).readAll({ record: recordOf('newapi'), auth: token(NAP) }, newApiAdapter, NOW));
    expect(error).toBeInstanceOf(TransportError);
    expect(error.code).toBe('AUTH_REJECTED');
    expect(error.message).toContain(words);
    expect(error.message).not.toContain(NAP);
  });

  it('reads the code from a refusal sent as a 200 reply too, and keeps the general words for any other refusal', () => {
    expect(tokenRefusal(JSON.stringify({ success: false, message: 'x', code: 'ACCESS_TOKEN_EXPIRED' }))).toContain('has expired');
    expect(tokenRefusal('{"success":false,"message":"Legacy access tokens have been retired (ACCESS_TOKEN_LEGACY_RETIRED)"}')).toContain('nap_');
    expect(tokenRefusal(JSON.stringify({ success: false, message: '无权进行此操作' }))).toBeUndefined();
  });

  it('takes a refusal of the price list for a panel that hides it, not for a refused token, and keeps syncing', async () => {
    const store = new MemoryUpstreamStore();
    const credentials = createCredentialBox({ mode: 'live', encryptionKey: KEY });
    // New API with its pricing page turned off: RootAuth answers a customer's signed request with 403.
    const fake = panel('newapi', call => call.path === '/api/pricing' ? json({ success: false, message: 'Unauthorized, insufficient privileges', code: 'AUTH_INSUFFICIENT_PRIVILEGE' }, 403) : undefined);
    const read = await failureOf(transport(fake.fetch).readAll({ record: recordOf('newapi'), auth: token(NAP) }, newApiAdapter, NOW));
    expect(read).toMatchObject({ code: 'UNEXPECTED_REPLY', message: expect.stringContaining('hides its price list') });
    const service = new UpstreamService(store, transport(fake.fetch), undefined, undefined, { credentials });
    const record = recordOf('newapi');
    await store.saveProvider(record, credentials.seal({ providerId: record.id, origin: BASE, auth: token(NAP) }));
    await runSync(service, transport(fake.fetch), record.id, NOW);
    expect((await store.getProvider(record.id))!).toMatchObject({ credentialsRejected: false, lastSync: { status: 'error', message: expect.stringContaining('hides its price list') } });
    // Nothing stops the next sync: it asks the panel again.
    const before = fake.calls.length;
    await runSync(service, transport(fake.fetch), record.id, NOW);
    expect(fake.calls.length).toBeGreaterThan(before);
  });

  it('counts a refusal as a refused token only from /api/user/self, or with New API’s own token codes', async () => {
    const elsewhere = panel('newapi', call => call.path === '/api/log/self' ? json({ success: false, message: 'Forbidden' }, 401) : undefined);
    expect(await failureOf(transport(elsewhere.fetch).readAll({ record: recordOf('newapi'), auth: token(NAP) }, newApiAdapter, NOW))).toMatchObject({ code: 'UNEXPECTED_REPLY', message: 'The panel refused /api/log/self (HTTP 401).' });
    const inReply = panel('newapi', call => call.path === '/api/user/self/groups' ? json({ success: false, message: 'Unauthorized' }) : undefined);
    expect(await failureOf(transport(inReply.fetch).readAll({ record: recordOf('newapi'), auth: token(NAP) }, newApiAdapter, NOW))).toMatchObject({ code: 'UNEXPECTED_REPLY' });
    const scope = panel('newapi', call => call.path === '/api/log/self' ? json({ success: false, message: 'denied', code: 'ACCESS_TOKEN_SCOPE_DENIED' }, 403) : undefined);
    expect(await failureOf(transport(scope.fetch).readAll({ record: recordOf('newapi'), auth: token(NAP) }, newApiAdapter, NOW))).toMatchObject({ code: 'AUTH_REJECTED', message: expect.stringContaining('usage:read') });
    const self = panel('oneapi', call => call.path === '/api/user/self' ? json({ success: false, message: '无权进行此操作，未登录且未提供 access token' }, 401) : undefined);
    expect(await failureOf(transport(self.fetch).readAll({ record: recordOf('oneapi'), auth: token(LEGACY) }, oneApiAdapter, NOW))).toMatchObject({ code: 'AUTH_REJECTED' });
  });

  it('keeps an expired token from being tried again by itself, with the plain words on the provider', async () => {
    const store = new MemoryUpstreamStore();
    const credentials = createCredentialBox({ mode: 'live', encryptionKey: KEY });
    const fake = panel('newapi', call => call.path === '/api/user/self' ? json({ success: false, message: 'Unauthorized', code: 'ACCESS_TOKEN_EXPIRED' }, 401) : undefined);
    const service = new UpstreamService(store, transport(fake.fetch), undefined, undefined, { credentials });
    const record = recordOf('newapi');
    await store.saveProvider(record, credentials.seal({ providerId: record.id, origin: BASE, auth: token(NAP) }));
    await runSync(service, transport(fake.fetch), record.id, NOW);
    expect((await store.getProvider(record.id))!).toMatchObject({ credentialsRejected: true, lastSync: { status: 'error', message: expect.stringContaining('has expired') } });
  });
});

describe('Cloudflare’s bot check in front of a panel', () => {
  it('knows the challenge by its header, its page, or a Cloudflare 403 or 503 page, and not a panel’s own page', () => {
    const headers = (values: Record<string, string>) => new Headers(values);
    expect(isCloudflareChallenge(headers({ 'cf-mitigated': 'challenge' }), 403)).toBe(true);
    expect(isCloudflareChallenge(headers({}), 403, '<html><title>Just a moment...</title></html>')).toBe(true);
    expect(isCloudflareChallenge(headers({ server: 'cloudflare' }), 503, '<html><body>Checking your browser</body></html>')).toBe(true);
    expect(isCloudflareChallenge(headers({ server: 'cloudflare' }), 200, '<!doctype html><title>Panel</title>')).toBe(false);
    expect(isCloudflareChallenge(headers({ server: 'nginx' }), 403, '<html>Forbidden</html>')).toBe(false);
    expect(isCloudflareChallenge(headers({}), 401, '{"success":false}')).toBe(false);
  });

  it('leaves the panel’s own pages behind Cloudflare to the usual messages, and names a block or rate-limit page apart', () => {
    const cf = new Headers({ server: 'cloudflare', 'content-type': 'text/html' });
    // Every proxied reply says server: cloudflare, and Bot Fight Mode's JavaScript detections go into every page.
    const detections = '<script>window.__CF$cv$params={r:\'8f00\'};a.src=\'/cdn-cgi/challenge-platform/scripts/jsd/main.js\';</script>';
    expect(cloudflareReplyOf(cf, 503, '<html><head><title>503 Service Temporarily Unavailable</title></head><body><center>nginx</center></body></html>')).toBeUndefined();
    expect(cloudflareReplyOf(cf, 200, `<!doctype html><html><head><title>New API</title></head><body><div id="root"></div>${detections}</body></html>`)).toBeUndefined();
    expect(cloudflareReplyOf(cf, 502, `<!doctype html><html><head><title>502 Bad Gateway</title></head><body>${detections}</body></html>`)).toBeUndefined();
    // Cloudflare's own block (1020) and rate-limit (1015) pages are not a bot check, but are named as Cloudflare's.
    expect(cloudflareReplyOf(cf, 429, '<!DOCTYPE html><html><head><title>Access denied | panel.example.com used Cloudflare to restrict access</title></head><body>Error 1015 You are being rate limited</body></html>')).toBe('blocked');
    expect(cloudflareReplyOf(cf, 403, '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body><div id="cf-error-details">Error code: 1020</div></body></html>')).toBe('blocked');
    expect(cloudflareReplyOf(new Headers({ server: 'nginx' }), 429, '<html>Error 1015</html>')).toBeUndefined();
    // A challenge page still is one, with or without the header.
    expect(cloudflareReplyOf(cf, 403, '<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script></body></html>')).toBe('challenge');
  });

  it('says HTTP 503 for a panel’s maintenance page behind Cloudflare, and names a Cloudflare block on New API', async () => {
    const maintenance = panel('newapi', call => call.path === '/api/user/self' ? new Response('<html><head><title>503 Service Temporarily Unavailable</title></head><body>nginx</body></html>', { status: 503, headers: { 'content-type': 'text/html', server: 'cloudflare' } }) : undefined);
    expect(await failureOf(transport(maintenance.fetch).readAll({ record: recordOf('newapi'), auth: token(NAP) }, newApiAdapter, NOW))).toMatchObject({ code: 'UNEXPECTED_REPLY', message: 'The panel answered /api/user/self with HTTP 503.' });
    const blocked = panel('newapi', call => call.path === '/api/user/self' ? new Response('<!DOCTYPE html><html><head><title>Access denied | panel.example.com used Cloudflare to restrict access</title></head><body>Error 1020</body></html>', { status: 403, headers: { 'content-type': 'text/html', server: 'cloudflare' } }) : undefined);
    expect(await failureOf(transport(blocked.fetch).readAll({ record: recordOf('newapi'), auth: token(NAP) }, newApiAdapter, NOW))).toMatchObject({ code: 'UNEXPECTED_REPLY', message: CLOUDFLARE_BLOCKED });
  });

  it('names it on a New API panel instead of calling the token refused, and does not stop later syncs', async () => {
    const fake = panel('newapi', call => call.path === '/api/user/self' ? challenge() : undefined);
    const error = await failureOf(transport(fake.fetch).readAll({ record: recordOf('newapi'), auth: token(NAP) }, newApiAdapter, NOW));
    expect(error).toMatchObject({ code: 'UNEXPECTED_REPLY', message: CLOUDFLARE_CHALLENGE });
    const store = new MemoryUpstreamStore();
    const credentials = createCredentialBox({ mode: 'live', encryptionKey: KEY });
    const service = new UpstreamService(store, transport(fake.fetch), undefined, undefined, { credentials });
    const record = recordOf('newapi');
    await store.saveProvider(record, credentials.seal({ providerId: record.id, origin: BASE, auth: token(NAP) }));
    await runSync(service, transport(fake.fetch), record.id, NOW);
    expect((await store.getProvider(record.id))!).toMatchObject({ credentialsRejected: false, lastSync: { status: 'error', message: CLOUDFLARE_CHALLENGE } });
  });

  it('names it on a challenge page served with 503 and no header', async () => {
    const fake = panel('newapi', call => call.path === '/api/pricing' ? challenge(503, {}) : undefined);
    expect(await failureOf(transport(fake.fetch).readAll({ record: recordOf('newapi'), auth: token(NAP) }, newApiAdapter, NOW))).toMatchObject({ message: CLOUDFLARE_CHALLENGE });
  });

  it('names it on a One API panel, which otherwise sends its token as it is', async () => {
    const plain = panel('oneapi');
    await transport(plain.fetch).readAll({ record: recordOf('oneapi'), auth: token(LEGACY) }, oneApiAdapter, NOW);
    expect(plain.calls.every(call => call.authorization === LEGACY && call.user === null)).toBe(true);
    const blocked = panel('oneapi', call => call.path === '/api/user/self' ? challenge() : undefined);
    expect(await failureOf(transport(blocked.fetch).readAll({ record: recordOf('oneapi'), auth: token(LEGACY) }, oneApiAdapter, NOW))).toMatchObject({ code: 'UNEXPECTED_REPLY', message: CLOUDFLARE_CHALLENGE });
  });

  it('names it on a Sub2API panel, for a password sign-in and for the session calls of Connect', async () => {
    const fetch: SafeFetch = async () => challenge();
    const password: StoredAuth = { method: 'password', login: 'ops@example.com', password: 'right-password' };
    const read = await failureOf(transport(fetch).readAll({ record: recordOf('sub2api', { auth: { method: 'password', login: 'ops@example.com' } }), auth: password }, sub2apiAdapter, NOW));
    expect(read).toMatchObject({ code: 'UNEXPECTED_REPLY', message: CLOUDFLARE_CHALLENGE });
    const session = sub2apiSessionClient(fetch);
    await expect(session.me(BASE, 'a.b.c')).rejects.toMatchObject({ code: 'UNEXPECTED_REPLY', message: CLOUDFLARE_CHALLENGE });
    await expect(session.refresh(BASE, `rt_${'0'.repeat(64)}`)).rejects.toMatchObject({ message: CLOUDFLARE_CHALLENGE });
  });
});

describe('the provider form with New API tokens', () => {
  it('adds a New API provider with a nap_ token and no user ID', async () => {
    const store = new MemoryUpstreamStore();
    const fake = panel('newapi');
    const service = new UpstreamService(store, transport(fake.fetch),
      { async get(url) { return { status: 404, contentType: 'text/plain', body: new Uint8Array(), url }; } },
      { async ping() { return { ok: true, ms: 40 }; } },
      { credentials: createCredentialBox({ mode: 'live', encryptionKey: KEY }) });
    const input: UpstreamInput = { name: 'PAT Relay', platform: 'newapi', baseUrl: BASE, website: '', routes: [], preferredRoute: null, auth: { method: 'access_token', accessToken: NAP }, funding, notes: '' };
    const view = await service.create(input);
    expect(view.auth).toEqual({ method: 'access_token', tokenHint: `…${NAP.slice(-4)}` });
    await vi.waitFor(async () => expect((await store.getProvider(view.id))!.lastSync.status).toBe('ok'));
    expect(fake.calls.filter(call => call.path !== '/api/status').every(call => call.user === null)).toBe(true);
  });
});
