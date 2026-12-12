import { randomUUID } from 'node:crypto';
import { isNewApiPersonalToken, type ConnectionTest, type Platform, type UpstreamInput } from '@kineticrouter/portal-contract/upstreams';
import { newApiAdapter, newApiDisplay, newApiTopUpHint, oneApiAdapter, originOf, sub2apiAdapter, type PlatformAdapter } from '@kineticrouter/upstream-client';
import { ADDRESS_CHANGED, NOT_CONNECTED, NOT_SUB2API_CONNECT, knownAccount, needsConnect } from './browser-session.js';
import type { UpstreamContext } from './context.js';
import { UpstreamsError } from './errors.js';
import { templateFor } from './fixtures/demo.js';
import { sessionOf, withSession, withoutSession } from './http-transport.js';
import { addressProblem } from './safe-fetch.js';
import { credentialsUnreadable } from './secrets.js';
import type { AuthSummary, StoredAuth, UpstreamRecord } from './store.js';
import { checkChromeSignIn } from './relay.js';
import { TransportError, type UpstreamTransport } from './transport.js';

/**
 * Sign-ins: checking what the provider form sends, keeping the stored secret
 * when the form leaves it out, and Test connection.
 *
 * A stored secret is bound to the panel's origin: it is reused only while the
 * address keeps the same scheme, host and port. When the address changes, the
 * form must send the password or token again, and nothing is sent before it
 * does (the sealed sign-in carries its origin too, secrets.ts).
 *
 * A Sub2API provider can instead use a sign-in made by hand in the browser
 * and handed over with Connect (`browser_session`, connect.ts). The form
 * carries no secret for it: the token pair only ever comes from Connect, and
 * it is dropped when the panel's origin changes.
 */

export const adapters: Record<Platform, PlatformAdapter> = { newapi: newApiAdapter, sub2api: sub2apiAdapter, oneapi: oneApiAdapter };

/** At most the last 4 characters, and only when the token is long enough that they give little away. */
export const tokenHint = (token: string) => token.length >= 16 ? `…${token.slice(-4)}` : '…';

/** What the pages may show about a sign-in. */
export function authSummary(auth: StoredAuth): AuthSummary {
  if (auth.method === 'password') return { method: 'password', login: auth.login };
  if (auth.method === 'browser_session') return { method: 'browser_session', account: auth.account, connectedAt: null, state: 'connected', reason: null };
  if (auth.method === 'browser_relay') return { method: 'browser_session', account: auth.account, connectedAt: null, state: 'connected', reason: null, keptIn: 'chrome' };
  return { method: 'access_token', userId: auth.userId, tokenHint: tokenHint(auth.accessToken) };
}

/** Whether the form sent a new secret. Left out, the stored one is kept. A browser sign-in never comes from the form. */
export function secretGiven(input: UpstreamInput['auth']): boolean {
  if (input.method === 'password') return input.password !== undefined;
  if (input.method === 'access_token') return input.accessToken !== undefined;
  return false;
}

/**
 * A form that chooses the browser sign-in (Sub2API only). The sealed token
 * pair stays while the provider already signs in this way at the same panel
 * origin. Otherwise whatever was stored (a password) is dropped, and the
 * provider waits for Connect: the view says why.
 */
export function browserSessionForm(record: UpstreamRecord | undefined, input: Pick<UpstreamInput, 'platform' | 'baseUrl' | 'auth'>): { summary: AuthSummary; credentials: 'keep' | 'drop' } {
  if (input.platform !== 'sub2api') throw new UpstreamsError(400, 'AUTH_METHOD_UNSUPPORTED', NOT_SUB2API_CONNECT);
  // Kept in Chrome (relay.ts) or handed to the server: switching between the two needs Connect again.
  const chrome = input.auth.method === 'browser_session' && input.auth.keptIn === 'chrome';
  const kept = (summary: AuthSummary): AuthSummary => chrome ? { ...summary, keptIn: 'chrome' } as AuthSummary : summary;
  if (record?.auth.method === 'browser_session') {
    if ((record.auth.keptIn === 'chrome') !== chrome) return { summary: kept(needsConnect(chrome ? KEEP_IN_CHROME : NOT_CONNECTED, record.auth.account, null)), credentials: 'drop' };
    if (originOf(input.baseUrl) === originOf(record.baseUrl)) return { summary: record.auth, credentials: 'keep' };
    return { summary: kept(needsConnect(ADDRESS_CHANGED, record.auth.account, record.auth.connectedAt)), credentials: 'drop' };
  }
  return { summary: kept(needsConnect(chrome ? KEEP_IN_CHROME : NOT_CONNECTED, knownAccount(record))), credentials: 'drop' };
}

