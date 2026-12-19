// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_CONNECT_EXTENSION_ID,
  type CompareView, type ConnectStatus, type ConnectTicket, type MarginReport, type OwnPlatform, type ProviderConnectMessage, type Realised, type Upstream, type UpstreamDetail, type UpstreamsMeta,
} from '@kineticrouter/portal-contract/upstreams';
import { PortalApiError, portalApi } from '../lib/api';
import { ProvidersLayout } from './pages/ProvidersLayout';
import { ProvidersPage } from './pages/ProvidersPage';
import { ProviderDetailPage } from './pages/ProviderDetailPage';
import { ProviderForm } from './components/ProviderForm';
import { ConnectModal } from './components/ConnectModal';
import { connectItems } from './lib/attention';
import { CONNECT_LIVE_ONLY } from './lib/connect';
import { demoMeta, sampleUpstream } from './test-fixtures';

/**
 * Connect: a Sub2API sign-in made by hand in Chrome or Brave (past the
 * panel's captcha) and handed to the server by the kineticRouter Connect
 * extension, and the New API token rules beside it. chrome.runtime and
 * portalApi are stand-ins: nothing here reaches the network or a browser
 * extension.
 */

const mocks = vi.hoisted(() => ({ auth: { user: { id: '7', role: 'admin', status: 'active' }, upstreamsEnabled: true } }));
vi.mock('../lib/api', async importOriginal => ({ ...await importOriginal<object>(), portalApi: vi.fn() }));
vi.mock('../lib/auth', () => ({ useAuth: () => mocks.auth }));

const liveMeta: UpstreamsMeta = { enabled: true, mode: 'live', writes: false, background: false };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const now = minutesAgo(0);
const id = 'gamma-7a8b9c';
const panel = `https://${id}.example.test`;
const reason = 'The panel ended this sign-in (session binding is on at this provider).';

const sub2api = sampleUpstream(id, 'Gamma Relay', 'sub2api');
const needing: Upstream = {
  ...sub2api,
  auth: { method: 'browser_session', account: 'owner@example.test', connectedAt: minutesAgo(600), state: 'needs_connect', reason },
  lastSync: { status: 'error', at: now, message: 'The panel ended this sign-in.', dataFrom: minutesAgo(600) },
};
const fresh: Upstream = { ...sub2api, auth: { method: 'browser_session', account: null, connectedAt: null, state: 'needs_connect', reason: null }, lastSync: { status: 'never', at: null, message: null, dataFrom: null } };
const connected: Upstream = { ...sub2api, auth: { method: 'browser_session', account: 'owner@example.test', connectedAt: minutesAgo(180), state: 'connected', reason: null } };
const detailOf = (upstream: Upstream): UpstreamDetail => ({ upstream, platformVersion: null, endpoints: [], groups: [], prices: [] });

const secret = 'Zx9-'.repeat(11).slice(0, 43);
const ticket: ConnectTicket = {
  ticketId: 'tk_0123456789', secret, captureUrl: 'http://localhost:5174/portal/v1/upstreams-connect/tk_0123456789',
  panelLoginUrl: `${panel}/login`, panelOrigin: panel, providerName: 'Gamma Relay', expiresAt: new Date(Date.now() + 600_000).toISOString(),
};
const connectPath = `/admin/upstreams/${id}/connect`;
const statusPath = `${connectPath}/tk_0123456789`;
const waiting: ConnectStatus = { state: 'waiting', account: null, message: null };

type Answer = unknown | ((init?: RequestInit) => unknown);
/**
 * portalApi from `answers`; anything else stays loading, or with `unknown:
 * 'fail'` fails at once. A save reads every dashboard query again and waits
 * for them, so tests that save need the second.
 */
function api(meta: UpstreamsMeta, answers: Record<string, Answer>, unknown: 'wait' | 'fail' = 'wait') {
  const all: Record<string, Answer> = { '/admin/upstreams/meta': meta, ...answers };
  return async (path: string, init?: RequestInit): Promise<unknown> => {
    if (!(path in all)) return unknown === 'wait' ? new Promise(() => undefined) : Promise.reject(new PortalApiError({ status: 404, code: 'NOT_IN_TEST', message: 'Not answered in this test.' }));
    const answer = all[path];
    const value = typeof answer === 'function' ? (answer as (init?: RequestInit) => unknown)(init) : answer;
    if (value instanceof Error) throw value;
    return value;
  };
}
/** Answers in turn, then the last one again. */
const inTurn = (...values: unknown[]) => () => values.length > 1 ? values.shift() : values[0];

