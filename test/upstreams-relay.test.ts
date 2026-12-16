import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_CONNECT_EXTENSION_ID, PROVIDER_RELAY_PAIRING_HEADERS, relayRouteAllowed,
  type ConnectTicket, type RelayJob, type RelayPairing, type UpstreamInput,
} from '@kineticrouter/portal-contract/upstreams';
import { readCapabilities, Sub2ApiClient } from '@kineticrouter/sub2api-client';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { ConnectService } from '../apps/bff/src/upstreams/connect';
import { KEEP_IN_CHROME, browserSessionForm, testConnection } from '../apps/bff/src/upstreams/connection';
import { payloadsFor, templateFor } from '../apps/bff/src/upstreams/fixtures/demo';
import { HttpTransport } from '../apps/bff/src/upstreams/http-transport';
import type { UpstreamParts } from '../apps/bff/src/upstreams/index';
import { BrowserRelay, CHROME_NOT_TAKEN, sha256Hex } from '../apps/bff/src/upstreams/relay';
import { SafeFetchError, type SafeFetch } from '../apps/bff/src/upstreams/safe-fetch';
import { createSession } from '../apps/bff/src/session-store';
import { createCredentialBox } from '../apps/bff/src/upstreams/secrets';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type UpstreamRecord } from '../apps/bff/src/upstreams/store';

/**
 * BrowserRelay (relay.ts): a Sub2API sign-in kept in the owner's Chrome. The
 * server never holds a token: it queues panel calls, a stand-in for the
 * extension takes them by polling and answers from a fake panel, and the
 * server's own fetch must never reach the panel. Nothing here reaches a network.
 */

vi.mock('@hono/node-server/conninfo', () => ({ getConnInfo: () => ({ remote: { address: '127.0.0.1' } }) }));

const PANEL = 'https://bound.example.com';
const PORTAL = 'https://console.example.test';
const KEY = 'k'.repeat(24) + '-relay-sealing-key-000001';
const ADMIN = '42';
const EXTENSION = `chrome-extension://${PROVIDER_CONNECT_EXTENSION_ID}`;
const SECRET = 'A'.repeat(43);

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (data: unknown) => json({ code: 0, message: 'success', data });

/** What Chrome's panel answers: a Sub2API 0.2.26 panel for the account signed in there. `refuse`: answer every call 401 with this reason. */
function chromePanel() {
  const payloads = payloadsFor(templateFor('sub2api', 'relay'), Date.now());
  const state = { refuse: undefined as string | undefined, calls: [] as RelayJob[] };
  const answer = (job: RelayJob): Response => {
    state.calls.push(job);
    if (state.refuse) return json({ code: 401, message: 'refused', reason: state.refuse }, 401);
    const url = new URL(job.path, PANEL);
    const path = url.pathname.replace('/api/v1/', '');
    if (path === 'auth/me') return ok({ id: 7, email: 'owner@example.com', username: 'owner' });
    if (path === 'user/profile') return ok((payloads.profile as { data: unknown }).data);
    if (path === 'groups/available') return ok((payloads.groups as { data: unknown }).data);
    if (path === 'groups/rates') return ok((payloads.rates as { data: unknown }).data);
    if (path === 'model-plaza') return ok((payloads.plaza as { data: unknown }).data);
    if (path === 'usage' || path === 'usage/errors') return ok({ items: [], total: 0, page: 1, page_size: 100, pages: 1 });
    return json({ code: 404, message: 'not found' }, 404);
  };
  return { state, answer };
}

/** A stand-in for the extension: checks in for one pairing and answers each call from `panel`, until stopped. */
function chrome(relay: BrowserRelay, pairing: { providerId: string; secret: string }, panel: (job: RelayJob) => Response | Promise<Response>) {
  const forgotten: string[] = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const { jobs, forget } = await relay.poll({ pairings: [pairing] });
      forgotten.push(...forget);
      if (forget.includes(pairing.providerId)) break;
      for (const job of jobs) {
        const reply = await panel(job);
        relay.result(pairing.providerId, { jobId: job.jobId, outcome: { kind: 'reply', status: reply.status, contentType: reply.headers.get('content-type') ?? '', body: await reply.text() } });
      }
    }
  })();
  return { forgotten, async stop() { running = false; await loop; } };
}

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  vi.restoreAllMocks();
});

