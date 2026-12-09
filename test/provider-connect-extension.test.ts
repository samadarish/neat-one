import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_CONNECT_CAPTURE_PREFIX,
  PROVIDER_CONNECT_DASHBOARD_ORIGINS,
  PROVIDER_CONNECT_EXTENSION_ID,
  PROVIDER_CONNECT_MAX_BODY_BYTES,
  PROVIDER_CONNECT_TICKET_TTL_MS,
  connectCaptureInputSchema,
} from '@kineticrouter/portal-contract/upstreams';
// Plain JavaScript modules of the extension (no build step, no types).
// @ts-ignore
import * as lib from '../extensions/provider-connect/lib.js';
// @ts-ignore
import { createConnect } from '../extensions/provider-connect/connect.js';

const folder = fileURLToPath(new URL('../extensions/provider-connect/', import.meta.url));
const file = (name: string) => `${folder}${name}`;
const manifest = JSON.parse(readFileSync(file('manifest.json'), 'utf8'));

const NOW = Date.parse('2026-12-02T10:00:00.000Z');
const PROD = 'https://console.kineticrouter.com';
const DEV = 'http://localhost:5174';
const PANEL = 'https://panel.example.com';
const SECRET = 'S'.repeat(40) + '_-a';
const TICKET_ID = 'tkt_0123456789abcdef';
// Fake values in the panel's formats; nothing here is a real credential.
const ACCESS = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjo0Mn0.ZmFrZS1zaWduYXR1cmU';
const REFRESH = `rt_${'0123456789abcdef'.repeat(4)}`;

function ticket(overrides: Record<string, unknown> = {}, origin = PROD) {
  return {
    ticketId: TICKET_ID,
    secret: SECRET,
    captureUrl: `${origin}/portal/v1/upstreams-connect/${TICKET_ID}`,
    panelLoginUrl: `${PANEL}/login`,
    panelOrigin: PANEL,
    providerName: 'Example AI',
    expiresAt: new Date(NOW + 10 * 60_000).toISOString(),
    ...overrides,
  };
}

const consoleSender = (origin = PROD) => ({ origin, url: `${origin}/admin/providers/p1`, tab: { id: 7, windowId: 1 } });
const startMessage = (overrides: Record<string, unknown> = {}, origin = PROD) => ({ type: 'kr-connect/start', ticket: ticket(overrides, origin) });

function extensionIdFromKey(key: string) {
  const hex = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
  return [...hex].map(digit => String.fromCharCode(97 + Number.parseInt(digit, 16))).join('');
}

function pngSize(path: string) {
  const bytes = readFileSync(path);
  expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe('provider-connect manifest', () => {
  it('derives the fixed extension ID from its key', () => {
    expect(extensionIdFromKey(manifest.key)).toBe('kaenonhiabgpccaiobgbdeaaflppmgoi');
    expect(lib.EXTENSION_ID).toBe(PROVIDER_CONNECT_EXTENSION_ID);
  });

  it('asks for exactly the intended permissions', () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.name).toBe('kineticRouter Connect');
    expect(manifest.version).toBe('0.1.0');
    expect([...manifest.permissions].sort()).toEqual(['activeTab', 'scripting', 'storage']);
    expect(manifest.host_permissions).toEqual(['http://localhost:5174/*', 'https://console.kineticrouter.com/*']);
    expect(manifest.externally_connectable).toEqual({ matches: ['http://localhost:5174/*', 'https://console.kineticrouter.com/*'] });
    for (const key of ['content_scripts', 'optional_permissions', 'optional_host_permissions', 'web_accessible_resources', 'content_security_policy']) {
      expect(manifest).not.toHaveProperty(key);
    }
    expect(manifest.background).toEqual({ service_worker: 'background.js', type: 'module' });
    expect(manifest.action.default_popup).toBe('popup.html');
    expect(Number(manifest.minimum_chrome_version)).toBeGreaterThanOrEqual(102);
  });

  it('has every file it references, and icons of the stated sizes', () => {
    expect(existsSync(file(manifest.background.service_worker))).toBe(true);
    expect(existsSync(file(manifest.action.default_popup))).toBe(true);
    for (const icons of [manifest.icons, manifest.action.default_icon]) {
      expect(Object.keys(icons).sort()).toEqual(['128', '16', '32', '48']);
      for (const [size, path] of Object.entries(icons) as [string, string][]) {
        expect(pngSize(file(path))).toEqual({ width: Number(size), height: Number(size) });
      }
    }
    const popup = readFileSync(file('popup.html'), 'utf8');
    const referenced = [...popup.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1]!);
    expect(referenced.sort()).toEqual(['icons/icon-32.png', 'popup.css', 'popup.js']);
    for (const path of referenced) expect(existsSync(file(path))).toBe(true);
    // MV3 forbids inline script; keep the popup free of it.
    expect(popup).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(popup).not.toMatch(/\son[a-z]+=/i);
  });

  it('imports only files that exist, and never logs or uses lasting storage', () => {
    const scripts = readdirSync(folder).filter(name => name.endsWith('.js'));
    expect(scripts.sort()).toEqual(['background.js', 'connect.js', 'lib.js', 'popup.js']);
    for (const name of scripts) {
      const source = readFileSync(file(name), 'utf8');
      for (const match of source.matchAll(/from '(\.[^']+)'/g)) expect(existsSync(file(match[1]!))).toBe(true);
      expect(source).not.toMatch(/\bconsole\.(log|info|warn|error|debug|trace)\b/);
      expect(source).not.toMatch(/storage\.(local|sync)\b/);
      expect(source).not.toMatch(/\binnerHTML\b|\beval\(/);
    }
  });

  it('copies the contract values exactly', () => {
    expect([...lib.DASHBOARD_ORIGINS]).toEqual([...PROVIDER_CONNECT_DASHBOARD_ORIGINS]);
    expect(lib.CAPTURE_PREFIX).toBe(PROVIDER_CONNECT_CAPTURE_PREFIX);
    expect(lib.TICKET_TTL_MS).toBe(PROVIDER_CONNECT_TICKET_TTL_MS);
    expect(lib.MAX_BODY_BYTES).toBe(PROVIDER_CONNECT_MAX_BODY_BYTES);
    expect(lib.MESSAGE).toEqual({ ping: 'kr-connect/ping', start: 'kr-connect/start', cancel: 'kr-connect/cancel' });
    expect(lib.SESSION_KEYS).toEqual({ accessToken: 'auth_token', refreshToken: 'refresh_token', expiresAt: 'token_expires_at', user: 'auth_user' });
  });

  it('gives up on a capture before Chrome stops the service worker (30 s for a fetch)', () => {
    expect(lib.CAPTURE_TIMEOUT_MS).toBeLessThan(30_000);
    expect(lib.CAPTURE_TIMEOUT_MS).toBeGreaterThan(20_000);
  });
});