/** A stand-in for the Connect extension: chrome.runtime.sendMessage answering from `reply`. */
function installExtension(reply: (message: ProviderConnectMessage) => unknown = message => message.type === 'kr-connect/ping' ? { ok: true, version: '0.1.0' } : { ok: true }) {
  const sent: Array<{ extensionId: string; message: ProviderConnectMessage }> = [];
  const runtime = {
    lastError: undefined as { message: string } | undefined,
    sendMessage: vi.fn((extensionId: string, message: ProviderConnectMessage, callback: (reply: unknown) => void) => {
      sent.push({ extensionId, message });
      setTimeout(() => callback(reply(message)), 0);
    }),
  };
  vi.stubGlobal('chrome', { runtime });
  return { runtime, sent };
}

let client: QueryClient, root: Root, host: HTMLDivElement;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
/** Flushes until `done` holds (polling answers every 20 ms here). */
async function until(done: () => boolean, tries = 40) {
  for (let attempt = 0; attempt < tries && !done(); attempt += 1) await flush();
  expect(done()).toBe(true);
}

async function show(element: ReactNode, path = '/') {
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}>{element}</MemoryRouter></QueryClientProvider>));
  await flush(); await flush();
}

async function page(path: string) {
  await show(<Routes>
    <Route path="/admin/providers" element={<ProvidersLayout />}>
      <Route index element={<ProvidersPage view="overview" />} />
      <Route path="list" element={<ProvidersPage view="list" />} />
      <Route path=":id" element={<ProviderDetailPage />} />
    </Route>
  </Routes>, path);
}