const funding = { unit: 'USD' as const, unitsPerRawUnit: 1, basis: 'average' as const, purchases: [{ paid: { amount: 5, currency: 'USD' as const }, received: 5 }] };
const chromeInput = (extra: Partial<UpstreamInput> = {}): UpstreamInput => ({
  name: 'Bound Panel', platform: 'sub2api', baseUrl: PANEL, website: '', routes: [], preferredRoute: null,
  auth: { method: 'browser_session', keptIn: 'chrome' }, funding, notes: '', ...extra,
});

/** A live service whose own fetch records every call: a provider kept in Chrome must never make one. */
function live() {
  const serverCalls: string[] = [];
  const serverFetch: SafeFetch = async url => { serverCalls.push(url); throw new Error(`The server itself called ${url}.`); };
  const store = new MemoryUpstreamStore();
  const credentials = createCredentialBox({ mode: 'live', encryptionKey: KEY });
  const service = new UpstreamService(store, new HttpTransport(serverFetch, { providersAtOnce: 4, wait: async () => {} }),
    { async get(url) { return { status: 404, contentType: 'text/plain', body: new Uint8Array(), url }; } },
    { async ping() { return { ok: true, ms: 40 }; } },
    { credentials, wait: async () => {}, relayLimits: { pickupMs: 400, pollWaitMs: 25 } });
  const connect = new ConnectService(service, { live: true, portalOrigin: PORTAL });
  stops.push(async () => service.relay.close());
  return { store, credentials, service, connect, serverCalls };
}
type Live = ReturnType<typeof live>;

async function added(env: Live, input = chromeInput()) {
  const { id } = await env.service.create(input);
  await vi.waitFor(async () => expect((await env.store.getProvider(id))!.routeTests.length).toBeGreaterThan(0));
  return id;
}

/** Pairs a provider kept in Chrome through Connect, as the extension does: only the account is sent. */
async function paired(env: Live, id: string, account = 'owner@example.com'): Promise<RelayPairing> {
  const ticket = await env.connect.mint(id, ADMIN);
  const result = await env.connect.capture(ticket.ticketId, { secret: ticket.secret, panelOrigin: PANEL, relay: { account } });
  return result.relay!;
}

const failureOf = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error as Error & { status?: number; code?: string; failure?: string; notConnected?: boolean }; }
  throw new Error('Expected it to fail.');
};

describe('relay routes allowed', () => {
  it('allows only the calls the dashboard makes on a Sub2API panel', () => {
    expect(relayRouteAllowed('GET', '/api/v1/usage?page=1&page_size=500')).toBe(true);
    expect(relayRouteAllowed('POST', '/api/v1/keys')).toBe(true);
    expect(relayRouteAllowed('DELETE', '/api/v1/keys/123')).toBe(true);
    expect(relayRouteAllowed('GET', '/api/v1/auth/me?timezone=UTC')).toBe(true);
    for (const [method, path] of [['DELETE', '/api/v1/keys/abc'], ['POST', '/api/v1/auth/login'], ['POST', '/api/v1/auth/refresh'], ['POST', '/api/v1/auth/logout'],
      ['GET', '/api/v1/admin/users'], ['PUT', '/api/v1/keys/1'], ['GET', '/api/v1/keys/../admin'], ['GET', '/api/v1//keys'], ['GET', '/api/v1/user/password'], ['GET', 'https://evil.example/api/v1/keys']]) {
      expect(relayRouteAllowed(method!, path!), `${method} ${path}`).toBe(false);
    }
  });
});