describe('validateStart', () => {
  it('accepts a ticket from the console and keeps what Send needs', () => {
    const result = lib.validateStart(startMessage(), consoleSender(), NOW);
    expect(result).toEqual({
      ok: true,
      pending: {
        ticketId: TICKET_ID,
        secret: SECRET,
        captureUrl: `${PROD}/portal/v1/upstreams-connect/${TICKET_ID}`,
        panelLoginUrl: `${PANEL}/login`,
        panelOrigin: PANEL,
        providerName: 'Example AI',
        expiresAt: NOW + 10 * 60_000,
        dashboardOrigin: PROD,
        dashboardTabId: 7,
        dashboardWindowId: 1,
      },
    });
  });

  it('refuses a sender that is not one of the two consoles', () => {
    for (const origin of ['https://evil.example.com', 'http://localhost:5175', 'https://console.kineticrouter.com.evil.example', 'null']) {
      const result = lib.validateStart(startMessage({}, origin), consoleSender(origin), NOW);
      expect(result).toEqual({ ok: false, error: lib.TEXT.badSender });
    }
    expect(lib.validateStart(startMessage(), {}, NOW)).toEqual({ ok: false, error: lib.TEXT.badSender });
    expect(lib.validateStart(startMessage(), { ...consoleSender(), frameId: 3 }, NOW)).toEqual({ ok: false, error: lib.TEXT.badSender });
    expect(lib.validateStart(startMessage(), { ...consoleSender(), frameId: 0 }, NOW).ok).toBe(true);
  });

  it('falls back to the sender URL when Chrome gives no origin', () => {
    const sender = { url: `${PROD}/admin/providers/p1`, tab: { id: 7, windowId: 1 } };
    expect(lib.validateStart(startMessage(), sender, NOW).ok).toBe(true);
  });

  it('refuses a capture URL on another origin than the sender', () => {
    const result = lib.validateStart(startMessage({}, DEV), consoleSender(PROD), NOW);
    expect(result).toEqual({ ok: false, error: lib.TEXT.wrongCaptureOrigin });
    const elsewhere = lib.validateStart(startMessage({ captureUrl: `https://evil.example.com/portal/v1/upstreams-connect/${TICKET_ID}` }), consoleSender(), NOW);
    expect(elsewhere).toEqual({ ok: false, error: lib.TEXT.wrongCaptureOrigin });
  });

  it('refuses a capture URL with another path, a query or a fragment', () => {
    for (const captureUrl of [
      `${PROD}/portal/v1/upstreams-connect/other-ticket-id`,
      `${PROD}/portal/v1/admin/upstreams/p1`,
      `${PROD}/portal/v1/upstreams-connect/${TICKET_ID}?x=1`,
      `${PROD}/portal/v1/upstreams-connect/${TICKET_ID}#x`,
      'not a url',
    ]) {
      expect(lib.validateStart(startMessage({ captureUrl }), consoleSender(), NOW).ok).toBe(false);
    }
  });

  it('accepts https panels only, and http://localhost only from the development console', () => {
    const http = lib.validateStart(startMessage({ panelOrigin: 'http://panel.example.com', panelLoginUrl: 'http://panel.example.com/login' }), consoleSender(), NOW);
    expect(http).toEqual({ ok: false, error: lib.TEXT.panelNotHttps });
    const localFromProd = lib.validateStart(startMessage({ panelOrigin: 'http://localhost:8080', panelLoginUrl: 'http://localhost:8080/login' }), consoleSender(PROD), NOW);
    expect(localFromProd).toEqual({ ok: false, error: lib.TEXT.panelNotHttps });
    const localFromDev = lib.validateStart(startMessage({ panelOrigin: 'http://localhost:8080', panelLoginUrl: 'http://localhost:8080/login' }, DEV), consoleSender(DEV), NOW);
    expect(localFromDev.ok).toBe(true);
    const dashboardAsPanel = lib.validateStart(startMessage({ panelOrigin: PROD, panelLoginUrl: `${PROD}/login` }), consoleSender(), NOW);
    expect(dashboardAsPanel).toEqual({ ok: false, error: lib.TEXT.panelIsDashboard });
  });

  it('refuses a panel origin with a path, and a sign-in page on another origin', () => {
    expect(lib.validateStart(startMessage({ panelOrigin: `${PANEL}/` }), consoleSender(), NOW).ok).toBe(false);
    expect(lib.validateStart(startMessage({ panelLoginUrl: 'https://other.example.com/login' }), consoleSender(), NOW)).toEqual({ ok: false, error: lib.TEXT.badTicket });
    expect(lib.validateStart(startMessage({ panelLoginUrl: 'https://user:pw@panel.example.com/login' }), consoleSender(), NOW).ok).toBe(false);
  });

  it('refuses a malformed ticket', () => {
    expect(lib.validateStart(startMessage({ secret: 'short' }), consoleSender(), NOW).ok).toBe(false);
    expect(lib.validateStart(startMessage({ ticketId: 'a/b' }), consoleSender(), NOW).ok).toBe(false);
    expect(lib.validateStart(startMessage({ providerName: '   ' }), consoleSender(), NOW).ok).toBe(false);
    expect(lib.validateStart(startMessage({ expiresAt: 'soon' }), consoleSender(), NOW).ok).toBe(false);
    expect(lib.validateStart(startMessage({ expiresAt: 42 }), consoleSender(), NOW).ok).toBe(false);
    expect(lib.validateStart({ type: 'kr-connect/start' }, consoleSender(), NOW).ok).toBe(false);
  });

  it('counts a ticket’s 10 minutes on this computer’s clock from when it arrives, whatever the server’s clock says', () => {
    // This computer's clock 20 minutes ahead of the server's: the ticket's expiresAt is already past here.
    const ahead = lib.validateStart(startMessage({ expiresAt: new Date(NOW - 10 * 60_000).toISOString() }), consoleSender(), NOW);
    expect(ahead.ok).toBe(true);
    expect(ahead.pending.expiresAt).toBe(NOW + 10 * 60_000);
    // Five minutes ahead: still the full 10 minutes, not 5.
    expect(lib.validateStart(startMessage({ expiresAt: new Date(NOW + 5 * 60_000).toISOString() }), consoleSender(), NOW).pending.expiresAt).toBe(NOW + 10 * 60_000);
  });

  it('never keeps a ticket longer than ten minutes, and cleans the provider name', () => {
    const result = lib.validateStart(startMessage({ expiresAt: new Date(NOW + 3 * 3600_000).toISOString(), providerName: ' Ex\u0000ample\nAI ' }), consoleSender(), NOW);
    expect(result.ok).toBe(true);
    expect(result.pending.expiresAt).toBe(NOW + 10 * 60_000);
    expect(result.pending.providerName).toBe('Ex ample AI');
  });
});