const buttons = (scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('button')];
const button = (text: string, scope: ParentNode = host) => {
  const found = buttons(scope).find(item => item.textContent?.trim() === text);
  if (!found) throw new Error(`No button "${text}" in: ${buttons(scope).map(item => item.textContent?.trim()).join(' | ')}`);
  return found;
};
const click = (element: HTMLElement) => act(async () => { element.click(); });
const dialogTitles = () => [...host.querySelectorAll('[role="dialog"] h2')].map(title => title.textContent);
const connectCalls = () => vi.mocked(portalApi).mock.calls.filter(call => String(call[0]).startsWith(connectPath));

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
const typeInto = (input: HTMLInputElement, value: string) => act(async () => { type(input, value); });
const submit = () => act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
const fieldOf = (label: string) => [...host.querySelectorAll<HTMLLabelElement>('label.field')].find(item => item.querySelector('span')?.textContent?.startsWith(label))!;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); client.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the provider form: sign-in choices', () => {
  it('offers Sub2API a sign-in through the browser, with no secret to type', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, {}));
    await show(<ProviderForm open onClose={() => undefined} onSaved={() => undefined} />);
    await click(host.querySelector<HTMLInputElement>('input[name="platform"][value="sub2api"]')!);
    const methods = host.querySelector('[aria-label="Sign-in method"]')!;
    expect(buttons(methods).map(item => item.textContent)).toEqual(['Email and password', 'Sign in through your browser', 'Use my Chrome']);
    expect(host.querySelector('input[type="password"]')).not.toBeNull();
    expect(host.textContent).toContain('If the panel shows a captcha or asks for a two-step code when you sign in, choose Sign in through your browser instead.');

    await click(button('Sign in through your browser', methods));
    expect(host.querySelector('input[type="password"]')).toBeNull();
    expect(host.textContent).toContain('For CAPTCHA or two-step verification, sign in directly on the provider’s panel.');
    expect(host.textContent).toContain('Click the kineticRouter button in the toolbar and press Send.');
    expect(button('Add, then connect').disabled).toBe(false);
    const test = buttons().find(item => item.textContent?.includes('Test connection'))!;
    expect(test.disabled).toBe(true);
    expect(test.title).toContain('no sign-in to test yet');

    // Back to New API: neither a browser sign-in nor a password is one of its choices.
    await click(host.querySelector<HTMLInputElement>('input[name="platform"][value="newapi"]')!);
    expect(buttons(host.querySelector('[aria-label="Sign-in method"]')!).map(item => [item.textContent, item.getAttribute('aria-checked')])).toEqual([['Access token', 'true']]);
    expect(host.textContent).toContain('Password sign-in is not built for New API, so use an access token.');
    await click(host.querySelector<HTMLInputElement>('input[name="platform"][value="oneapi"]')!);
    expect(buttons(host.querySelector('[aria-label="Sign-in method"]')!).map(item => item.textContent)).toEqual(['Access token']);
  });

  it('still shows a New API provider saved earlier with a password, and says to use an access token', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, {}));
    const saved = sampleUpstream('omega-3c4d5e', 'Omega API');
    await show(<ProviderForm open upstream={saved} onClose={() => undefined} onSaved={() => undefined} />);
    expect(buttons(host.querySelector('[aria-label="Sign-in method"]')!).map(item => [item.textContent, item.getAttribute('aria-checked')])).toEqual([['Access token', 'false'], ['Username + password', 'true']]);
    expect(fieldOf('Username').querySelector('input')!.value).toBe('owner@example.test');
    expect(host.textContent).toContain('Password sign-in is not built for New API: syncs with it fail. Choose Access token');
  });

  it('promises neither a sync nor Connect for a browser sign-in in demo mode', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(demoMeta, {}));
    await show(<ProviderForm open onClose={() => undefined} onSaved={() => undefined} />);
    await click(host.querySelector<HTMLInputElement>('input[name="platform"][value="sub2api"]')!);
    expect(button('Add and sync')).toBeDefined();
    expect(host.textContent).toContain('syncs sample data');
    await click(button('Sign in through your browser', host.querySelector('[aria-label="Sign-in method"]')!));
    expect(button('Add').disabled).toBe(false);
    expect(buttons().some(item => item.textContent === 'Add and sync' || item.textContent === 'Add, then connect')).toBe(false);
    expect(host.textContent).not.toContain('syncs sample data');
    expect(host.textContent).toContain(CONNECT_LIVE_ONLY);
  });

  it('saves a browser sign-in as the method alone, and the provider page then offers Connect', async () => {
    let sent: unknown;
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, {
      '/admin/upstreams': [sub2api],
      [`/admin/upstreams/${id}`]: (init?: RequestInit) => {
        if (init?.method !== 'PATCH') return detailOf(sub2api);
        sent = JSON.parse(String(init.body));
        return fresh;
      },
    }, 'fail'));
    installExtension();
    await page(`/admin/providers/${id}`);
    await click(button('Edit'));
    await click(button('Sign in through your browser', host.querySelector('[aria-label="Sign-in method"]')!));
    await click(button('Save changes'));
    await flush(); await flush();
    expect((sent as { auth: unknown }).auth).toEqual({ method: 'browser_session' });
    expect(dialogTitles()).toContain('Connect Gamma Relay');
    expect(host.textContent).toContain('Open the sign-in page');
  });

  it('keeps the sign-in in Chrome when asked: the form sends keptIn, and Connect asks for an extension that can (9 Dec 2026)', async () => {
    let sent: unknown;
    const chromeFresh: Upstream = { ...fresh, auth: { ...fresh.auth, keptIn: 'chrome' } as Upstream['auth'] };
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, {
      '/admin/upstreams': [sub2api],
      [`/admin/upstreams/${id}`]: (init?: RequestInit) => {
        if (init?.method !== 'PATCH') return detailOf(sent ? chromeFresh : sub2api);
        sent = JSON.parse(String(init.body));
        return chromeFresh;
      },
    }, 'fail'));
    installExtension();
    await page(`/admin/providers/${id}`);
    await click(button('Edit'));
    await click(button('Use my Chrome', host.querySelector('[aria-label="Sign-in method"]')!));
    expect(host.querySelector('input[type="password"]')).toBeNull();
    expect(host.textContent).toContain('tie each sign-in to one browser (session binding)');
    expect(host.textContent).toContain('choose Allow when Chrome asks');
    expect(host.textContent).toContain('Works only while Chrome is open on this computer.');
    await click(button('Save changes'));
    await flush(); await flush();
    expect((sent as { auth: unknown }).auth).toEqual({ method: 'browser_session', keptIn: 'chrome' });
    // The installed extension (0.1.0) cannot keep a sign-in in Chrome: Connect says how to update it, and opens nothing.
    expect(dialogTitles()).toContain('Connect Gamma Relay');
    await until(() => (host.textContent ?? '').includes('Update the kineticRouter Connect extension'));
    expect(host.textContent).toContain('needs version 0.2.0 or later; this Chrome has 0.1.0');
    expect(buttons().some(item => item.textContent?.includes('Open the sign-in page'))).toBe(false);
  });

  it('shows a sign-in kept in Chrome, and whether Chrome is checking in', async () => {
    const base = { method: 'browser_session', account: 'owner@example.com', connectedAt: new Date(Date.now() - 3_600_000).toISOString(), state: 'connected', reason: null, keptIn: 'chrome' } as const;
    const online: Upstream = { ...sub2api, auth: { ...base, chrome: { online: true, lastSeenAt: new Date().toISOString() } } };
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, { '/admin/upstreams': [online], [`/admin/upstreams/${id}`]: () => detailOf(online) }, 'fail'));
    await page(`/admin/providers/${id}`);
    expect(host.textContent).toContain('Kept in Chrome');
    expect(host.textContent).toContain('Chrome connected');
    await act(async () => root.unmount());
    host.remove(); host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); client.clear();
    const offline: Upstream = { ...sub2api, auth: { ...base, chrome: { online: false, lastSeenAt: new Date(Date.now() - 2 * 3_600_000).toISOString() } } };
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, { '/admin/upstreams': [offline], [`/admin/upstreams/${id}`]: () => detailOf(offline) }, 'fail'));
    await page(`/admin/providers/${id}`);
    expect(host.textContent).toContain('Chrome last seen');
    expect(host.querySelector('.pd-text-warning')?.textContent).toContain('Chrome last seen');
  });

  it('needs no user ID for a New API nap_ token, but does for an older one', async () => {
    const tokenUpstream: Upstream = { ...sampleUpstream('delta-1f2e3d', 'Delta API'), auth: { method: 'access_token', tokenHint: '…abcd' } };
    const bodies: Array<{ auth: Record<string, unknown> }> = [];
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, {
      '/admin/upstreams/delta-1f2e3d': (init?: RequestInit) => {
        const body = JSON.parse(String(init!.body)) as { auth: Record<string, unknown> };
        bodies.push(body);
        return body.auth.accessToken ? tokenUpstream : new PortalApiError({ status: 400, code: 'USER_ID_REQUIRED', message: 'Enter the user ID shown beside this token on the panel.' });
      },
    }, 'fail'));
    const saved = vi.fn();
    await show(<ProviderForm open upstream={tokenUpstream} onClose={() => undefined} onSaved={saved} />);
    expect(host.textContent).toContain('Security → Access tokens → Create');
    expect(host.textContent).toContain('profile:read');
    expect(host.textContent).toContain('usage:read');
    expect(host.textContent).toContain('Set an expiry');
    expect(host.textContent).toContain('Personal settings → Security settings → System access token → Generate');
    expect(host.textContent).toContain('pressing Generate again on the panel replaces it, and the dashboard loses access');

    // The saved token is kept and the server knows whether it needs an ID: its answer goes beside User ID.
    await submit(); await flush();
    expect(bodies).toHaveLength(1);
    expect(fieldOf('User ID').querySelector('.pd-field-error')?.textContent).toBe('Enter the user ID shown beside this token on the panel.');

    // An older token typed here, without the ID: stopped before anything is sent.
    const token = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    await typeInto(token, 'legacy-token-0123456789abcdef');
    expect(fieldOf('User ID').textContent).toContain('for older tokens');
    await submit(); await flush();
    expect(bodies).toHaveLength(1);
    expect(fieldOf('User ID').querySelector('.pd-field-error')?.textContent).toContain('Older New API tokens need the user ID');
    expect(fieldOf('User ID').querySelector('input')!.className).toContain('pd-invalid');

    // A personal access token needs none.
    await typeInto(token, `nap_${'a1B2'.repeat(11).slice(0, 43)}`);
    expect(fieldOf('User ID').textContent).toContain('not needed for a nap_ token');
    await submit(); await flush();
    expect(bodies).toHaveLength(2);
    expect(bodies[1]!.auth).toEqual({ method: 'access_token', accessToken: expect.stringMatching(/^nap_/) });
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    await typeInto(fieldOf('Panel address').querySelector('input')!, 'https://other.example.test');
    expect(token.value).toBe('');
    expect(token.placeholder).not.toContain('keep the saved token');
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it('says where One API makes its token and that generating another breaks access', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, {}));
    await show(<ProviderForm open onClose={() => undefined} onSaved={() => undefined} />);
    await click(host.querySelector<HTMLInputElement>('input[name="platform"][value="oneapi"]')!);
    expect(host.textContent).toContain('Personal settings → Generate System Token');
    expect(host.textContent).toContain('One API keeps one token per account: pressing Generate again on the panel replaces it');
    expect(fieldOf('User ID')).toBeUndefined();
  });
});