describe('BrowserRelay', () => {
  const pairing = { providerId: 'bound-a1b2c3', secret: SECRET };
  const relayFor = (limits = { pickupMs: 60, pollWaitMs: 20 }) => new BrowserRelay(async ids => new Map(ids.filter(id => id === pairing.providerId).map(id => [id, sha256Hex(SECRET)])), undefined, limits);

  it('checks a batch once, skips disconnected polls and rejects conflicting duplicates', async () => {
    const verify = vi.fn(async (ids: readonly string[]) => new Map(ids.map(id => [id, sha256Hex(SECRET)] as const)));
    const relay = new BrowserRelay(verify, undefined, { pollWaitMs: 1 });
    const pairs = Array.from({ length: 50 }, (_, i) => ({ ...pairing, providerId: 'provider-' + i }));
    await relay.poll({ pairings: pairs }, AbortSignal.abort());
    expect(verify).not.toHaveBeenCalled();
    expect(await relay.poll({ pairings: pairs })).toEqual({ jobs: [], forget: [] });
    expect(verify).toHaveBeenCalledExactlyOnceWith(pairs.map(pair => pair.providerId));
    const conflict = { ...pairing, secret: BrowserRelay.newSecret().secret };
    expect(await relay.poll({ pairings: [pairing, conflict, pairing] })).toEqual({ jobs: [], forget: [pairing.providerId] });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(relay.online(pairing.providerId)).toBe(false);
  });

  it('bounds overlapping long polls and releases both when the provider disconnects', async () => {
    const relay = relayFor({ pickupMs: 2_000, pollWaitMs: 2_000 });
    const poll = () => relay.poll({ pairings: [pairing] });
    const waiting = [poll(), poll()];
    await expect(poll()).rejects.toMatchObject({ status: 429 });
    relay.drop(pairing.providerId);
    for (const request of waiting) expect(await request).toEqual({ jobs: [], forget: [] });
    expect(relay.status(pairing.providerId)).toEqual({ online: false, lastSeenAt: null });
  });

  it('does not use a pairing read that overlapped a credential replacement', async () => {
    const relay = relayFor();
    const pending = relay.poll({ pairings: [pairing] });
    relay.drop(pairing.providerId);
    expect(await pending).toEqual({ jobs: [], forget: [] });
    expect(relay.online(pairing.providerId)).toBe(false);
  });

  it('retires both pending and collected jobs on replacement and ignores late replies', async () => {
    const relay = relayFor({ pickupMs: 2_000, pollWaitMs: 2_000 });
    const id = pairing.providerId;
    const send = () => failureOf(relay.send(id, { method: 'GET', path: '/api/v1/user/profile', headers: {}, body: null }));
    relay.touch(id);
    const collected = send();
    const { jobs } = await relay.poll({ pairings: [pairing] });
    const pending = send();
    relay.drop(id);
    expect(await pending).toMatchObject({ notConnected: true });
    expect(await collected).toMatchObject({ notConnected: false });
    expect(relay.result(id, { jobId: jobs[0]!.jobId, outcome: { kind: 'reply', status: 200, contentType: 'application/json', body: '{}' } })).toEqual({ accepted: false });
    expect(relay.status(id)).toEqual({ online: false, lastSeenAt: null });
  });

  it('fails at once, as never sent, while Chrome has not checked in', async () => {
    const relay = relayFor();
    const error = await failureOf(relay.fetchFor(pairing.providerId, PANEL)(`${PANEL}/api/v1/user/profile`));
    expect(error).toBeInstanceOf(SafeFetchError);
    expect(error).toMatchObject({ failure: 'UNREACHABLE', notConnected: true });
    expect(error.message).toMatch(/read through your Chrome.*nothing was sent/);
    expect(relay.status(pairing.providerId)).toEqual({ online: false, lastSeenAt: null });
  });

  it('hands a call to Chrome with only the allowed headers, and gives back the panel’s reply', async () => {
    const relay = relayFor({ pickupMs: 2_000, pollWaitMs: 2_000 });
    const poll = relay.poll({ pairings: [pairing] });
    await vi.waitFor(() => expect(relay.online(pairing.providerId)).toBe(true));
    const reply = relay.fetchFor(pairing.providerId, PANEL)(`${PANEL}/api/v1/keys`, {
      method: 'POST', body: '{"name":"kr-test"}',
      headers: { Authorization: 'Bearer placeholder', 'Content-Type': 'application/json', 'Idempotency-Key': 'abc', 'X-User-UI-Request': '1', Cookie: 'a=b' },
    }, { timeoutMs: 5_000 });
    const { jobs, forget } = await poll;
    expect(forget).toEqual([]);
    expect(jobs).toEqual([{ jobId: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), providerId: pairing.providerId, method: 'POST', path: '/api/v1/keys', headers: { 'content-type': 'application/json', 'idempotency-key': 'abc' }, body: '{"name":"kr-test"}', timeoutMs: 5_000 }]);
    expect(relay.result(pairing.providerId, { jobId: jobs[0]!.jobId, outcome: { kind: 'reply', status: 200, contentType: 'application/json', body: '{"code":0,"data":{"id":5}}' } })).toEqual({ accepted: true });
    const response = await reply;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ code: 0, data: { id: 5 } });
    // Answered once only.
    expect(relay.result(pairing.providerId, { jobId: jobs[0]!.jobId, outcome: { kind: 'reply', status: 200, contentType: 'application/json', body: '{}' } })).toEqual({ accepted: false });
  });

  it('rechecks a pairing before giving a waiting poll a job, and leaves the job for the current pairing', async () => {
    let active = true;
    const relay = new BrowserRelay(async () => new Map(active ? [[pairing.providerId, sha256Hex(SECRET)]] : []));
    const waiting = relay.poll({ pairings: [pairing] });
    await vi.waitFor(() => expect(relay.online(pairing.providerId)).toBe(true));
    active = false;
    const reply = relay.send(pairing.providerId, { method: 'GET', path: '/api/v1/user/profile', headers: {}, body: null });
    expect(await waiting).toEqual({ jobs: [], forget: [pairing.providerId] });
    active = true;
    const controller = new AbortController();
    controller.abort();
    expect((await relay.poll({ pairings: [pairing] }, controller.signal)).jobs).toEqual([]);
    const { jobs } = await relay.poll({ pairings: [pairing] });
    expect(jobs).toHaveLength(1);
    relay.result(pairing.providerId, { jobId: jobs[0]!.jobId, outcome: { kind: 'reply', status: 200, contentType: 'application/json', body: '{}' } });
    expect(await reply).toMatchObject({ status: 200 });
  });

  it('names the request, without its query, when the panel does not answer it in Chrome', async () => {
    const relay = relayFor({ pickupMs: 2_000, pollWaitMs: 2_000 });
    const poll = relay.poll({ pairings: [pairing] });
    await vi.waitFor(() => expect(relay.online(pairing.providerId)).toBe(true));
    const reply = relay.fetchFor(pairing.providerId, PANEL)(`${PANEL}/api/v1/usage?page=1&page_size=500`, {}, { timeoutMs: 15_000 });
    const { jobs } = await poll;
    relay.result(pairing.providerId, { jobId: jobs[0]!.jobId, outcome: { kind: 'failed', failure: 'timeout', message: 'No answer.' } });
    const error = await failureOf(reply);
    expect(error).toMatchObject({ failure: 'TIMEOUT', notConnected: false });
    expect(error.message).toBe('the panel did not answer GET /api/v1/usage through your Chrome within 15 s');
  });

  it('refuses calls outside the list and other sites before queueing anything', async () => {
    const relay = relayFor();
    relay.touch(pairing.providerId);
    const fetch = relay.fetchFor(pairing.providerId, PANEL);
    for (const [url, method] of [[`${PANEL}/api/v1/auth/logout`, 'POST'], ['https://other.example/api/v1/keys', 'GET'], [`${PANEL}/api/v1/admin/settings`, 'GET']] as const) {
      expect(await failureOf(fetch(url, { method }))).toMatchObject({ failure: 'ADDRESS_REFUSED', notConnected: true });
    }
    expect((await relay.poll({ pairings: [pairing] })).jobs).toEqual([]);
  });

  it('gives up on a call Chrome does not take, as never sent', async () => {
    const relay = relayFor();
    relay.touch(pairing.providerId);
    const error = await failureOf(relay.fetchFor(pairing.providerId, PANEL)(`${PANEL}/api/v1/user/profile`));
    expect(error).toMatchObject({ failure: 'UNREACHABLE', notConnected: true, message: CHROME_NOT_TAKEN });
  });

  it('tells Chrome to forget pairings it does not know, and takes no result from them', async () => {
    const relay = relayFor();
    expect(await relay.poll({ pairings: [{ providerId: pairing.providerId, secret: 'B'.repeat(43) }, { providerId: 'gone-000000', secret: SECRET }] }))
      .toEqual({ jobs: [], forget: [pairing.providerId, 'gone-000000'] });
    expect(await relay.knows({ providerId: pairing.providerId, secret: 'B'.repeat(43) })).toBe(false);
    expect(await relay.knows(pairing)).toBe(true);
    expect(relay.status(pairing.providerId).online).toBe(false);
  });

  it('answers waiting check-ins and fails queued calls when the server stops', async () => {
    const relay = relayFor({ pickupMs: 5_000, pollWaitMs: 5_000 });
    const poll = relay.poll({ pairings: [pairing] });
    await vi.waitFor(() => expect(relay.online(pairing.providerId)).toBe(true));
    relay.close();
    expect(await poll).toEqual({ jobs: [], forget: [] });
  });
});