/** Why a provider whose sign-in is to be kept in Chrome is not connected yet. */
export const KEEP_IN_CHROME = 'Sign in on the panel in Chrome and pair it with the kineticRouter Connect extension: the sign-in stays in Chrome, and the panel is read through it while Chrome is open.';

function openSealed(context: UpstreamContext, record: UpstreamRecord, sealed: string | undefined): StoredAuth {
  if (!sealed) throw credentialsUnreadable();
  return context.credentials.open(sealed, { providerId: record.id, origin: originOf(record.baseUrl) });
}

/** Opens a provider's stored sign-in. 409 CREDENTIALS_UNREADABLE when it cannot be read. */
export async function storedAuth(context: UpstreamContext, record: UpstreamRecord): Promise<StoredAuth> {
  return openSealed(context, record, await context.store.readCredentials(record.id));
}

/** The stored sign-in, and its sealed text, when the form leaves the secret out of the same sign-in method at the same origin. */
async function reusable(context: UpstreamContext, record: UpstreamRecord | undefined, input: Pick<UpstreamInput, 'auth' | 'baseUrl'>): Promise<{ auth: StoredAuth; sealed: string } | undefined> {
  // A browser sign-in is never reused through the form: browserSessionForm keeps or drops it.
  if (!record || input.auth.method === 'browser_session' || secretGiven(input.auth) || record.auth.method !== input.auth.method) return undefined;
  if (originOf(input.baseUrl) !== originOf(record.baseUrl)) {
    throw new UpstreamsError(400, 'SECRET_REQUIRED', `The panel address changed. Enter the ${input.auth.method === 'password' ? 'password' : 'access token'} again: a stored one is only ever sent to the address it was saved for.`);
  }
  const sealed = await context.store.readCredentials(record.id);
  return { auth: openSealed(context, record, sealed), sealed: sealed! };
}

/**
 * The stored sign-in, when the form leaves the secret out of the same sign-in
 * method; otherwise nothing is opened. 400 SECRET_REQUIRED when the panel's
 * origin changed: the stored secret is never sent to a new address.
 */
export async function reusableAuth(context: UpstreamContext, record: UpstreamRecord | undefined, input: Pick<UpstreamInput, 'auth' | 'baseUrl'>): Promise<StoredAuth | undefined> {
  return (await reusable(context, record, input))?.auth;
}

/**
 * Checks the sign-in fields for a platform, and returns the sign-in to keep.
 * A Sub2API session kept with the stored password stays while the login is
 * the same, so the next sync need not sign in again.
 */
export function resolveAuth(input: UpstreamInput['auth'], platform: Platform, existing?: StoredAuth): StoredAuth {
  if (input.method === 'browser_session') {
    if (platform !== 'sub2api') throw new UpstreamsError(400, 'AUTH_METHOD_UNSUPPORTED', NOT_SUB2API_CONNECT);
    if (existing?.method === (input.keptIn === 'chrome' ? 'browser_relay' : 'browser_session')) return existing;
    throw new UpstreamsError(409, 'CONNECT_REQUIRED', NOT_CONNECTED);
  }
  if (platform === 'sub2api' && input.method === 'access_token') throw new UpstreamsError(400, 'AUTH_METHOD_UNSUPPORTED', 'Sub2API has no user access tokens. Sign in with the email and password, or connect from the browser.');
  if (platform === 'sub2api' && input.method === 'password' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.login)) throw new UpstreamsError(400, 'EMAIL_REQUIRED', 'Sub2API signs in with an email address.');
  // A legacy New API token needs the user ID beside it; a personal access token (nap_…) carries the user itself.
  if (platform === 'newapi' && input.method === 'access_token' && !input.userId
    && !isNewApiPersonalToken(input.accessToken ?? (existing?.method === 'access_token' ? existing.accessToken : undefined))) {
    throw new UpstreamsError(400, 'USER_ID_REQUIRED', 'New API needs your user ID with this access token. A personal access token (it starts with nap_) needs none.');
  }
  if (input.method === 'password') {
    const kept = existing?.method === 'password' && input.password === undefined ? existing : undefined;
    const password = input.password ?? kept?.password;
    if (!password) throw new UpstreamsError(400, 'SECRET_REQUIRED', 'Enter the password for this panel.');
    return withSession({ method: 'password', login: input.login, password }, kept && kept.login === input.login ? sessionOf(kept) : undefined);
  }
  const accessToken = input.accessToken ?? (existing?.method === 'access_token' ? existing.accessToken : undefined);
  if (!accessToken) throw new UpstreamsError(400, 'SECRET_REQUIRED', 'Enter the access token for this panel.');
  return { method: 'access_token', ...(input.userId ? { userId: input.userId } : {}), accessToken };
}