describe('the Connect dialog', () => {
  const open = async (meta: UpstreamsMeta, answers: Record<string, Answer> = {}, onConnected = vi.fn()) => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(meta, answers));
    await show(<ConnectModal upstream={needing} onClose={() => undefined} onConnected={onConnected} pollMs={20} />);
    return onConnected;
  };

  it('says how to install the extension in Chrome and Brave when it is not there, then finds it', async () => {
    await open(liveMeta);
    expect(dialogTitles()).toEqual(['Connect Gamma Relay']);
    const text = host.textContent ?? '';
    expect(text).toContain('Install the kineticRouter Connect extension first');
    expect(text).toContain('chrome://extensions');
    expect(text).toContain('brave://extensions');
    expect(text).toContain('Developer mode');
    expect(text).toContain('Load unpacked');
    expect(text).toContain('extensions/provider-connect');
    // This test page is not at a dashboard address the extension trusts.
    expect(text).toContain('The extension answers only on http://localhost:5174 and https://console.kineticrouter.com.');
    expect(buttons().some(item => item.textContent?.includes('Open the sign-in page'))).toBe(false);

    const { sent } = installExtension();
    await click(button('Check again'));
    await flush();
    expect(sent.map(entry => entry.message)).toEqual([{ type: 'kr-connect/ping' }]);
    expect(sent[0]!.extensionId).toBe(PROVIDER_CONNECT_EXTENSION_ID);
    expect(button('Open the sign-in page').disabled).toBe(false);
    expect(host.textContent).toContain(`${panel}/login opens in a new tab.`);
    expect(connectCalls()).toEqual([]);
  });

  it('counts an extension that does not answer (runtime.lastError) as not installed', async () => {
    const runtime = { lastError: { message: 'Could not establish connection. Receiving end does not exist.' }, sendMessage: vi.fn((_id: string, _message: unknown, callback: (reply: unknown) => void) => setTimeout(() => callback(undefined), 0)) };
    vi.stubGlobal('chrome', { runtime });
    await open(liveMeta);
    await flush();
    expect(runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Install the kineticRouter Connect extension first');
  });

  it('mints a ticket, hands it to the extension, and waits until the sign-in arrives', async () => {
    const { sent } = installExtension();
    const status = vi.fn(inTurn(waiting, waiting, { state: 'connected', account: 'owner@example.test', message: null }));
    const onConnected = await open(liveMeta, { [connectPath]: (init?: RequestInit) => init?.method === 'POST' ? ticket : new Error('POST only'), [statusPath]: status });
    await flush();
    await click(button('Open the sign-in page'));
    await flush();

    expect(connectCalls()[0]).toEqual([connectPath, { method: 'POST' }]);
    expect(sent.map(entry => entry.message.type)).toEqual(['kr-connect/ping', 'kr-connect/start']);
    expect(sent[1]!.message).toEqual({ type: 'kr-connect/start', ticket });
    expect(sent.every(entry => entry.extensionId === PROVIDER_CONNECT_EXTENSION_ID)).toBe(true);
    expect(host.textContent).toContain('Use the new tab to sign in. Complete any verification the panel requests.');
    expect(host.textContent).toContain('Then click the kineticRouter button in the toolbar and press Send.');
    expect(host.textContent).toContain('Waiting for the sign-in.');

    await until(() => host.textContent?.includes('Connected as owner@example.test') ?? false);
    expect(status.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(onConnected).toHaveBeenCalledWith(needing, 'owner@example.test');
    expect(button('Done')).toBeDefined();
    // The ticket's secret went to the extension only: never into the page, an address, or another request.
    expect(host.innerHTML).not.toContain(secret);
    expect(vi.mocked(portalApi).mock.calls.flat().map(value => JSON.stringify(value) ?? '').join(' ')).not.toContain(secret);
    // Polling stops once it is settled.
    const polls = status.mock.calls.length;
    await flush(); await flush(); await flush();
    expect(status.mock.calls.length).toBe(polls);
  });

  it('shows why the sign-in failed, and starts again from Try again', async () => {
    const { sent } = installExtension();
    await open(liveMeta, { [connectPath]: ticket, [statusPath]: inTurn(waiting, { state: 'failed', account: null, message: 'This sign-in belongs to another panel.' }) });
    await flush();
    await click(button('Open the sign-in page'));
    await until(() => host.textContent?.includes('This sign-in belongs to another panel.') ?? false);
    expect(host.textContent).toContain('The sign-in was not connected');
    // The ticket is used up, so the extension is told to forget it (and clear its badge): that ticket only.
    expect(sent.map(entry => entry.message.type)).toEqual(['kr-connect/ping', 'kr-connect/start', 'kr-connect/cancel']);
    expect(sent[2]!.message).toEqual({ type: 'kr-connect/cancel', ticketId: ticket.ticketId });
    await click(button('Try again'));
    await flush();
    expect(sent.filter(entry => entry.message.type === 'kr-connect/ping')).toHaveLength(2);
    expect(button('Open the sign-in page').disabled).toBe(false);
  });

  it('says when the connect expired', async () => {
    const { sent } = installExtension();
    await open(liveMeta, { [connectPath]: ticket, [statusPath]: { state: 'expired', account: null, message: null } satisfies ConnectStatus });
    await flush();
    await click(button('Open the sign-in page'));
    await until(() => host.textContent?.includes('This connect expired') ?? false);
    expect(host.textContent).toContain('No sign-in arrived within 10 minutes.');
    expect(sent.map(entry => entry.message.type)).toEqual(['kr-connect/ping', 'kr-connect/start', 'kr-connect/cancel']);
    expect(button('Try again')).toBeDefined();
  });

  it('shows the extension’s own refusal, and does not wait', async () => {
    installExtension(message => message.type === 'kr-connect/ping' ? { ok: true } : { ok: false, error: 'Connect only from your kineticRouter console.' });
    const status = vi.fn(() => waiting);
    await open(liveMeta, { [connectPath]: ticket, [statusPath]: status });
    await flush();
    await click(button('Open the sign-in page'));
    await flush();
    expect(host.textContent).toContain('Connect only from your kineticRouter console.');
    expect(status).not.toHaveBeenCalled();
  });

  it('tells the extension to forget the connect when it is cancelled while waiting', async () => {
    const { sent } = installExtension();
    const close = vi.fn();
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, { [connectPath]: ticket, [statusPath]: waiting }));
    await show(<ConnectModal upstream={needing} onClose={close} pollMs={20} />);
    await click(button('Open the sign-in page'));
    await flush();
    await click(button('Cancel'));
    await flush();
    expect(sent.map(entry => entry.message.type)).toEqual(['kr-connect/ping', 'kr-connect/start', 'kr-connect/cancel']);
    // Only this dialog's connect: a newer one started from another console tab stays in the extension.
    expect(sent[2]!.message).toEqual({ type: 'kr-connect/cancel', ticketId: ticket.ticketId });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('never hands the extension a ticket that arrives after the dialog was closed', async () => {
    const { sent } = installExtension();
    const close = vi.fn();
    let release!: (value: ConnectTicket) => void;
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, {
      [connectPath]: () => new Promise<ConnectTicket>(resolve => { release = resolve; }),
      [statusPath]: waiting,
    }));
    await show(<ConnectModal upstream={needing} onClose={close} pollMs={20} />);
    await click(button('Open the sign-in page'));
    await click(button('Cancel'));
    expect(close).toHaveBeenCalledTimes(1);
    await act(async () => { release(ticket); });
    await flush(); await flush();
    // No start (which would open the panel's sign-in tab), and no cancel that could reach another tab's connect.
    expect(sent.map(entry => entry.message.type)).toEqual(['kr-connect/ping']);
  });

  it('counts the ticket’s 10 minutes on this computer’s clock, whatever the server’s clock says', async () => {
    const { sent } = installExtension();
    // This computer's clock is 20 minutes ahead of the server's: the ticket's own expiresAt is already past here.
    const behind: ConnectTicket = { ...ticket, expiresAt: new Date(Date.now() - 10 * 60_000).toISOString() };
    const status = vi.fn(() => waiting);
    await open(liveMeta, { [connectPath]: behind, [statusPath]: status });
    await flush();
    await click(button('Open the sign-in page'));
    await until(() => status.mock.calls.length >= 3);
    expect(host.textContent).toContain('Waiting for the sign-in.');
    expect(host.textContent).not.toContain('This connect expired');
    expect(sent.map(entry => entry.message.type)).toEqual(['kr-connect/ping', 'kr-connect/start']);
  });

  it('is switched off in demo mode, without asking the extension or the server', async () => {
    const { runtime } = installExtension();
    await open(demoMeta);
    expect(host.textContent).toContain(CONNECT_LIVE_ONLY);
    const start = button('Open the sign-in page');
    expect(start.disabled).toBe(true);
    expect(start.title).toBe(CONNECT_LIVE_ONLY);
    expect(runtime.sendMessage).not.toHaveBeenCalled();
    expect(connectCalls()).toEqual([]);
  });
});