describe('a sign-in kept in Chrome', () => {
  it('waits for Connect when added, and the ticket says to keep the sign-in in Chrome', async () => {
    const env = live();
    const id = await added(env);
    expect((await env.store.getProvider(id))!.auth).toEqual({ method: 'browser_session', account: null, connectedAt: null, state: 'needs_connect', reason: KEEP_IN_CHROME, keptIn: 'chrome' });
    const ticket = await env.connect.mint(id, ADMIN);
    expect(ticket.keptIn).toBe('chrome');
  });

  it('pairs with only the account: the server keeps the SHA-256 of the pairing secret and no token, then syncs through Chrome', async () => {
    const env = live();
    const id = await added(env);
    const ticket: ConnectTicket = await env.connect.mint(id, ADMIN);
    const result = await env.connect.capture(ticket.ticketId, { secret: ticket.secret, panelOrigin: PANEL, relay: { account: 'owner@example.com' } });
    expect(result).toEqual({
      state: 'connected', account: 'owner@example.com',
      relay: { providerId: id, secret: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), pollUrl: `${PORTAL}/portal/v1/upstreams-relay/poll`, resultUrl: `${PORTAL}/portal/v1/upstreams-relay/result` },
    });
    const sealed = (await env.store.readCredentials(id))!;
    const stored = env.credentials.open(sealed, { providerId: id, origin: PANEL });
    expect(stored).toEqual({ method: 'browser_relay', secretHash: sha256Hex(result.relay!.secret), account: 'owner@example.com' });
    expect(JSON.stringify(await env.store.getProvider(id))).not.toContain(result.relay!.secret);
    const record = (await env.store.getProvider(id))!;
    expect(record.auth).toMatchObject({ method: 'browser_session', state: 'connected', account: 'owner@example.com', keptIn: 'chrome' });

    // The sync Connect starts waits for Chrome's first check-in, which comes right after pairing.
    const panel = chromePanel();
    const browser = chrome(env.service.relay, { providerId: id, secret: result.relay!.secret }, panel.answer);
    stops.push(browser.stop);
    await vi.waitFor(async () => expect((await env.store.getProvider(id))!.lastSync.status).toBe('ok'), { timeout: 5_000 });
    expect(env.serverCalls).toEqual([]);
    expect(panel.state.calls.length).toBeGreaterThan(3);
    for (const job of panel.state.calls) {
      expect(relayRouteAllowed(job.method, job.path)).toBe(true);
      expect(Object.keys(job.headers)).not.toContain('authorization');
    }
    expect((await env.service.list()).find(upstream => upstream.id === id)!.auth).toMatchObject({ keptIn: 'chrome', chrome: { online: true, lastSeenAt: expect.any(String) } });
  });

  it('refuses a sign-in sent by an older extension for a provider kept in Chrome, before using up the ticket', async () => {
    const env = live();
    const id = await added(env);
    const ticket = await env.connect.mint(id, ADMIN);
    const session = { accessToken: 'eyJhbGciOiJIUzI1NiJ9.e30.c2ln', refreshToken: `rt_${'1'.repeat(64)}` };
    expect(await failureOf(env.connect.capture(ticket.ticketId, { secret: ticket.secret, panelOrigin: PANEL, session }))).toMatchObject({ status: 409, code: 'CONNECT_UPDATE_EXTENSION' });
    expect((await env.store.readConnectTicket(ticket.ticketId))!.usedAt).toBeNull();
    expect(await env.store.readCredentials(id)).toBeUndefined();
  });

  it('says Chrome is not checking in on Sync now, and leaves background syncs waiting', async () => {
    const env = live();
    const id = await added(env);
    await paired(env, id);
    // Nothing checks in: the pairing's own check-in grace runs out.
    vi.spyOn(env.service.relay, 'online').mockReturnValue(false);
    expect(await env.service.syncScheduled(id)).toBe('skipped');
    await env.service.syncNow(id).catch(() => undefined);
    const record = (await env.store.getProvider(id))!;
    expect(record.lastSync).toMatchObject({ status: 'error', message: expect.stringContaining('read through your Chrome') });
    expect(record.auth).toMatchObject({ state: 'connected', keptIn: 'chrome' });
    expect(record.credentialsRejected).toBe(false);
    expect(env.serverCalls).toEqual([]);
  });

  it('keeps a delayed request or refusal from an old read away from the next Chrome pairing', async () => {
    const env = live();
    const id = await added(env);
    await paired(env, id);
    const prior = env.service.relay.panel(env.service, (await env.store.getProvider(id))!);
    const next = await paired(env, id, 'second@example.test');
    await expect(prior.fetch(`${PANEL}/api/v1/user/profile`)).rejects.toMatchObject({ notConnected: true, message: expect.stringContaining('pairing changed') });
    await prior.end('SESSION_BINDING_MISMATCH');
    expect(await env.service.relay.knows(next)).toBe(true);
    expect(env.service.relay.online(id)).toBe(true);
    expect((await env.store.getProvider(id))!.auth).toMatchObject({ state: 'connected', account: 'second@example.test' });
  });

  it('ends the sign-in when the panel refuses it in Chrome: Connect again, and Chrome forgets the pairing', async () => {
    const env = live();
    const id = await added(env);
    const pairing = await paired(env, id);
    const panel = chromePanel();
    panel.state.refuse = 'SESSION_BINDING_MISMATCH';
    const browser = chrome(env.service.relay, { providerId: id, secret: pairing.secret }, panel.answer);
    stops.push(browser.stop);
    await vi.waitFor(async () => expect((await env.store.getProvider(id))!.auth).toMatchObject({ state: 'needs_connect' }), { timeout: 5_000 });
    const record = (await env.store.getProvider(id))!;
    expect(record.auth).toMatchObject({ method: 'browser_session', keptIn: 'chrome', account: 'owner@example.com', reason: expect.stringContaining('ties a sign-in to one browser') });
    expect(record.credentialsRejected).toBe(false);
    expect(await env.store.readCredentials(id)).toBeUndefined();
    await vi.waitFor(() => expect(browser.forgotten).toContain(id), { timeout: 2_000 });
    expect(env.serverCalls).toEqual([]);
  });

  it('tests the connection through Chrome', async () => {
    const env = live();
    const id = await added(env);
    const pairing = await paired(env, id);
    const panel = chromePanel();
    const browser = chrome(env.service.relay, { providerId: id, secret: pairing.secret }, panel.answer);
    stops.push(browser.stop);
    const tested = await testConnection(env.service, new HttpTransport(async () => { throw new Error('not used'); }), chromeInput(), id);
    expect(tested).toMatchObject({ ok: true, account: 'owner@example.com', message: expect.stringContaining('kept in your Chrome') });
    expect(panel.state.calls.some(job => job.path.startsWith('/api/v1/auth/me'))).toBe(true);
  });

  it('asks for Connect again when the form switches between keeping the sign-in in Chrome and handing it to the server', async () => {
    const env = live();
    const id = await added(env);
    await paired(env, id);
    const record: UpstreamRecord = (await env.store.getProvider(id))!;
    expect(browserSessionForm(record, chromeInput())).toEqual({ summary: record.auth, credentials: 'keep' });
    const handed = browserSessionForm(record, chromeInput({ auth: { method: 'browser_session' } }));
    expect(handed.credentials).toBe('drop');
    expect(handed.summary).toMatchObject({ state: 'needs_connect' });
    expect(handed.summary).not.toHaveProperty('keptIn');
    // The page's one-click changes send keptIn back, so they keep the pairing.
    await env.service.update(id, chromeInput({ notes: 'still in Chrome' }));
    expect((await env.store.getProvider(id))!.auth).toMatchObject({ state: 'connected', keptIn: 'chrome' });
    expect(await env.store.readCredentials(id)).toBeDefined();
    expect(env.service.relay.online(id)).toBe(true);
    await env.service.update(id, chromeInput({ auth: { method: 'browser_session' } }));
    expect(env.service.relay.status(id)).toEqual({ online: false, lastSeenAt: null });
    expect(await env.store.readCredentials(id)).toBeUndefined();
  });
});