/**
 * Live mode: the provider form accepts HTTPS addresses on public host names
 * only (the contract also lets demo mode use private ones). Any port the
 * owner types is kept, and requests then allow that port for this provider.
 * Checked by name and IP form; the guarded fetch checks every resolved
 * address again when it connects.
 */
export function checkPublicAddresses(input: Pick<UpstreamInput, 'baseUrl' | 'website' | 'routes'>): void {
  const addresses = [input.baseUrl, input.website, ...input.routes.map(route => route.url)].filter(Boolean);
  for (const address of addresses) {
    let url: URL;
    try { url = new URL(address); } catch { throw new UpstreamsError(400, 'ADDRESS_NOT_PUBLIC', `${address} is not a valid address.`); }
    const problem = addressProblem(url, 'any');
    if (problem) throw new UpstreamsError(400, 'ADDRESS_NOT_PUBLIC', `${problem} Use the provider’s public HTTPS address.`);
  }
}

/** The provider form's server-side checks that depend on the mode. Demo mode keeps the contract's own. */
export function checkProviderInput(context: Pick<UpstreamContext, 'demo'>, input: Pick<UpstreamInput, 'baseUrl' | 'website' | 'routes'>): void {
  if (!context.demo) checkPublicAddresses(input);
}

/**
 * Test connection for a sign-in handed over from the browser: asks the panel
 * whose it is (GET /api/v1/auth/me), renewing the pair first when it expires
 * soon. It never signs in with a password and never signs out. Only a saved
 * provider that is connected at the same panel origin has one to test.
 */
async function testBrowserSession(context: UpstreamContext, input: UpstreamInput, existing: UpstreamRecord | undefined): Promise<ConnectionTest> {
  if (input.platform !== 'sub2api') throw new UpstreamsError(400, 'AUTH_METHOD_UNSUPPORTED', NOT_SUB2API_CONNECT);
  if (context.demo) return { ok: false, message: 'Connect works in live mode only: demo mode signs in to no panel.' };
  const chrome = input.auth.method === 'browser_session' && input.auth.keptIn === 'chrome';
  if (existing?.auth.method !== 'browser_session' || (existing.auth.keptIn === 'chrome') !== chrome || originOf(existing.baseUrl) !== originOf(input.baseUrl)) {
    return { ok: false, message: 'Save the provider with this sign-in first, then press Connect and sign in to the panel in Chrome or Brave.' };
  }
  if (existing.auth.state !== 'connected') return { ok: false, message: existing.auth.reason ?? NOT_CONNECTED };
  if (chrome) {
    try {
      const account = await checkChromeSignIn(context, existing);
      return { ok: true, message: 'The panel accepts the sign-in kept in your Chrome.', account };
    } catch (error) {
      return { ok: false, message: error instanceof TransportError || error instanceof UpstreamsError ? error.message : 'The panel answered, but its reply could not be read.' };
    }
  }
  try {
    const account = await context.sessions.check(existing);
    return { ok: true, message: 'The panel accepts the sign-in handed over from the browser.', account };
  } catch (error) {
    return { ok: false, message: error instanceof TransportError || error instanceof UpstreamsError ? error.message : 'The panel answered, but its reply could not be read.' };
  }
}

/**
 * Live: keeps whether the panel refused the stored sign-in, after Test
 * connection tried it. Only while that sign-in is still the stored one: a
 * secret saved meanwhile keeps its own state.
 */
async function markRefused(context: UpstreamContext, id: string, sealed: string, refused: boolean): Promise<void> {
  try {
    await context.edit(id, async current => {
      if (await context.store.readCredentials(id) === sealed) current.credentialsRejected = refused;
    });
  } catch { /* The provider was removed meanwhile. */ }
}