describe('a browser sign-in on the provider page and in the list', () => {
  const strip = () => host.querySelector<HTMLElement>('.pd-facts')!;
  const signInFact = () => [...strip().querySelectorAll<HTMLElement>('.pd-fact')].find(fact => fact.querySelector('.pd-fact-label')?.textContent?.startsWith('Sign-in'))!;

  it('shows a sign-in the panel ended in red, with the reason and Connect again', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, { '/admin/upstreams': [needing], [`/admin/upstreams/${id}`]: detailOf(needing) }));
    installExtension();
    await page(`/admin/providers/${id}`);
    const fact = signInFact();
    expect(fact.querySelector('strong .pd-text-danger')?.textContent).toBe('Sign in again');
    expect(fact.textContent).toContain(reason);
    const again = button('Connect again', fact);
    expect(again.disabled).toBe(false);
    // The failed-sync banner offers the same, instead of the form.
    expect(button('Connect again', host.querySelector('.pd-banner-danger')!).disabled).toBe(false);
    await click(again);
    await flush();
    expect(dialogTitles()).toContain('Connect Gamma Relay');
  });

  it('switches Connect off in demo mode, with the reason', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(demoMeta, { '/admin/upstreams': [needing], [`/admin/upstreams/${id}`]: detailOf(needing) }));
    await page(`/admin/providers/${id}`);
    const again = button('Connect again', signInFact());
    expect(again.disabled).toBe(true);
    expect(again.title).toBe(CONNECT_LIVE_ONLY);
  });

  it('shows a working browser sign-in with its account and when it was connected', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, { '/admin/upstreams': [connected], [`/admin/upstreams/${id}`]: detailOf(connected) }));
    await page(`/admin/providers/${id}`);
    const fact = signInFact();
    expect(fact.querySelector('strong')?.textContent).toBe('Browser sign-in');
    expect(fact.querySelector('small')?.textContent).toBe('owner@example.test · connected 3 h ago');
    expect(button('Connect again', fact).classList.contains('pd-fact-urgent')).toBe(false);
  });

  it('opens Connect straight away from a ?connect=1 link in live mode, once', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, { '/admin/upstreams': [fresh], [`/admin/upstreams/${id}`]: detailOf(fresh) }));
    installExtension();
    await page(`/admin/providers/${id}?new=1&connect=1`);
    await flush();
    expect(dialogTitles()).toContain('Connect Gamma Relay');
    expect(signInFact().textContent).toContain('Not connected yet');
    expect(button('Connect', signInFact())).toBeDefined();
  });

  it('marks it in the provider list, which offers Connect again from the card’s menu', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, { '/admin/upstreams': [needing, { ...connected, id: 'omega-0a0b0c', name: 'Omega Cloud' }] }));
    await page('/admin/providers/list');
    const rows = [...host.querySelectorAll<HTMLElement>('.pd-pcard')];
    const ended = rows[0]!.querySelector<HTMLElement>('.pd-text-danger')!;
    expect(ended.textContent).toBe('Sign in again');
    expect(ended.title).toBe(reason);
    expect(rows[1]!.textContent).toContain('Browser sign-in · owner@example.test · connected 3 h ago');
    expect(rows[0]!.className).toContain('pd-pcard-danger');
    expect(host.querySelector('.pd-plist-chip-signin')?.textContent).toBe('Sign-in or sync failing 1');
  });
});