describe('reading the panel sign-in', () => {
  const raw = (values: Record<string, string | null>, origin = PANEL) => ({ origin, tooLong: false, values: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: String(NOW + 86_400_000), user: '{"id":42,"email":"owner@example.com","username":"owner","balance":12.5}', ...values } });

  it('checks the tokens and turns the stored values into the capture session', () => {
    expect(lib.parsePanelRead(raw({}), PANEL)).toEqual({
      ok: true,
      session: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: NOW + 86_400_000, user: { id: 42, email: 'owner@example.com', username: 'owner' } },
    });
  });

  it('asks to sign in first when the refresh token or access token is missing', () => {
    expect(lib.parsePanelRead(raw({ refreshToken: null }), PANEL)).toEqual({ ok: false, error: 'Sign in on this page first.' });
    expect(lib.parsePanelRead(raw({ accessToken: '' }), PANEL)).toEqual({ ok: false, error: 'Sign in on this page first.' });
  });

  it('refuses values that are not in the Sub2API form, another origin, or an oversized store', () => {
    expect(lib.parsePanelRead(raw({ refreshToken: 'rt_abc' }), PANEL)).toEqual({ ok: false, error: lib.TEXT.notSub2Api });
    expect(lib.parsePanelRead(raw({ accessToken: 'not-a-jwt' }), PANEL)).toEqual({ ok: false, error: lib.TEXT.notSub2Api });
    expect(lib.parsePanelRead(raw({ accessToken: `${'a'.repeat(4096)}.b.c` }), PANEL)).toEqual({ ok: false, error: lib.TEXT.notSub2Api });
    expect(lib.parsePanelRead(raw({}, 'https://other.example.com'), PANEL)).toEqual({ ok: false, error: lib.TEXT.wrongTab });
    expect(lib.parsePanelRead({ ...raw({}), tooLong: true }, PANEL)).toEqual({ ok: false, error: lib.TEXT.notSub2Api });
    expect(lib.parsePanelRead(undefined, PANEL)).toEqual({ ok: false, error: lib.TEXT.cannotRead });
  });

  it('leaves out an expiry or a user it cannot read', () => {
    const result = lib.parsePanelRead(raw({ expiresAt: 'tomorrow', user: '{broken' }), PANEL);
    expect(result).toEqual({ ok: true, session: { accessToken: ACCESS, refreshToken: REFRESH } });
    expect(lib.parsePanelRead(raw({ expiresAt: null, user: '[1,2]' }), PANEL).session).toEqual({ accessToken: ACCESS, refreshToken: REFRESH });
  });

  it('builds a body the server schema accepts as it is', () => {
    const pending = lib.validateStart(startMessage(), consoleSender(), NOW).pending;
    const session = lib.parsePanelRead(raw({}), PANEL).session;
    const built = lib.buildCaptureBody(pending, session);
    expect(built.ok).toBe(true);
    const body = JSON.parse(built.text);
    expect(body).toEqual({ secret: SECRET, panelOrigin: PANEL, session });
    const parsed = connectCaptureInputSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual(body);
    const bare = JSON.parse(lib.buildCaptureBody(pending, { accessToken: ACCESS, refreshToken: REFRESH }).text);
    expect(connectCaptureInputSchema.safeParse(bare).success).toBe(true);
    expect(bare.session).not.toHaveProperty('expiresAt');
  });

  it('drops the user hint before going over the size limit', () => {
    const pending = lib.validateStart(startMessage(), consoleSender(), NOW).pending;
    const built = lib.buildCaptureBody(pending, { accessToken: ACCESS, refreshToken: REFRESH, user: { email: 'x'.repeat(20_000) } });
    expect(built.ok).toBe(true);
    expect(JSON.parse(built.text).session).not.toHaveProperty('user');
  });

  it('reads the server reply in plain words', () => {
    expect(lib.readCaptureReply(200, { ok: true, data: { state: 'connected', account: 'owner@example.com' } })).toEqual({ ok: true, account: 'owner@example.com' });
    expect(lib.readCaptureReply(400, { ok: false, error: { code: 'CONNECT_INVALID', message: 'This connect ticket was already used.' } })).toEqual({ ok: false, error: 'This connect ticket was already used.' });
    expect(lib.readCaptureReply(502, null)).toEqual({ ok: false, error: 'kineticRouter could not connect this sign-in (HTTP 502).' });
    expect(lib.readCaptureReply(429, null).error).toMatch(/Wait a minute/);
    expect(lib.readCaptureReply(200, { ok: true, data: { state: 'waiting' } }).ok).toBe(false);
  });
});