/**
 * Signs in and reads the account, without saving anything. `id`: the saved
 * provider the form edits.
 *
 * Live: the version comes only from the panel, the ¥ display from its own
 * `status` reply, and a refused sign-in only from a real refusal. It always
 * signs in afresh (no kept session), and a Sub2API session it opens is
 * signed out afterwards. Pressing it is how an administrator asks to try a
 * refused stored sign-in again: when that sign-in now works, syncs sign in by
 * themselves again; when it is refused, they stay stopped.
 */
export async function testConnection(context: UpstreamContext, transport: UpstreamTransport, input: UpstreamInput, id?: string): Promise<ConnectionTest> {
  const existing = id ? await context.store.getProvider(id) : undefined;
  if (id && !existing) throw new UpstreamsError(404, 'UPSTREAM_NOT_FOUND', 'This provider no longer exists.');
  checkProviderInput(context, input);
  if (input.auth.method === 'browser_session') return testBrowserSession(context, input, existing);
  const stored = await reusable(context, existing, input);
  const auth = resolveAuth(input.auth, input.platform, stored?.auth);
  const live = !context.demo;
  // Demo: the provider's own sample panel answers, or a plausible one of the platform for a new address.
  const own = existing && existing.platform === input.platform;
  const probeId = own ? existing.id : `probe-${randomUUID()}`;
  if (context.demo && !own) context.demo.register(probeId, templateFor(input.platform, input.baseUrl));
  const probe: UpstreamRecord = {
    id: probeId, name: input.name, platform: input.platform, baseUrl: input.baseUrl, website: input.website, icon: existing?.icon ?? null, iconCheckedAt: existing?.iconCheckedAt ?? null,
    routes: existing?.routes ?? [], routeTests: existing?.routeTests ?? [], preferredRoute: existing?.preferredRoute ?? null,
    errorLogRead: existing?.errorLogRead ?? false, auth: authSummary(auth), funding: input.funding, notes: '',
    createdAt: new Date().toISOString(), lastSync: { status: 'never', at: null, message: null, dataFrom: null },
    // Live: always tried. Demo: the sample panels refuse the password "wrong", and keep refusing a stored sign-in they refused.
    credentialsRejected: live ? false : existing ? existing.credentialsRejected && !secretGiven(input.auth) : input.auth.method === 'password' && input.auth.password === 'wrong',
  };
  const adapter = adapters[input.platform];
  try {
    const payloads = await transport.readAll({ record: probe, auth: live ? withoutSession(auth) : auth }, adapter, Date.now());
    const sync = adapter.normalize(payloads, probe.id);
    if (live && existing && stored && existing.credentialsRejected) await markRefused(context, existing.id, stored.sealed, false);
    const status = input.platform === 'newapi' ? payloads.status : undefined;
    const display = status ? newApiDisplay(status) : undefined;
    const fallbackVersion = context.demo ? (input.platform === 'sub2api' ? 'v0.2.26' : input.platform === 'oneapi' ? 'v0.6.10' : undefined) : undefined;
    return {
      ok: true, message: 'Signed in and read the account.',
      platformVersion: sync.platformVersion ?? fallbackVersion,
      account: auth.method === 'password' ? auth.login : auth.method === 'access_token' && auth.userId ? `User #${auth.userId}` : 'Access token holder',
      balanceRaw: sync.balanceRaw ?? undefined,
      groupsVisible: sync.groups.length,
      ...(display ? { display: { unit: display.unit, unitsPerRawUnit: display.unit === 'CNY' ? display.cnyPerRawUnit : 1 } } : {}),
      topUpHint: status ? newApiTopUpHint(status) : undefined,
    };
  } catch (error) {
    const refused = error instanceof TransportError && error.code === 'AUTH_REJECTED';
    if (live && existing && stored && refused && !existing.credentialsRejected) await markRefused(context, existing.id, stored.sealed, true);
    // A provider's refusal is an answer here (ok: false), never this request's own 401 or 403.
    if (!live) return { ok: false, message: error instanceof Error ? error.message : 'The panel could not be reached.' };
    return { ok: false, message: error instanceof TransportError || error instanceof UpstreamsError ? error.message : 'The panel answered, but its reply could not be read.' };
  } finally {
    if (context.demo && !own) context.demo.forget(probeId);
  }
}