describe('Needs attention', () => {
  const realised: Realised = { requests: 0, revenue: 0, cost: 0, profit: 0, marginPct: null, unknownCostRequests: 0, unknownCostRevenue: 0 };
  const margins: MarginReport = { generatedAt: now, readAt: now, days: 7, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, revenuePerCredit: 0.075, blend: { input: 3, output: 1 }, total: realised, groups: [], unmatchedAccounts: [] };
  const own: OwnPlatform = { name: 'kineticRouter', baseUrl: 'https://sub2api.example.test', version: null, syncedAt: now, revenuePerCredit: 0.075, groups: [], accounts: [], providers: [] };
  const compare: CompareView = { generatedAt: now, readAt: now, blend: { input: 3, output: 1 }, usdPerCny: 7.1, sellingGroup: null, filter: { model: null, upstreamId: null, shown: 5 }, rows: [], unmatched: [], unmatchedTotal: 0, charged: [], marketplaces: [] };

  it('has one item per provider to connect, linking to Connect on its page', () => {
    const items = connectItems([needing, fresh, connected, sampleUpstream('alpha-1a2b3c', 'Alpha Relay')].map((upstream, index) => ({ ...upstream, id: `p${index}` })));
    expect(items.map(item => [item.key, item.kind, item.tone, item.title, item.to, item.action])).toEqual([
      ['connect-p0', 'setup', 'danger', 'Gamma Relay: sign in again', '/admin/providers/p0?connect=1', 'Connect again'],
      ['connect-p1', 'setup', 'danger', 'Gamma Relay: not connected yet', '/admin/providers/p1?connect=1', 'Connect'],
    ]);
    expect(items[0]!.detail).toBe(`${reason} Nothing is read from this panel until you connect again.`);
    // Demo mode cannot connect anything, so it lists none.
    expect(connectItems([needing, fresh], false)).toEqual([]);
  });

  it('lists it on the Overview instead of the failed sync it causes', async () => {
    vi.mocked(portalApi).mockReset().mockImplementation(api(liveMeta, {
      '/admin/upstreams': [needing], '/admin/upstreams/margins?view=overview': margins, '/admin/upstreams/own?view=overview': own, '/admin/upstreams/own/log?view=overview': [], '/admin/upstreams/compare?view=overview': { ...compare, moves: [] }, '/admin/upstreams/changes': [],
    }));
    await page('/admin/providers');
    const items = [...host.querySelectorAll<HTMLElement>('.pd-attn-item')];
    expect(items.map(item => item.querySelector('strong')?.textContent)).toEqual(['Gamma Relay: sign in again']);
    expect(items[0]!.classList.contains('danger')).toBe(true);
    expect(items[0]!.querySelector('a')?.getAttribute('href')).toBe(`/admin/providers/${id}?connect=1`);
    expect(host.textContent).not.toContain('last sync failed');
  });
});
