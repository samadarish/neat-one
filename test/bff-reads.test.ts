import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCapabilities, Sub2ApiClient } from '@kineticrouter/sub2api-client';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { logStorageFailure, logger } from '../apps/bff/src/logger';
import { createSession } from '../apps/bff/src/session-store';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const apps: ReturnType<typeof createApp>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await Promise.all([
    app.store.close(), app.analytics.close(), app.upstreams.close(), app.supportRealtime.close(),
    app.websiteSettings.close(), app.playgroundSettings.close(), app.authFlows.close(), app.conversations.close(),
  ]);
});

async function fixture() {
  const profile = { id: '42', role: 'admin', status: 'active', username: 'Admin', email: 'admin@example.test', avatarUrl: null, balance: '0', concurrency: 1 };
  const queue = gate();
  let failed = false;
  const paths: string[] = [];
  const client = new Sub2ApiClient('https://account.test/api/v1', async input => {
    const path = new URL(String(input)).pathname.slice('/api/v1/'.length);
    paths.push(path);
    await queue.wait;
    if (failed) return Response.json({ message: 'Unavailable' }, { status: 503 });
    const data = path === 'user/profile' ? profile : path === 'groups/available' ? [] : {};
    return Response.json({ code: 0, data });
  });
  const instance = createApp(undefined, { client, upstreams: { enabled: true, mode: 'demo', instant: true } });
  apps.push(instance);
  async function newSession() {
    const session = createSession({
      user: { ...profile }, capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
      tokens: { accessToken: 'fixture', refreshToken: 'fixture', expiresAt: Date.now() + 600000 },
    });
    await instance.store.set(session);
    return session;
  }
  const first = await newSession();
  const read = (path: string, session = first) => instance.app.request('/portal/v1/' + path,
    { headers: { cookie: `${config.sessionCookieName}=${session.id}` } });
  return { ...queue, read, newSession, paths, first, profile, store: instance.store, fail: (value: boolean) => { failed = value; } };
}

describe('simultaneous portal reads', () => {
  it('shares only matching reads while they are pending and gives every caller its own response', async () => {
    const f = await fixture();
    const pages = ['dashboard', 'me', 'groups', 'groups/model-catalog', 'usage/summary', 'usage/summary'];
    const pending = Promise.all(pages.map(path => f.read(path)));
    await vi.waitFor(() => expect(f.paths).toHaveLength(6));
    f.release();
    const responses = await pending;
    expect(responses.map(r => r.status)).toEqual(pages.map(() => 200));
    expect(new Set(responses.map(r => r.headers.get('x-request-id'))).size).toBe(pages.length);
    expect(f.paths.filter(path => path === 'user/profile')).toHaveLength(1);
    expect(f.paths.filter(path => path === 'groups/available')).toHaveLength(1);
    await f.read('groups');
    expect(f.paths).toHaveLength(7);
  });

  it('keeps distinct sessions, session revisions and date ranges independent', async () => {
    const f = await fixture();
    const other = await f.newSession();
    const first = f.read('groups');
    await vi.waitFor(() => expect(f.paths).toHaveLength(1));
    await f.store.set({ ...f.first, revision: f.first.revision + 1 });
    const requests = [first, f.read('groups', other), f.read('groups'), f.read('usage/summary?startDate=2025-05-01&endDate=2025-05-02'), f.read('usage/summary?startDate=2025-05-02&endDate=2025-05-03')];
    f.release();
    const responses = await Promise.all(requests);
    expect(responses.every(r => r.ok)).toBe(true);
    expect(f.paths.filter(path => path === 'groups/available')).toHaveLength(3);
    expect(f.paths.filter(path => path === 'usage/stats')).toHaveLength(2);
  });

  it('releases shared work on failure and rechecks the admin role for the next request', async () => {
    const f = await fixture();
    const path = 'admin/upstreams/meta';
    f.fail(true);
    const requests = [f.read(path), f.read(path)];
    await vi.waitFor(() => expect(f.paths).toHaveLength(1));
    f.release();
    expect((await Promise.all(requests)).map(r => r.status)).toEqual([503, 503]);
    f.fail(false);
    expect((await f.read(path)).status).toBe(200);
    f.profile.role = 'user';
    expect((await f.read('admin/website/settings')).status).toBe(403);
    expect(f.paths.filter(path => path === 'user/profile')).toHaveLength(3);
  });
});

it('keeps the no-store policy and request ID on early body size errors', async () => {
  const instance = createApp();
  apps.push(instance);
  const result = await instance.app.request('/portal/v1/auth/password/login', {
    method: 'POST', body: 'x'.repeat(131073), headers: { 'x-request-id': 'fixture-1', 'content-length': '131073' },
  });
  expect(result.status).toBe(413);
  expect(result.headers.get('cache-control')).toContain('no-store');
  expect(result.headers.get('x-request-id')).toBe('fixture-1');
  expect(await result.json()).toMatchObject({ requestId: 'fixture-1' });
});

it('keeps failure metadata and excludes exception text, library payloads and session values from logs', () => {
  const target = logger as unknown as Record<symbol, unknown>;
  const stream = target[pino.symbols.streamSym], level = logger.level;
  const lines: string[] = [];
  const marker = 'private-fixture-field';
  const err = Object.assign(new Error(marker, { cause: new Error(marker) }), { code: 'ECONNRESET', status: 502, response: { body: marker } });
  try {
    target[pino.symbols.streamSym] = { write: (line: string) => lines.push(line) };
    logger.level = 'debug';
    logger.error({ err, sessionId: marker, headers: { Authorization: marker, 'x-csrf-token': marker }, request: { refresh_token: marker } }, 'Read failed');
    logStorageFailure('test-read', err);
  } finally {
    target[pino.symbols.streamSym] = stream;
    logger.level = level;
  }
  expect(lines).toHaveLength(2);
  expect(lines.join('')).not.toContain(marker);
  expect(JSON.parse(lines[0]!).err).toEqual({ name: 'Error', errorCode: 'ECONNRESET', status: 502 });
  expect(JSON.parse(lines[1]!).failure).toEqual({ name: 'Error', errorCode: 'ECONNRESET', status: 502 });
});