// A fake of the chrome.* calls the extension makes. Each tab has its own
// localStorage; executeScript runs the function from its source text with
// only `location` and `window` in scope, as Chrome does, so a function that
// leans on anything else from its module fails here too.
function fakeBrowser() {
  const session = new Map<string, unknown>();
  const tabs = new Map<number, { id: number; url: string; windowId: number }>();
  const pages = new Map<number, Map<string, string>>();
  const badge = { text: '', title: '' };
  const calls = { created: [] as any[], removed: [] as number[], activated: [] as any[], focused: [] as any[], scripts: [] as any[] };
  let nextTab = 100;
  let failCreate = false;

  const chrome = {
    runtime: {
      id: lib.EXTENSION_ID,
      getManifest: () => ({ version: '0.1.0' }),
      getURL: (path: string) => `chrome-extension://${lib.EXTENSION_ID}/${path}`,
    },
    storage: {
      session: {
        get: async (key: string) => (session.has(key) ? { [key]: structuredClone(session.get(key)) } : {}),
        set: async (items: Record<string, unknown>) => { for (const [key, value] of Object.entries(items)) session.set(key, structuredClone(value)); },
        remove: async (key: string) => { session.delete(key); },
      },
    },
    action: {
      setBadgeText: async ({ text }: { text: string }) => { badge.text = text; },
      setBadgeBackgroundColor: async () => {},
      setTitle: async ({ title }: { title: string }) => { badge.title = title; },
    },
    tabs: {
      create: async (options: { url: string; windowId?: number }) => {
        calls.created.push(options);
        if (failCreate) throw new Error('No window');
        const tab = { id: nextTab++, url: options.url, windowId: options.windowId ?? 1 };
        tabs.set(tab.id, tab);
        return { ...tab };
      },
      get: async (id: number) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error('No tab with id');
        return { ...tab };
      },
      remove: async (id: number) => { calls.removed.push(id); tabs.delete(id); },
      update: async (id: number, props: unknown) => { calls.activated.push([id, props]); return tabs.get(id); },
    },
    windows: { update: async (id: number, props: unknown) => { calls.focused.push([id, props]); } },
    scripting: {
      executeScript: async ({ target, world, func, args }: { target: { tabId: number; frameIds: number[] }; world: string; func: (...a: unknown[]) => unknown; args: unknown[] }) => {
        calls.scripts.push({ target, world, name: func.name });
        const tab = tabs.get(target.tabId);
        if (!tab) throw new Error('Cannot access contents of the page');
        const storage = pages.get(target.tabId) ?? new Map<string, string>();
        const page = {
          localStorage: {
            getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
            removeItem: (key: string) => { storage.delete(key); },
          },
        };
        const run = new Function('location', 'window', 'args', `return (${func.toString()})(...args);`);
        const result = run({ origin: new URL(tab.url).origin }, page, JSON.parse(JSON.stringify(args)));
        return [{ frameId: 0, result: JSON.parse(JSON.stringify(result ?? null)) }];
      },
    },
  };

  return {
    chrome,
    session,
    badge,
    calls,
    pages,
    failCreate: (value: boolean) => { failCreate = value; },
    openTab(url: string, storage: Record<string, string> = {}) {
      const tab = { id: nextTab++, url, windowId: 1 };
      tabs.set(tab.id, tab);
      pages.set(tab.id, new Map(Object.entries(storage)));
      return tab.id;
    },
    navigate(id: number, url: string) { tabs.get(id)!.url = url; },
  };
}