// ---------------------------------------------------------------- Routes, in a whole BFF

const profile = { id: '42', role: 'admin', status: 'active', username: 'Administrator', email: 'admin@example.test', avatarUrl: null, balance: '0', concurrency: 1 };
const instances: Array<ReturnType<typeof createApp>> = [];
afterEach(async () => {
  for (const instance of instances.splice(0)) {
    await Promise.all([instance.store.close(), instance.analytics.close(), instance.websiteSettings.close(), instance.playgroundSettings.close(), instance.conversations.close(), instance.authFlows.close(), instance.upstreams.close()]);
  }
});

async function server() {
  const client = new Sub2ApiClient('https://account.test/api/v1', async input => {
    const path = new URL(String(input)).pathname.replace('/api/v1/', '');
    if (path === 'user/profile') return json({ code: 0, data: profile });
    throw new Error(`Unexpected request to Sub2API: ${path}`);
  });
  const parts: Partial<UpstreamParts> = {
    transport: { async readAll({ record }, _adapter, now) { return payloadsFor(templateFor(record.platform, record.id), now); } },
    icons: { async get(url) { return { status: 404, contentType: 'text/plain', body: new Uint8Array(), url }; } },
    prober: { async ping() { return { ok: true, ms: 40 }; } },
    gateway: () => ({ async read() { throw new Error('Your Sub2API is not read in these tests.'); } }),
    sessions: { async me() { throw new Error('not used'); }, async refresh() { throw new Error('not used'); } },
  };
  const instance = createApp(undefined, { client, analyticsEnabled: false, upstreams: { enabled: true, mode: 'live', writes: false, encryptionKey: KEY, parts } });
  instances.push(instance);
  const session = createSession({
    user: profile, tokens: { accessToken: 'admin-one', refreshToken: 'admin-one-refresh', expiresAt: Date.now() + 3_600_000 },
    capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
  });
  await instance.store.set(session);
  const admin = { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' };
  const request = (path: string, init: RequestInit = {}) => instance.app.request(`/portal/v1/admin/upstreams${path}`, { ...init, headers: { ...admin, ...init.headers as Record<string, string> } });
  const extension = (path: string, body: string, headers: Record<string, string> = {}, signal?: AbortSignal) => instance.app.request(`/portal/v1/${path}`, {
    method: 'POST', body, headers: { 'content-type': 'application/json', origin: EXTENSION, ...headers }, ...(signal ? { signal } : {}),
  });
  return { ...instance, request, extension };
}

const dataOf = async <T = any>(response: Response) => ((await response.json()) as { data: T }).data; // eslint-disable-line @typescript-eslint/no-explicit-any
const errorOf = async (response: Response) => ((await response.json()) as { error: { code: string; message: string } }).error;

describe('relay routes', () => {
  it('pairs through the public capture route, then takes check-ins and results only from the pairing, answering CORS only to the extension', async () => {
    const f = await server();
    const created = await f.request('', { method: 'POST', body: JSON.stringify(chromeInput()) });
    expect(created.status).toBe(201);
    const { id } = await dataOf<{ id: string }>(created);
    const ticket = await dataOf<ConnectTicket>(await f.request(`/${id}/connect`, { method: 'POST' }));
    expect(ticket.keptIn).toBe('chrome');
    const captured = await f.extension(`upstreams-connect/${ticket.ticketId}`, JSON.stringify({ secret: ticket.secret, panelOrigin: PANEL, relay: { account: 'owner@example.com' } }));
    expect(captured.status).toBe(200);
    expect(captured.headers.get('access-control-allow-origin')).toBe(EXTENSION);
    const { relay } = await dataOf<{ relay: RelayPairing }>(captured);
    expect(relay.pollUrl).toBe(`${config.portalOrigin}/portal/v1/upstreams-relay/poll`);

    // Preflights: the extension's origin only.
    const preflight = (origin: string) => f.app.request('/portal/v1/upstreams-relay/result', { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } });
    expect((await preflight('https://evil.example')).status).toBe(403);
    for (const path of ['upstreams-relay/poll', 'upstreams-relay/result']) {
      expect((await f.extension(path, '{}', { origin: 'https://other.example' })).status).toBe(403);
      expect((await f.extension(path, '{}', { origin: '' })).status).toBe(403);
      expect((await f.extension(path, '{}', { 'content-type': 'text/plain' })).status).toBe(400);
    }
    const allowed = await preflight(EXTENSION);
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-headers')).toContain(PROVIDER_RELAY_PAIRING_HEADERS.secret);

    // A check-in with a wrong secret is told to forget; with the right one it is counted, without a session cookie or CSRF token.
    const wrong = await f.extension('upstreams-relay/poll', JSON.stringify({ pairings: [{ providerId: id, secret: 'B'.repeat(43) }] }));
    expect(await dataOf(wrong)).toEqual({ jobs: [], forget: [id] });
    // It waits for work; the extension going away ends the wait.
    const leave = new AbortController();
    const waiting = f.extension('upstreams-relay/poll', JSON.stringify({ pairings: [{ providerId: id, secret: relay.secret }] }), {}, leave.signal);
    await new Promise(resolve => setTimeout(resolve, 50));
    leave.abort();
    const right = await waiting;
    expect(right.status).toBe(200);
    expect(right.headers.get('access-control-allow-origin')).toBe(EXTENSION);
    expect(await dataOf(right)).toEqual({ jobs: [], forget: [] });
    const listed = await dataOf<Array<{ id: string; auth: { chrome?: { online: boolean } } }>>(await f.request(''));
    expect(listed.find(upstream => upstream.id === id)!.auth.chrome?.online).toBe(true);

    // A result's pairing is checked from its headers before its body is read; it must say its length.
    const body = JSON.stringify({ jobId: 'abcdefgh12345678', outcome: { kind: 'reply', status: 200, contentType: 'application/json', body: '{}' } });
    const stranger = await f.extension('upstreams-relay/result', body, { [PROVIDER_RELAY_PAIRING_HEADERS.provider]: id, [PROVIDER_RELAY_PAIRING_HEADERS.secret]: 'B'.repeat(43), 'content-length': String(body.length) });
    expect(stranger.status).toBe(403);
    expect(await errorOf(stranger)).toMatchObject({ code: 'RELAY_UNKNOWN' });
    const pairingHeaders = { [PROVIDER_RELAY_PAIRING_HEADERS.provider]: id, [PROVIDER_RELAY_PAIRING_HEADERS.secret]: relay.secret };
    expect((await f.extension('upstreams-relay/result', body, pairingHeaders)).status).toBe(400);
    const huge = await f.extension('upstreams-relay/result', body, { ...pairingHeaders, 'content-length': String(40 * 1024 * 1024) });
    expect(huge.status).toBe(413);
    const unicode = body.replace('{}', '✓');
    expect((await f.extension('upstreams-relay/result', unicode, { ...pairingHeaders, 'content-length': String(unicode.length) })).status).toBe(400);
    expect((await f.extension('upstreams-relay/result', unicode, { ...pairingHeaders, 'content-length': String(Buffer.byteLength(unicode)) })).status).toBe(200);
    const unknownJob = await f.extension('upstreams-relay/result', body, { ...pairingHeaders, 'content-length': String(body.length) });
    expect(unknownJob.status).toBe(200);
    expect(await dataOf(unknownJob)).toEqual({ accepted: false });

    // Hold two large declared bodies without allocating them. A disconnect releases
    // the reader and its reservation immediately, including on incomplete JSON.
    const controllers = [new AbortController(), new AbortController()];
    const pulled = vi.fn(), cancelled = vi.fn();
    const pending = controllers.map(controller => {
      const stream = new ReadableStream<Uint8Array>({
        pull() { pulled(); },
        cancel() { cancelled(); },
      }, { highWaterMark: 0 });
      return f.app.request(new Request('http://localhost/portal/v1/upstreams-relay/result', {
        method: 'POST', body: stream, duplex: 'half', signal: controller.signal,
        headers: { ...pairingHeaders, origin: EXTENSION, 'content-type': 'application/json', 'content-length': String(16 * 1024 * 1024) },
      } as RequestInit));
    });
    const headers = { ...pairingHeaders, 'content-length': String(1024 * 1024) };
    try {
      await vi.waitFor(() => expect(pulled).toHaveBeenCalledTimes(2));
      expect((await f.extension('upstreams-relay/result', body, headers)).status).toBe(429);
    } finally {
      controllers.forEach(controller => controller.abort());
      await Promise.all(pending);
    }
    expect(cancelled).toHaveBeenCalledTimes(2);
    expect((await f.extension('upstreams-relay/result', body, headers)).status).toBe(400);
  });
});
