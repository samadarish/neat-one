import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sub2ApiClient, mapUser, readCapabilities } from '@kineticrouter/sub2api-client';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { createSession, type PortalSession } from '../apps/bff/src/session-store';

vi.mock('@hono/node-server/conninfo', () => ({ getConnInfo: () => ({ remote: { address: '127.0.0.1' } }) }));

const rawUser = { id: 41, email: 'owner@example.com', username: 'owner', role: 'user', status: 'active', balance: '5.00', concurrency: 2 };
const tokens = () => ({ accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 600_000 });
const json = (data: unknown) => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
const instances: Array<ReturnType<typeof createApp>> = [];

function portal(passwordAccepted = true) {
  const upstream = vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/api/v1/', '');
    if (path === 'auth/login') return json({ access_token: 'access', refresh_token: 'refresh', expires_in: 600, user: rawUser });
    if (path === 'auth/logout') return json({});
    if (path === 'settings/public') return json({});
    if (path === 'user/profile') return json(rawUser);
    if (path === 'user/password' && init?.method === 'PUT') {
      return passwordAccepted ? json({}) : new Response(JSON.stringify({ code: 400, message: 'Current password is incorrect.' }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected fixture request: ${path}`);
  });
  const instance = createApp(undefined, {
    client: new Sub2ApiClient('https://account.invalid/api/v1', upstream), analyticsEnabled: false,
    writeGates: { keys: true, profile: true, redeem: true, announcements: true },
  });
  instances.push(instance);
  return { ...instance, upstream };
}

async function seed(instance: ReturnType<typeof portal>, count: number, user = rawUser) {
  const sessions: PortalSession[] = [];
  for (let index = 0; index < count; index++) {
    const session = createSession({ user: mapUser(user), capabilities: readCapabilities({}, { keys: true, profile: true, redeem: true }), tokens: tokens() });
    session.createdAt += index;
    await instance.store.set(session);
    sessions.push(session);
  }
  return sessions;
}

const signedIn = (session: PortalSession) => ({ cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' });

afterEach(async () => { for (const instance of instances.splice(0)) await instance.store.close(); });

describe('sessions per account', () => {
  it('signs out the oldest session when an account signs in on an eleventh device', async () => {
    const instance = portal();
    const existing = await seed(instance, 10);
    const other = (await seed(instance, 1, { ...rawUser, id: 42, email: 'other@example.com' }))[0]!;

    const login = await instance.app.request('/portal/v1/auth/password/login', {
      method: 'POST', headers: { origin: config.portalOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: rawUser.email, password: 'correct horse battery staple' }),
    });
    expect(login.status).toBe(200);

    expect(await instance.store.get(existing[0]!.id)).toBeNull();
    for (const session of existing.slice(1)) expect(await instance.store.get(session.id)).not.toBeNull();
    expect(await instance.store.userSessionIds(String(rawUser.id))).toHaveLength(10);
    // Another account's session is never counted or touched.
    expect(await instance.store.get(other.id)).not.toBeNull();
    // The session that was signed out also had its account token revoked upstream.
    expect(instance.upstream.mock.calls.filter(([input]) => String(input).endsWith('/auth/logout'))).toHaveLength(1);
  });

  it('keeps every session while the account stays within the limit', async () => {
    const instance = portal();
    const existing = await seed(instance, 9);
    const login = await instance.app.request('/portal/v1/auth/password/login', {
      method: 'POST', headers: { origin: config.portalOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: rawUser.email, password: 'correct horse battery staple' }),
    });
    expect(login.status).toBe(200);
    for (const session of existing) expect(await instance.store.get(session.id)).not.toBeNull();
    expect(await instance.store.userSessionIds(String(rawUser.id))).toHaveLength(10);
  });
});

describe('password change', () => {
  const change = (instance: ReturnType<typeof portal>, session: PortalSession) => instance.app.request('/portal/v1/me/password', {
    method: 'PUT', headers: signedIn(session), body: JSON.stringify({ oldPassword: 'old password value', newPassword: 'new password value 1' }),
  });

  it('signs out every other session of the account and keeps the one that made the change', async () => {
    const instance = portal();
    const [current, ...others] = await seed(instance, 4);
    const stranger = (await seed(instance, 1, { ...rawUser, id: 42, email: 'other@example.com' }))[0]!;

    const response = await change(instance, current!);
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ updated: true });

    expect(await instance.store.get(current!.id)).not.toBeNull();
    for (const session of others) expect(await instance.store.get(session.id)).toBeNull();
    expect(await instance.store.get(stranger.id)).not.toBeNull();
    // A signed-out browser is refused on its next request.
    expect((await instance.app.request('/portal/v1/me', { headers: signedIn(others[0]!) })).status).toBe(401);
  });

  it('leaves other sessions alone when the account service rejects the change', async () => {
    const instance = portal(false);
    const [current, ...others] = await seed(instance, 3);
    expect((await change(instance, current!)).status).toBe(400);
    for (const session of others) expect(await instance.store.get(session.id)).not.toBeNull();
  });

  it('still reports the change when the other sessions cannot be listed', async () => {
    const instance = portal();
    const [current, other] = await seed(instance, 2);
    vi.spyOn(instance.store, 'userSessionIds').mockRejectedValue(new Error('store unavailable'));
    expect((await change(instance, current!)).status).toBe(200);
    expect(await instance.store.get(other!.id)).not.toBeNull();
  });
});

describe('profile reads', () => {
  it('do not rewrite the session when the profile has not changed', async () => {
    const instance = portal();
    const [session] = await seed(instance, 1);
    const write = vi.spyOn(instance.store, 'set');
    for (const path of ['/me', '/me']) expect((await instance.app.request(`/portal/v1${path}`, { headers: signedIn(session!) })).status).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(write).not.toHaveBeenCalled();
  });

  it('save the session when the account changed upstream', async () => {
    const instance = portal();
    const [session] = await seed(instance, 1, { ...rawUser, balance: '1.00' });
    expect((await instance.app.request('/portal/v1/me', { headers: signedIn(session!) })).status).toBe(200);
    await vi.waitFor(async () => expect((await instance.store.get(session!.id))?.user.balance).toBe('5.00'));
  });

  it('save an unchanged session once it has gone an hour without a write', async () => {
    const instance = portal();
    const session = createSession({ user: mapUser(rawUser), capabilities: readCapabilities({}, { keys: true, profile: true, redeem: true }), tokens: tokens() });
    session.updatedAt = Date.now() - 61 * 60 * 1000;
    await instance.store.set(session);
    expect((await instance.app.request('/portal/v1/me', { headers: signedIn(session) })).status).toBe(200);
    await vi.waitFor(async () => expect((await instance.store.get(session.id))!.updatedAt).toBeGreaterThan(session.updatedAt));
  });
});

describe('malformed request bodies', () => {
  it.each(['{"email": ', ''])('are answered as a client error, not a portal failure: %j', async body => {
    const instance = portal();
    const response = await instance.app.request('/portal/v1/auth/password/login', {
      method: 'POST', headers: { origin: config.portalOrigin, 'content-type': 'application/json' }, body,
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('VALIDATION_ERROR');
    expect(instance.upstream).not.toHaveBeenCalled();
  });
});