const popupSender = { id: lib.EXTENSION_ID, url: `chrome-extension://${lib.EXTENSION_ID}/popup.html` };
const signedIn = () => ({
  auth_token: ACCESS,
  refresh_token: REFRESH,
  token_expires_at: String(NOW + 86_400_000),
  auth_user: '{"id":42,"email":"owner@example.com"}',
  theme: 'dark',
});

describe('the service worker flow', () => {
  let browser: ReturnType<typeof fakeBrowser>;
  let clock: number;
  let timers: Array<{ fn: () => void; ms: number }>;
  let fetchMock: ReturnType<typeof vi.fn>;
  let connect: any;
  const logs: Array<ReturnType<typeof vi.spyOn>> = [];

  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const runTimers = async () => {
    const due = timers.splice(0);
    for (const timer of due) timer.fn();
    await new Promise(resolve => setTimeout(resolve, 0));
  };

  beforeEach(() => {
    browser = fakeBrowser();
    clock = NOW;
    timers = [];
    fetchMock = vi.fn(async () => reply(200, { ok: true, data: { state: 'connected', account: 'owner@example.com' }, requestId: 'r1' }));
    connect = createConnect({ chrome: browser.chrome, fetch: fetchMock, now: () => clock, schedule: (fn: () => void, ms: number) => { timers.push({ fn, ms }); } });
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) logs.push(vi.spyOn(console, method));
  });

  afterEach(() => {
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
    logs.splice(0).forEach(spy => spy.mockRestore());
  });

  it('answers ping with its version, from the console only', async () => {
    expect(await connect.handleExternal({ type: 'kr-connect/ping' }, consoleSender())).toEqual({ ok: true, version: '0.1.0' });
    expect(await connect.handleExternal({ type: 'kr-connect/ping' }, consoleSender(DEV))).toEqual({ ok: true, version: '0.1.0' });
    expect(await connect.handleExternal({ type: 'kr-connect/ping' }, { origin: 'https://evil.example.com', url: 'https://evil.example.com/' })).toEqual({ ok: false, error: lib.TEXT.badSender });
    expect(await connect.handleExternal({ type: 'kr-connect/other' }, consoleSender())).toEqual({ ok: false, error: lib.TEXT.unknown });
  });

  it('keeps one pending connect, opens the sign-in page and shows the badge', async () => {
    expect(await connect.handleExternal(startMessage(), consoleSender())).toEqual({ ok: true });
    expect(browser.calls.created).toEqual([{ url: `${PANEL}/login`, active: true, windowId: 1, openerTabId: 7 }]);
    expect(browser.badge.text).toBe('1');
    expect(browser.badge.title).toContain('Example AI');
    const stored = browser.session.get(lib.PENDING_KEY) as any;
    expect(stored.ticketId).toBe(TICKET_ID);
    expect(timers.map(timer => timer.ms)).toEqual([10 * 60_000 + 1000]);

    const second = startMessage({ ticketId: 'second-ticket-id', captureUrl: `${PROD}/portal/v1/upstreams-connect/second-ticket-id`, providerName: 'Other AI' });
    expect(await connect.handleExternal(second, consoleSender())).toEqual({ ok: true });
    expect([...browser.session.keys()]).toEqual([lib.PENDING_KEY]);
    expect((browser.session.get(lib.PENDING_KEY) as any).providerName).toBe('Other AI');
  });

  it('refuses a bad start without storing anything or opening a tab', async () => {
    const result = await connect.handleExternal(startMessage({ panelOrigin: 'http://panel.example.com', panelLoginUrl: 'http://panel.example.com/login' }), consoleSender());
    expect(result).toEqual({ ok: false, error: lib.TEXT.panelNotHttps });
    expect(browser.session.size).toBe(0);
    expect(browser.calls.created).toEqual([]);
    expect(browser.badge.text).toBe('');
  });

  it('drops the pending connect when the sign-in page cannot be opened', async () => {
    browser.failCreate(true);
    expect(await connect.handleExternal(startMessage(), consoleSender())).toEqual({ ok: false, error: lib.TEXT.openFailed });
    expect(browser.session.size).toBe(0);
    expect(browser.badge.text).toBe('');
  });

  it('cancel clears the pending connect and the badge', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    expect(await connect.handleExternal({ type: 'kr-connect/cancel' }, consoleSender())).toEqual({ ok: true });
    expect(browser.session.size).toBe(0);
    expect(browser.badge.text).toBe('');
  });

  it('cancels only the connect a cancel names, so a stale dialog in another console tab cannot drop a newer one', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    const newer = startMessage({ ticketId: 'newer-ticket-id', captureUrl: `${PROD}/portal/v1/upstreams-connect/newer-ticket-id`, providerName: 'Other AI' });
    await connect.handleExternal(newer, consoleSender());
    // The first dialog gives up on its own ticket: the newer connect stays, badge included.
    expect(await connect.handleExternal({ type: 'kr-connect/cancel', ticketId: TICKET_ID }, consoleSender())).toEqual({ ok: true });
    expect((browser.session.get(lib.PENDING_KEY) as any).ticketId).toBe('newer-ticket-id');
    expect(browser.badge.text).toBe('1');
    // A malformed ticket ID cancels nothing.
    expect(await connect.handleExternal({ type: 'kr-connect/cancel', ticketId: 'a/b' }, consoleSender())).toEqual({ ok: false, error: lib.TEXT.badTicket });
    expect(await connect.handleExternal({ type: 'kr-connect/cancel', ticketId: 42 }, consoleSender())).toEqual({ ok: false, error: lib.TEXT.badTicket });
    expect(browser.session.size).toBe(1);
    // Its own dialog cancels it.
    expect(await connect.handleExternal({ type: 'kr-connect/cancel', ticketId: 'newer-ticket-id' }, consoleSender())).toEqual({ ok: true });
    expect(browser.session.size).toBe(0);
    expect(browser.badge.text).toBe('');
  });

  it('tells the popup whether this tab is the panel', async () => {
    expect(await connect.handleInternal({ type: lib.POPUP_MESSAGE.state, tabId: null }, popupSender)).toEqual({ ok: true, state: { kind: 'idle' } });
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/dashboard`, signedIn());
    const otherTab = browser.openTab('https://news.example.com/');
    const ready = await connect.handleInternal({ type: lib.POPUP_MESSAGE.state, tabId: panelTab }, popupSender);
    expect(ready).toEqual({ ok: true, state: { kind: 'ready', providerName: 'Example AI', panelHost: 'panel.example.com', dashboardHost: 'console.kineticrouter.com', minutesLeft: 10 } });
    const elsewhere = await connect.handleInternal({ type: lib.POPUP_MESSAGE.state, tabId: otherTab }, popupSender);
    expect(elsewhere.state.kind).toBe('elsewhere');
  });

  it('takes popup requests only from its own popup page', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/dashboard`, signedIn());
    for (const sender of [
      { id: lib.EXTENSION_ID, url: `${PANEL}/dashboard`, tab: { id: panelTab } },
      { id: 'someotherextensionidaaaaaaaaaaaa', url: `chrome-extension://someotherextensionidaaaaaaaaaaaa/popup.html` },
      { ...consoleSender(), id: lib.EXTENSION_ID },
    ]) {
      expect(await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, sender)).toEqual({ ok: false, error: lib.TEXT.unknown });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    // A dashboard page cannot use the popup's messages either.
    expect(await connect.handleExternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, consoleSender())).toEqual({ ok: false, error: lib.TEXT.unknown });
  });

  it('sends the sign-in, then clears it from the tab, closes the tab and returns to the console', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/dashboard`, signedIn());

    const result = await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender);
    expect(result).toEqual({ ok: true, account: 'owner@example.com' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${PROD}/portal/v1/upstreams-connect/${TICKET_ID}`);
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' });
    expect(init.headers).toEqual({ 'content-type': 'application/json', accept: 'application/json' });
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      secret: SECRET,
      panelOrigin: PANEL,
      session: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: NOW + 86_400_000, user: { id: 42, email: 'owner@example.com' } },
    });
    expect(connectCaptureInputSchema.safeParse(body).success).toBe(true);

    expect(browser.calls.scripts).toEqual([
      { target: { tabId: panelTab, frameIds: [0] }, world: 'ISOLATED', name: 'readPanelSession' },
      { target: { tabId: panelTab, frameIds: [0] }, world: 'ISOLATED', name: 'clearPanelSession' },
    ]);
    // Only the four sign-in keys are removed; the panel's other settings stay.
    expect(Object.fromEntries(browser.pages.get(panelTab)!)).toEqual({ theme: 'dark' });
    expect(browser.session.size).toBe(0);
    expect(browser.badge.text).toBe('');

    // The tab closes a moment later, so "Connected as …" can be read first.
    expect(browser.calls.removed).toEqual([]);
    await runTimers();
    expect(browser.calls.removed).toEqual([panelTab]);
    expect(browser.calls.activated).toEqual([[7, { active: true }]]);
    expect(browser.calls.focused).toEqual([[1, { focused: true }]]);
  });

  it('sends only a small user hint when the panel keeps a large user record (an uploaded avatar)', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    const avatar = `data:image/webp;base64,${'A'.repeat(27_000)}`;
    const user = JSON.stringify({ id: 42, email: 'owner@example.com', username: 'owner', avatar_url: avatar, balance: 12.5, role: 'user' });
    expect(user.length).toBeGreaterThan(lib.MAX_STORED_VALUE_LENGTH);
    const panelTab = browser.openTab(`${PANEL}/dashboard`, { ...signedIn(), auth_user: user });
    expect(await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender)).toEqual({ ok: true, account: 'owner@example.com' });
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body.session.user).toEqual({ id: 42, email: 'owner@example.com', username: 'owner' });
    expect(fetchMock.mock.calls[0]![1].body).not.toContain('base64');
  });

  it('sends without the hint or the expiry when either cannot be read, and refuses an oversized token', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    const odd = browser.openTab(`${PANEL}/dashboard`, { ...signedIn(), auth_user: '{broken', token_expires_at: '9'.repeat(9_000) });
    expect((await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: odd }, popupSender)).ok).toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).session).toEqual({ accessToken: ACCESS, refreshToken: REFRESH });

    await connect.handleExternal(startMessage(), consoleSender());
    const huge = browser.openTab(`${PANEL}/dashboard`, { ...signedIn(), auth_token: `${'a'.repeat(9_000)}.b.c` });
    expect(await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: huge }, popupSender)).toEqual({ ok: false, error: lib.TEXT.notSub2Api });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks to sign in first and sends nothing when the tab has no sign-in', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/login`, { theme: 'dark' });
    expect(await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender)).toEqual({ ok: false, error: 'Sign in on this page first.' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(browser.session.size).toBe(1);
  });

  it('never reads a tab that is not the panel', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    const lookalike = browser.openTab('https://panel.example.com.evil.example/dashboard', signedIn());
    expect(await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: lookalike }, popupSender)).toEqual({ ok: false, error: lib.TEXT.wrongTab });
    expect(await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: null }, popupSender)).toEqual({ ok: false, error: lib.TEXT.wrongTab });
    expect(browser.calls.scripts).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the server’s message and keeps everything when the capture fails', async () => {
    fetchMock.mockImplementationOnce(async () => reply(400, { ok: false, error: { code: 'CONNECT_ACCOUNT', message: 'The panel did not accept this sign-in.' }, requestId: 'r2' }));
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/dashboard`, signedIn());
    expect(await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender)).toEqual({ ok: false, error: 'The panel did not accept this sign-in.' });
    expect(browser.pages.get(panelTab)!.get('refresh_token')).toBe(REFRESH);
    expect(browser.session.size).toBe(1);
    expect(browser.badge.text).toBe('1');
    await runTimers();
    expect(browser.calls.removed).toEqual([]);
  });

  it('drops the pending connect when the server no longer knows the ticket', async () => {
    fetchMock.mockImplementationOnce(async () => reply(404, { ok: false, error: { code: 'NOT_FOUND', message: 'This connect is no longer open.' } }));
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/dashboard`, signedIn());
    expect((await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender)).ok).toBe(false);
    expect(browser.session.size).toBe(0);
    expect(browser.pages.get(panelTab)!.get('refresh_token')).toBe(REFRESH);
  });

  it.each([
    [409, 'CONNECT_TICKET_USED'],
    [409, 'CONNECT_TICKET_EXPIRED'],
    [409, 'CONNECT_REFUSED'],
    [502, 'CONNECT_PANEL_FAILED'],
    [503, 'CONNECT_NOT_SAVED'],
    [502, 'CONNECT_FAILED'],
  ])('drops the pending connect when the server used the ticket up (%i %s)', async (status, code) => {
    fetchMock.mockImplementationOnce(async () => reply(status, { ok: false, error: { code, message: 'Press Connect again in the dashboard to try again.' } }));
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/dashboard`, signedIn());
    expect(await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender)).toEqual({ ok: false, error: 'Press Connect again in the dashboard to try again.' });
    expect(browser.session.size).toBe(0);
    expect(browser.badge.text).toBe('');
    expect(browser.pages.get(panelTab)!.get('refresh_token')).toBe(REFRESH);
  });

  it.each([
    [403, 'CONNECT_SECRET_INVALID'],
    [400, 'CONNECT_WRONG_PANEL'],
    [400, 'VALIDATION_ERROR'],
    [413, 'PAYLOAD_TOO_LARGE'],
    [429, 'RATE_LIMITED'],
  ])('keeps the pending connect when the ticket is still open (%i %s)', async (status, code) => {
    fetchMock.mockImplementationOnce(async () => reply(status, { ok: false, error: { code, message: 'Not this time.' } }));
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/dashboard`, signedIn());
    expect((await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender)).ok).toBe(false);
    expect(browser.session.size).toBe(1);
  });

  it('says so in plain words when kineticRouter cannot be reached', async () => {
    fetchMock.mockImplementationOnce(async () => { throw new TypeError('Failed to fetch'); });
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/dashboard`, signedIn());
    expect(await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender)).toEqual({ ok: false, error: lib.TEXT.unreachable });
    expect(browser.session.size).toBe(1);
  });

  it('clears an expired connect instead of sending it', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/dashboard`, signedIn());
    clock = NOW + 10 * 60_000 + 1;
    expect(await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender)).toEqual({ ok: false, error: lib.TEXT.expired });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(browser.session.size).toBe(0);
    expect(browser.badge.text).toBe('');
  });

  it('clears the badge when the expiry timer fires', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    clock = NOW + 10 * 60_000 + 1000;
    await runTimers();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(browser.session.size).toBe(0);
    expect(browser.badge.text).toBe('');
    expect(await connect.handleInternal({ type: lib.POPUP_MESSAGE.state, tabId: null }, popupSender)).toEqual({ ok: true, state: { kind: 'idle' } });
  });

  it('does not clear a newer connect that replaced the one being sent', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/dashboard`, signedIn());
    fetchMock.mockImplementationOnce(async () => {
      const newer = startMessage({ ticketId: 'newer-ticket-id', captureUrl: `${PROD}/portal/v1/upstreams-connect/newer-ticket-id` });
      await connect.handleExternal(newer, consoleSender());
      return reply(200, { ok: true, data: { state: 'connected', account: 'owner@example.com' } });
    });
    expect((await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender)).ok).toBe(true);
    expect((browser.session.get(lib.PENDING_KEY) as any).ticketId).toBe('newer-ticket-id');
  });

  it('keeps no token anywhere after a send', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/dashboard`, signedIn());
    const stored = JSON.stringify([...browser.session.values()]);
    expect(stored).not.toContain(REFRESH);
    expect(stored).not.toContain(ACCESS);
    await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender);
    expect(browser.session.size).toBe(0);
    expect(browser.badge.title).not.toContain('rt_');
  });

  it('sends once at a time', async () => {
    await connect.handleExternal(startMessage(), consoleSender());
    const panelTab = browser.openTab(`${PANEL}/dashboard`, signedIn());
    const first = connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender);
    const second = await connect.handleInternal({ type: lib.POPUP_MESSAGE.send, tabId: panelTab }, popupSender);
    expect(second).toEqual({ ok: false, error: lib.TEXT.busy });
    expect((await first).ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
