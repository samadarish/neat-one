import type { Platform } from '@kineticrouter/portal-contract/upstreams';
import { Sub2ApiClient, Sub2ApiError, type LoginResult, type TokenBundle } from '@kineticrouter/sub2api-client';
import { finite, list, newApiErrorKey, newApiRowKey, providerErrorText, record, text, type PlatformAdapter } from '@kineticrouter/upstream-client';
import { endCode } from './browser-session.js';
import { cloudflareMessage, cloudflareReply, fromCloudflare } from './cloudflare.js';
import { KeyedLock } from './context.js';
import { UpstreamsError, changeErrors } from './errors.js';
import { WireError, scrub, type HttpMethod, type KeyedReply, type KeyedRequest, type PanelWire } from './ops.js';
import { fromPanel, inFrontOfPanel, panelReason } from './panel-session.js';
import { SafeFetchError, type SafeFetch, type SafeFetchCallOptions } from './safe-fetch.js';
import { keyAddressRefused } from './secrets.js';
import type { StoredAuth } from './store.js';
import { TransportError, type PanelRelay, type ReadOptions, type SessionHandle, type TransportTarget, type UpstreamTransport } from './transport.js';
import { RELAY_TOKEN } from './relay.js';

/**
 * Live reads of provider panels through the guarded fetch. The replies are
 * returned under the adapter's endpoint keys, in the shapes the fixtures use
 * (paged logs merged into one envelope), so the adapters read them as they
 * read the demo's sample panels.
 *
 * - Sub2API: Sub2ApiClient over the guarded fetch. A sign-in with the email
 *   and password gives a token bundle, kept sealed with the password
 *   (`saveAuth`) and reused by the next sync; when it expires it is renewed,
 *   and the password is used again only when renewing is refused. When
 *   `settings/public` shows a captcha, or the account asks for a two-step
 *   code, the dashboard cannot sign in by itself and says so plainly.
 * - Sub2API with a sign-in handed over from the browser (Connect): the
 *   tokens come from the target's session handle (browser-session.ts), which
 *   renews them on 401 TOKEN_EXPIRED and ends the sign-in on any other
 *   refusal. No password and no sign-out, ever.
 * - New API: `Authorization: Bearer <token>`, with `New-Api-User: <id>` when
 *   a user ID is saved (a personal access token, nap_…, needs none). The
 *   panel's own codes for an expired, retired or under-scoped token become
 *   plain words saying which token to create. One API: the token in
 *   `Authorization`. Replies are `{ success, message, data }`. Only the
 *   identity endpoint (`/api/user/self`, read first) speaks for the token
 *   as a whole: a refusal elsewhere means that endpoint is closed to this
 *   account (New API refuses `/api/pricing` with 403 while the panel hides
 *   its price list), not that the token stopped working.
 * - A Cloudflare challenge in front of a panel is named as such, never taken
 *   for a refused token (cloudflare.ts).
 * - Logs are read newest first and stop at 8 days back, at what is already
 *   stored (`since`), or at a page cap: New API 100 a page, One API 10,
 *   Sub2API 500 (its limit is 1,000).
 * - One request at a time per provider, at most 4 providers at once in the
 *   whole process; a read that hears 429 waits and tries again, twice.
 * - Failures leave as TransportErrors in the dashboard's own words: a
 *   provider's 401 or 403 is never a Sub2ApiError, so it can never sign the
 *   administrator out.
 * - After a refused sign-in nothing signs in by itself again (the record's
 *   `credentialsRejected`): an administrator saves a new secret, or presses
 *   Test connection, which always signs in.
 * - A target without `saveAuth` (Test connection) may keep nothing, so a
 *   Sub2API session it opened is signed out when the read ends.
 */

const DAY = 86_400_000;
/** Logs are read this far back at most. */
export const READ_DAYS = 8;
/** One request, reply included. */
const REQUEST_TIMEOUT_MS = 15_000;
/** A whole read of one panel. */
const READ_TIMEOUT_MS = 150_000;
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
/** Waits before the two retries after a 429. A Retry-After the panel sends is used instead, up to 30 s. */
const BACKOFF_MS = [2_000, 6_000] as const;
const MAX_BACKOFF_MS = 30_000;
/** A stored Sub2API access token this close to expiring is renewed before use. */
const EXPIRY_MARGIN_MS = 60_000;
const PROVIDERS_AT_ONCE = 4;

/** How each paged log is read: rows a page asks for, most pages read, and the page parameter. */
export const PAGING = {
  sub2api: { usage: { size: 500, pages: 20 }, errors: { size: 100, pages: 10 } },
  newapi: { logs: { size: 100, pages: 50 }, errors: { size: 100, pages: 10 } },
  oneapi: { logs: { size: 10, pages: 100 } },
} as const;

const PLATFORM_NAMES: Record<Platform, string> = { sub2api: 'Sub2API', newapi: 'New API', oneapi: 'One API' };

// ---------------------------------------------------------------- Sign-ins

/** A Sub2API panel's sign-in tokens, sealed with the password so a sync reuses them instead of signing in again. */
export type PanelSession = TokenBundle;
type PasswordAuth = Extract<StoredAuth, { method: 'password' }>;
type SessionAuth = PasswordAuth & { session?: PanelSession };

/** The Sub2API session kept with a sign-in, when there is a usable one. */
export function sessionOf(auth: StoredAuth): PanelSession | undefined {
  if (auth.method !== 'password') return undefined;
  const session = (auth as SessionAuth).session;
  return session && typeof session.accessToken === 'string' && typeof session.refreshToken === 'string' && Number.isFinite(session.expiresAt) ? session : undefined;
}

/** The sign-in with this session kept beside the password (or none). */
export function withSession(auth: StoredAuth, session: PanelSession | undefined): StoredAuth {
  if (auth.method !== 'password') return auth;
  const { session: _previous, ...rest } = auth as SessionAuth;
  const next: SessionAuth = session ? { ...rest, session } : rest;
  return next;
}

/** The sign-in without any kept session: what Test connection sends, so it shows whether the secret itself works. */
export const withoutSession = (auth: StoredAuth): StoredAuth => withSession(auth, undefined);

const REJECTED_PASSWORD = 'Sign-in rejected: check the sign-in name and password.';
const REJECTED_TOKEN = 'Access token rejected: it may have expired or lack the needed scopes.';
const REJECTED_SESSION = 'The panel refused the sign-in handed over from the browser.';
/** New API's own codes for a personal or legacy access token it refuses (v1.0 rc.41 and later), in words that say what to do. */
const TOKEN_REFUSALS: Record<string, string> = {
  ACCESS_TOKEN_EXPIRED: 'The access token has expired. Create a new one on the panel’s Security page (choose a long expiry, or none) and paste it here.',
  ACCESS_TOKEN_SCOPE_DENIED: 'The access token lacks a permission the dashboard needs. Create one on the panel’s Security page with profile:read and usage:read, plus api_key:read, api_key:write and api_key:reveal for set-ups (Use in my groups), price tests and model speed tests, and paste it here.',
  ACCESS_TOKEN_LEGACY_RETIRED: 'The panel has retired old access tokens. Create a personal access token (it starts with nap_) on the panel’s Security page with profile:read and usage:read (plus api_key:read, api_key:write and api_key:reveal for set-ups and tests), and paste it here. It needs no user ID.',
};
/** What to do instead when the panel's sign-in needs a person: Connect (browser-session.ts). */
const USE_CONNECT = 'Choose Sign in through your browser for this provider (Edit → Sign-in), then press Connect.';
const TWO_STEP = `This account asks for a two-step code at sign-in, which the dashboard cannot enter. ${USE_CONNECT}`;
const PRICES_HIDDEN = 'The panel hides its price list (/api/pricing) from customers, so the dashboard cannot read its prices. The access token itself works.';
const LIMITED = 'The panel is limiting requests. The next sync tries again.';
/** Messages from New API and One API that mean the token or the account was refused. */
const AUTH_FAILURE = /access.?token|未登录|未提供|无权|权限|封禁|禁用|new-api-user|unauthori[sz]ed|forbidden|not logged in|login required|invalid token|token (?:is )?invalid|expired|scope/i;

function stoppedMessage(auth: StoredAuth): string {
  return `The panel refused this sign-in before, so the dashboard does not sign in again by itself. Enter the ${auth.method === 'password' ? 'password' : 'access token'} again, or press Test connection.`;
}

/** The plain words for New API's code in a refusal of a token, from the reply's `code` (or a message that names one), else undefined. */
export function tokenRefusal(body: string): string | undefined {
  let code = '';
  try { code = text(record(JSON.parse(body)).code); } catch { /* Not JSON: the words may still name the code. */ }
  if (code in TOKEN_REFUSALS) return TOKEN_REFUSALS[code];
  const named = Object.keys(TOKEN_REFUSALS).find(name => body.includes(name));
  return named ? TOKEN_REFUSALS[named] : undefined;
}

// ---------------------------------------------------------------- Failures

/** A TransportError that remembers the HTTP status behind it, and the panel's own code (`reason`), when there were any. */
class PanelError extends TransportError {
  constructor(code: TransportError['code'], message: string, readonly status?: number, readonly reason?: string) { super(code, message); }
}

function fromSafeFetch(error: SafeFetchError): PanelError {
  switch (error.failure) {
    case 'TIMEOUT': return new PanelError('TIMEOUT', `The panel took too long to answer (${error.message.toLowerCase()}).`);
    case 'ADDRESS_REFUSED': case 'UNREACHABLE': return new PanelError('UNREACHABLE', error.message);
    default: return new PanelError('UNEXPECTED_REPLY', error.message);
  }
}

/** Any failure from Sub2ApiClient as a PanelError. `failure`: what the guarded fetch threw during that call, which the client hides. `browser`: the read uses a sign-in from the browser. */
function fromSub2Api(error: unknown, failure: unknown, browser = false): PanelError {
  if (error instanceof PanelError) return error;
  if (failure instanceof PanelError) return failure;
  if (failure instanceof SafeFetchError) return fromSafeFetch(failure);
  if (error instanceof SafeFetchError) return fromSafeFetch(error);
  if (error instanceof Sub2ApiError) {
    const { status, code } = error;
    if (code === 'UPSTREAM_TIMEOUT') return new PanelError('TIMEOUT', 'The panel took too long to answer.');
    if (code === 'UPSTREAM_UNAVAILABLE') return new PanelError('UNREACHABLE', 'The panel did not answer. Check the address and try again.');
    if (code === 'UPSTREAM_INVALID_RESPONSE') return new PanelError('UNEXPECTED_REPLY', 'The panel answered with something other than data. Check the address, and that this is a Sub2API panel.', status);
    if (code === 'UPSTREAM_RESPONSE_TOO_LARGE') return new PanelError('UNEXPECTED_REPLY', 'The panel’s reply was too large to read.', status);
    if (code === 'INVALID_AUTH_RESPONSE') return new PanelError('UNEXPECTED_REPLY', 'The panel’s sign-in reply could not be read.', status);
    if (status === 401 || status === 403) {
      // A browser sign-in is ended only by the panel's own refusal; a firewall's page in front of it leaves the sign-in as it is.
      if (browser && !fromPanel(error)) return new PanelError('UNEXPECTED_REPLY', inFrontOfPanel(status), status);
      return new PanelError('AUTH_REJECTED', browser ? REJECTED_SESSION : REJECTED_PASSWORD, status, panelReason(error));
    }
    if (status === 429) return new PanelError('UNEXPECTED_REPLY', LIMITED, status);
    return new PanelError('UNEXPECTED_REPLY', `The panel answered with HTTP ${status}.`, status);
  }
  if (error instanceof UpstreamsError) return new PanelError('UNEXPECTED_REPLY', error.message);
  return new PanelError('UNEXPECTED_REPLY', 'The panel’s reply could not be read.');
}

/** A third-party message, shortened and on one line, to quote in the dashboard's own sentence. */
function quoted(message: string): string {
  const line = providerErrorText(message).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `“${line.length > 160 ? `${line.slice(0, 159)}…` : line}”`;
}

const networkFailure = (error: unknown) => error instanceof TransportError && (error.code === 'UNREACHABLE' || error.code === 'TIMEOUT');

// ---------------------------------------------------------------- Paging

/** The time of a log row in ms (Sub2API: ISO text; New API and One API: Unix seconds). */
function rowTime(platform: Platform, row: unknown): number {
  const value = record(row).created_at;
  if (platform === 'sub2api') return typeof value === 'string' ? Date.parse(value) : NaN;
  const seconds = finite(value);
  return seconds === undefined ? NaN : seconds * 1000;
}

function sinceTime(value: string | number | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : -Infinity;
  if (typeof value === 'string') { const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : -Infinity; }
  return -Infinity;
}

function withQuery(path: string, params: Record<string, string | number>): string {
  const mark = path.indexOf('?');
  const search = new URLSearchParams(mark < 0 ? '' : path.slice(mark + 1));
  for (const [name, value] of Object.entries(params)) search.set(name, String(value));
  return `${mark < 0 ? path : path.slice(0, mark)}?${search}`;
}

/**
 * Rows newer than `from` (rows without a readable time are kept), each request
 * once: rows can shift between pages while new ones arrive. A New API row is
 * told by `newApiRowKey` (an error row by `newApiErrorKey`), as its `id` can
 * be its position in the reply.
 */
function keptRows(platform: Platform, rows: unknown[], from: number, errors = false): unknown[] {
  const seen = new Set<string>();
  return rows.filter(row => {
    const at = rowTime(platform, row);
    if (Number.isFinite(at) && at < from) return false;
    const id = platform !== 'newapi' ? text(record(row).id) : errors ? newApiErrorKey(record(row)) : newApiRowKey(record(row));
    if (!id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** Whether to read the next page: not past the cap, the page was full, and its oldest row is still inside the window. */
function morePages(platform: Platform, items: unknown[], from: number, pageSize: number): boolean {
  if (items.length === 0 || items.length < pageSize) return false;
  const times = items.map(row => rowTime(platform, row)).filter(Number.isFinite);
  return !(times.length && Math.min(...times) < from);
}

// ---------------------------------------------------------------- Limits

/** At most `size` tasks at once; the rest wait their turn. */
class Slots {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly size: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.size) this.active++;
    else await new Promise<void>(resolve => this.waiting.push(resolve));
    try { return await task(); }
    finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}

/** The process-wide limit: every HttpTransport without its own shares it. */
const sharedSlots = new Slots(PROVIDERS_AT_ONCE);

export type HttpTransportOptions = {
  /** Providers read at the same time by this transport alone. Left out: the process-wide limit of 4. */
  providersAtOnce?: number;
  /** Tests only: how a back-off after 429 waits. */
  wait?: (ms: number) => Promise<void>;
  /** Tests only: how long a change waits for a sync to let go of a provider. Left out: PROVIDER_LOCK_WAIT_MS. */
  lockWaitMs?: number;
};

export class HttpTransport implements UpstreamTransport {
  private readonly providers = new KeyedLock();
  private readonly slots: Slots;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly lockWaitMs: number;

  constructor(private readonly fetch: SafeFetch, options: HttpTransportOptions = {}) {
    this.slots = options.providersAtOnce ? new Slots(options.providersAtOnce) : sharedSlots;
    this.wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.lockWaitMs = options.lockWaitMs ?? PROVIDER_LOCK_WAIT_MS;
  }

  async readAll(target: TransportTarget, adapter: PlatformAdapter, now: number, options: ReadOptions = {}): Promise<Record<string, unknown>> {
    // Repeated refused sign-ins can lock the account or get this server blocked: none is tried until an administrator acts.
    if (target.record.credentialsRejected) throw new TransportError('AUTH_REJECTED', stoppedMessage(target.auth));
    return this.providers.run(target.record.id, () => this.slots.run(() => new PanelRead(target.relay?.fetch ?? this.fetch, this.wait, target, now, options).read(adapter)));
  }

  /**
   * Takes the lock of every provider a change's run touches (design 4.2):
   * the lock syncs take, because a Sub2API refresh token is single-use, so a
   * sync and a change must never renew a sign-in at the same time. Waits at
   * most `lockWaitMs` (5 s) for each; a sync that holds one longer gives 409
   * PROVIDER_BUSY before anything is sent. A waiter that gave up returns at
   * once when its turn comes. The run releases the locks when it ends.
   */
  async hold(providers: Array<{ id: string; name: string }>): Promise<PanelHold> {
    const releases: Array<() => void> = [];
    try {
      // Always in the same order, so two runs can never wait on each other.
      for (const provider of [...new Map(providers.map(item => [item.id, item])).values()].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)) {
        const release = await this.acquire(provider.id);
        if (!release) throw changeErrors.providerBusy(provider.name);
        releases.push(release);
      }
    } catch (error) {
      for (const release of releases) release();
      throw error;
    }
    let released = false;
    return { release: () => { if (released) return; released = true; for (const release of releases.reverse()) release(); } };
  }

  /** One provider's lock, or null when a sync kept it longer than `lockWaitMs`. */
  private acquire(id: string): Promise<(() => void) | null> {
    return new Promise(resolve => {
      let gaveUp = false;
      let release!: () => void;
      const held = new Promise<void>(done => { release = done; });
      const timer = setTimeout(() => { gaveUp = true; resolve(null); }, this.lockWaitMs);
      timer.unref?.();
      void this.providers.run(id, async () => {
        // Its turn came after it gave up: nothing to hold.
        if (gaveUp) return;
        clearTimeout(timer);
        resolve(release);
        await held;
      });
    });
  }

  /**
   * One provider's panel as a change's steps use it (ops.ts PanelWire), while
   * the run holds its lock (`hold`). `load` opens the stored sign-in on the
   * first request. Every request is one attempt: no resend after a 401, no
   * back-off after a 429. A refused sign-in is renewed for the next press of
   * Retry and answers PROVIDER_AUTH_REJECTED ("nothing was sent"); every
   * other failure is a WireError, never a Sub2ApiError.
   */
  wire(provider: { id: string; name: string; platform: Platform }, load: () => Promise<TransportTarget>): PanelWire {
    return new LivePanelWire(this.fetch, this.wait, provider, load);
  }
}

// ---------------------------------------------------------------- Changes on panels (Stage 3)

/** How long a change waits for a sync to let go of a provider (design 4.2). */
export const PROVIDER_LOCK_WAIT_MS = 5_000;
/** One panel request of a change, reply included (design 4.0). */
export const PANEL_WRITE_TIMEOUT_MS = 8_000;
/** One request with a key (billing check, test request), unless it says otherwise. */
export const KEYED_TIMEOUT_MS = 15_000;
const WRITE_MAX_BYTES = 2 * 1024 * 1024;
/** The longest a run's wire may be used: a test run takes about 3 minutes at most. */
const WIRE_LIFE_MS = 10 * 60_000;

/** The provider locks a change's run holds. `release` may be called more than once. */
export type PanelHold = { release(): void };

/** A Sub2ApiClient failure as a WireError: the panel's status and its word (`reason`), with its message scrubbed. */
function wireErrorOf(error: unknown): WireError {
  if (error instanceof WireError) return error;
  if (error instanceof SafeFetchError) {
    if (error.failure === 'TIMEOUT') return new WireError('timeout', null, null, 'The panel took too long to answer.');
    // Refused before connecting: nothing reached the panel.
    if (error.failure === 'ADDRESS_REFUSED') return new WireError('network', null, 'ADDRESS_REFUSED', scrub(error.message));
    // No connection was ever made (the name not found, the connection refused): nothing of the request left. Anything else may have reached the panel.
    if (error.failure === 'UNREACHABLE') return new WireError('network', null, error.notConnected ? 'NOT_SENT' : null, scrub(error.message));
    return new WireError('unreadable', null, null, scrub(error.message));
  }
  if (error instanceof PanelError) {
    // The wire's own time limit, checked before a request goes out: nothing was sent.
    if (error.code === 'TIMEOUT') return new WireError('network', null, 'NOT_SENT', scrub(error.message));
    // Cloudflare's check answered instead of the panel: the panel never saw the request.
    return new WireError('http', error.status ?? 403, 'CLOUDFLARE_CHALLENGE', scrub(error.message));
  }
  if (error instanceof Sub2ApiError) {
    if (error.code === 'UPSTREAM_TIMEOUT') return new WireError('timeout', null, null, 'The panel took too long to answer.');
    if (error.code === 'UPSTREAM_UNAVAILABLE') return new WireError('network', null, null, 'The panel did not answer, or the reply was cut off.');
    if (error.code === 'UPSTREAM_INVALID_RESPONSE' || error.code === 'UPSTREAM_RESPONSE_TOO_LARGE') return new WireError('unreadable', error.status, null, 'The panel’s reply could not be read.');
    const reason = panelReason(error) ?? null;
    if ((error.status === 401 || error.status === 403) && !fromPanel(error)) return new WireError('http', error.status, null, inFrontOfPanel(error.status));
    return new WireError('http', error.status, reason, scrub(error.message || `The panel answered with HTTP ${error.status}.`));
  }
  if (error instanceof UpstreamsError) return new WireError('unreadable', null, null, scrub(error.message));
  return new WireError('unreadable', null, null, 'The panel’s reply could not be read.');
}

/** The panel refused the stored sign-in on a change: nothing was sent, and it never becomes a 401 for the administrator. */
function authRejected(provider: string, why?: string): UpstreamsError {
  return why
    ? new UpstreamsError(502, 'PROVIDER_AUTH_REJECTED', `${provider} refused the stored sign-in, so nothing was sent. ${why}`.slice(0, 400))
    : changeErrors.providerAuthRejected(provider);
}

/** Lower-case header names and their values, as a KeyedReply carries them. */
function headersOf(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => { headers[name.toLowerCase()] = value; });
  return headers;
}

/** The live PanelWire of one provider (HttpTransport.wire). */
class LivePanelWire implements PanelWire {
  readonly upstreamId: string;
  readonly platform: Platform;
  private opened: Promise<{ target: TransportTarget; read: PanelRead; signer: Sub2ApiSigner | null }> | undefined;

  constructor(
    private readonly fetch: SafeFetch,
    private readonly wait: (ms: number) => Promise<void>,
    private readonly provider: { id: string; name: string; platform: Platform },
    private readonly load: () => Promise<TransportTarget>,
  ) {
    this.upstreamId = provider.id;
    this.platform = provider.platform;
  }

  /** The stored sign-in, opened once for the wire's life; a failure is tried again on the next request. */
  private async open() {
    this.opened ??= (async () => {
      const target = await this.load();
      const read = new PanelRead(target.relay?.fetch ?? this.fetch, this.wait, target, Date.now(), {}, { requestMs: PANEL_WRITE_TIMEOUT_MS, totalMs: WIRE_LIFE_MS });
      let signer: Sub2ApiSigner | null = null;
      if (this.platform === 'sub2api') {
        if (target.auth.method === 'password') signer = new PasswordSigner(read, target.auth);
        else if (target.auth.method === 'browser_session' && target.session) signer = new BrowserSigner(target.session);
        else if (target.auth.method === 'browser_relay' && target.relay) signer = new RelaySigner(target.relay);
      }
      return { target, read, signer };
    })();
    try { return await this.opened; } catch (error) { this.opened = undefined; throw error; }
  }

  async request(method: HttpMethod, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<unknown> {
    let opened: Awaited<ReturnType<LivePanelWire['open']>>;
    try { opened = await this.open(); } catch (error) {
      // A sign-in that cannot be opened was never used: nothing was sent.
      throw authRejected(this.provider.name, error instanceof Error ? error.message : undefined);
    }
    const { target, read, signer } = opened;
    if (target.record.credentialsRejected) throw authRejected(this.provider.name, stoppedMessage(target.auth));
    return this.platform === 'sub2api' ? this.sub2api(read, signer, method, path, body, headers) : this.tokenPanel(target, read, method, path, body, headers);
  }

  private async sub2api(read: PanelRead, signer: Sub2ApiSigner | null, method: HttpMethod, path: string, body: unknown, headers: Record<string, string>): Promise<unknown> {
    if (!signer) throw authRejected(this.provider.name, 'Sub2API panels need the email and password, or a sign-in from the browser (Connect).');
    if (!path.startsWith('/api/v1/')) throw new WireError('unreadable', null, null, `${path.slice(0, 80)} is not a Sub2API user path.`);
    let accessToken: string;
    try { accessToken = await signer.token(); } catch (error) {
      throw authRejected(this.provider.name, error instanceof TransportError ? error.message : undefined);
    }
    try {
      return await read.sub2apiAsIs(client => client.request(path.slice('/api/v1/'.length), {
        method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }, { accessToken, userUiRequest: false, timezone: 'UTC', timeoutMs: PANEL_WRITE_TIMEOUT_MS, maxResponseBytes: WRITE_MAX_BYTES }));
    } catch (error) {
      // The panel's sign-in check refused it, so its handler never ran. Renew for the next Retry; never resend now.
      if (error instanceof Sub2ApiError && error.status === 401 && fromPanel(error)) {
        const refused = new PanelError('AUTH_REJECTED', REJECTED_PASSWORD, 401, panelReason(error));
        try { await signer.refused(accessToken, refused); } catch (renewal) {
          throw authRejected(this.provider.name, renewal instanceof TransportError ? renewal.message : undefined);
        }
        throw authRejected(this.provider.name);
      }
      throw wireErrorOf(error);
    }
  }

  private async tokenPanel(target: TransportTarget, read: PanelRead, method: HttpMethod, path: string, body: unknown, headers: Record<string, string>): Promise<unknown> {
    const { auth } = target;
    if (auth.method !== 'access_token') throw authRejected(this.provider.name, `Signing in to ${PLATFORM_NAMES[this.platform]} with a password is not built. Use an access token instead.`);
    const signed: Record<string, string> = this.platform === 'newapi'
      ? { authorization: `Bearer ${auth.accessToken}`, ...(auth.userId ? { 'new-api-user': auth.userId } : {}) }
      : { authorization: auth.accessToken };
    const shown = path.split('?')[0]!;
    let response: Response;
    let replyText: string;
    try {
      response = await this.fetch(`${read.origin}${path}`, {
        method, headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers, ...signed },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }, { ...read.call(), timeoutMs: PANEL_WRITE_TIMEOUT_MS, maxBytes: WRITE_MAX_BYTES });
      replyText = await response.text();
    } catch (error) { throw wireErrorOf(error); }
    const cloudflare = cloudflareMessage(response.headers, response.status, replyText);
    if (cloudflare) throw new WireError('http', response.status, 'CLOUDFLARE_CHALLENGE', cloudflare);
    const secrets = [auth.accessToken];
    if (response.status === 401 || response.status === 403) {
      const refusal = this.platform === 'newapi' ? tokenRefusal(replyText) : undefined;
      if (refusal) throw authRejected(this.provider.name, refusal);
      if (response.status === 401) throw authRejected(this.provider.name, REJECTED_TOKEN);
      throw new WireError('http', 403, null, `The panel refused ${shown} (HTTP 403).`);
    }
    if (response.status === 429) throw new WireError('http', 429, 'RATE_LIMITED', LIMITED);
    let parsed: unknown;
    try { parsed = JSON.parse(replyText); } catch {
      throw new WireError(response.ok ? 'unreadable' : 'http', response.status, null, /^\s*</.test(replyText) ? `The panel answered ${shown} with a web page (HTTP ${response.status}).` : `The panel’s reply to ${shown} could not be read.`);
    }
    if (!response.ok) throw new WireError('http', response.status, null, scrub(`The panel answered ${shown} with HTTP ${response.status}${text(record(parsed).message) ? `: ${text(record(parsed).message)}` : '.'}`, secrets));
    const envelope = record(parsed);
    if (envelope.success === false) {
      // Its sign-in check: the handler never ran.
      const message = text(envelope.message);
      const refusal = this.platform === 'newapi' ? tokenRefusal(JSON.stringify(parsed)) : undefined;
      if (refusal) throw authRejected(this.provider.name, refusal);
      if (/access.?token|未登录|未提供|new-api-user|not logged in|login required/i.test(message)) throw authRejected(this.provider.name, REJECTED_TOKEN);
    }
    return parsed;
  }

  async withKey(input: KeyedRequest): Promise<KeyedReply> {
    let url: URL;
    try { url = new URL(input.url); } catch { throw new WireError('network', null, 'ADDRESS_REFUSED', 'That is not a valid address.'); }
    // The key goes only where it was sealed to go (secrets.ts KeyBox checks it too).
    if (!input.origins.includes(url.origin)) throw keyAddressRefused(url.origin);
    const timeoutMs = input.timeoutMs ?? KEYED_TIMEOUT_MS;
    // No first byte within `firstByteTimeoutMs`: the request is cut off, and the timeout says how long it waited.
    const cut = new AbortController();
    let firstByte = false, noFirstByte = false;
    const timer = input.firstByteTimeoutMs !== undefined && input.firstByteTimeoutMs < timeoutMs
      ? setTimeout(() => { noFirstByte = true; cut.abort(new Error('No first byte in time')); }, input.firstByteTimeoutMs)
      : undefined;
    timer?.unref?.();
    const seconds = (ms: number) => Math.max(1, Math.round(ms / 1000));
    let response: Response;
    let body: string;
    try {
      response = await this.fetch(url.href, {
        method: input.method,
        headers: {
          accept: 'application/json, text/event-stream', 'accept-language': 'en',
          ...(input.body === undefined ? {} : { 'content-type': 'application/json' }), ...input.headers,
          authorization: `Bearer ${input.key}`,
        },
        ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
        signal: cut.signal,
      }, {
        timeoutMs, maxBytes: WRITE_MAX_BYTES, ports: url.port ? [Number(url.port)] : [],
        onFirstByte: () => {
          firstByte = true;
          if (timer) clearTimeout(timer);
          input.onFirstByte?.();
        },
        ...(input.onChunk ? { onChunk: (chunk: Buffer) => input.onChunk!(chunk.toString('utf8')) } : {}),
      });
      body = await response.text();
    } catch (error) {
      if (noFirstByte) throw new WireError('timeout', null, null, `No reply within ${seconds(input.firstByteTimeoutMs!)} s.`);
      // The request's own time limit (safe-fetch's "Timed out after"), not a connection the host never accepted.
      if (error instanceof SafeFetchError && error.failure === 'TIMEOUT' && error.message.startsWith('Timed out after')) {
        throw new WireError('timeout', null, null, firstByte ? `The reply did not finish within ${seconds(timeoutMs)} s.` : `No reply within ${seconds(timeoutMs)} s.`);
      }
      throw wireErrorOf(error);
    } finally {
      if (timer) clearTimeout(timer);
    }
    let parsed: unknown = body;
    try { parsed = JSON.parse(body); } catch { /* A stream or a page: kept as text. */ }
    return { status: response.status, headers: headersOf(response), body: parsed };
  }
}

// ---------------------------------------------------------------- One read of one panel

type Paged = { size: number; pages: number };
type Envelope = Record<string, unknown>;

class PanelRead {
  private readonly platform: Platform;
  private readonly base: string;
  private readonly ports: number[];
  private readonly deadline: number;
  private readonly requestMs: number;
  private readonly logsFrom: number;
  private readonly errorsFrom: number;

  /** `limits`: one request's time and the whole read's (a change's wire lives longer than a sync's read). */
  constructor(
    private readonly fetch: SafeFetch,
    private readonly wait: (ms: number) => Promise<void>,
    private readonly target: TransportTarget,
    now: number,
    options: ReadOptions,
    limits: { requestMs?: number; totalMs?: number } = {},
  ) {
    this.deadline = Date.now() + (limits.totalMs ?? READ_TIMEOUT_MS);
    this.requestMs = limits.requestMs ?? REQUEST_TIMEOUT_MS;
    const { record: provider } = target;
    this.platform = provider.platform;
    this.base = provider.baseUrl.replace(/\/+$/, '');
    const port = new URL(provider.baseUrl).port;
    this.ports = port ? [Number(port)] : [];
    const oldest = now - READ_DAYS * DAY;
    this.logsFrom = Math.max(oldest, sinceTime(options.since?.logs));
    this.errorsFrom = Math.max(oldest, sinceTime(options.since?.errors));
  }

  /** The guarded fetch's limits for every request of this read. */
  call(): SafeFetchCallOptions {
    if (Date.now() > this.deadline) throw new PanelError('TIMEOUT', 'Reading the panel took too long. The next sync tries again.');
    return { timeoutMs: this.requestMs, maxBytes: MAX_REPLY_BYTES, ports: this.ports };
  }

  /** The panel's address without a trailing slash. */
  get origin(): string { return this.base; }

  async backOff(attempt: number, retryAfter?: string | null): Promise<boolean> {
    if (attempt >= BACKOFF_MS.length) return false;
    const asked = retryAfter ? Number(retryAfter) * 1000 : NaN;
    await this.wait(Number.isFinite(asked) && asked >= 0 ? Math.min(asked, MAX_BACKOFF_MS) : BACKOFF_MS[attempt]!);
    return true;
  }

  async read(adapter: PlatformAdapter): Promise<Record<string, unknown>> {
    if (adapter.platform !== this.platform) throw new Error(`A ${adapter.platform} adapter cannot read a ${this.platform} panel.`);
    return this.platform === 'sub2api' ? this.readSub2Api(adapter) : this.readTokenPanel(adapter);
  }

  // ------------------------------------------------------------ New API and One API

  private async readTokenPanel(adapter: PlatformAdapter): Promise<Record<string, unknown>> {
    const { auth } = this.target;
    const name = PLATFORM_NAMES[this.platform];
    if (auth.method !== 'access_token') throw new UpstreamsError(400, 'AUTH_METHOD_UNSUPPORTED', `Signing in to ${name} with a password is not built yet. Use an access token instead.`);
    const signed: Record<string, string> = this.platform === 'newapi'
      ? { authorization: `Bearer ${auth.accessToken}`, ...(auth.userId ? { 'new-api-user': auth.userId } : {}) }
      : { authorization: auth.accessToken };
    const payloads: Record<string, unknown> = {};
    for (const endpoint of adapter.endpoints) {
      // New API's status is public: it is read without the token.
      const headers = this.platform === 'newapi' && endpoint.key === 'status' ? {} : signed;
      const paging = this.platform === 'newapi'
        ? (endpoint.key === 'logs' || endpoint.key === 'errors' ? PAGING.newapi[endpoint.key] : undefined)
        : (endpoint.key === 'logs' ? PAGING.oneapi.logs : undefined);
      try {
        payloads[endpoint.key] = paging
          ? await this.tokenPages(endpoint.path, headers, paging, endpoint.key === 'errors' ? this.errorsFrom : this.logsFrom, endpoint.key === 'errors')
          : await this.tokenGet(endpoint.path, headers, endpoint.key === 'self');
      } catch (error) {
        // A log the panel keeps off (or this token may not read) is left out; a panel that stops answering is not.
        if (endpoint.optional && !networkFailure(error)) continue;
        throw error;
      }
    }
    return payloads;
  }

  /** One GET with the token. `identity`: the endpoint whose refusal means the token itself is refused. */
  private async tokenGet(path: string, headers: Record<string, string>, identity = false): Promise<Envelope> {
    const signed = 'authorization' in headers;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetch(`${this.base}${path}`, { method: 'GET', headers: { accept: 'application/json', ...headers } }, this.call());
      } catch (error) {
        if (error instanceof TransportError) throw error;
        throw error instanceof SafeFetchError ? fromSafeFetch(error) : new PanelError('UNREACHABLE', 'The panel did not answer. Check the address and try again.');
      }
      if (response.status === 429 && await this.backOff(attempt, response.headers.get('retry-after'))) continue;
      return this.envelope(response, path, signed, identity);
    }
  }

  private async envelope(response: Response, path: string, signed: boolean, identity: boolean): Promise<Envelope> {
    const shown = path.split('?')[0]!;
    const body = await response.text();
    // Cloudflare answers in place of the panel, often with a 403: it says nothing about the token.
    const cloudflare = cloudflareMessage(response.headers, response.status, body);
    if (cloudflare) throw new PanelError('UNEXPECTED_REPLY', cloudflare, response.status);
    if (response.status === 401 || response.status === 403) {
      if (signed) {
        // New API's own codes for a refused token count wherever they come; any other refusal only from the identity endpoint.
        const refusal = this.platform === 'newapi' ? tokenRefusal(body) : undefined;
        if (refusal) throw new PanelError('AUTH_REJECTED', refusal, response.status);
        if (identity) throw new PanelError('AUTH_REJECTED', REJECTED_TOKEN, response.status);
        if (this.platform === 'newapi' && shown === '/api/pricing') throw new PanelError('UNEXPECTED_REPLY', PRICES_HIDDEN, response.status);
      }
      throw new PanelError('UNEXPECTED_REPLY', `The panel refused ${shown} (HTTP ${response.status}).`, response.status);
    }
    if (response.status === 429) throw new PanelError('UNEXPECTED_REPLY', LIMITED, 429);
    if (!response.ok) throw new PanelError('UNEXPECTED_REPLY', `The panel answered ${shown} with HTTP ${response.status}.`, response.status);
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch {
      throw new PanelError('UNEXPECTED_REPLY', /^\s*</.test(body)
        ? 'The panel answered with a web page instead of data. Check the address and the platform.'
        : `The panel’s reply to ${shown} could not be read.`);
    }
    const envelope = record(parsed);
    if (typeof envelope.success !== 'boolean') throw new PanelError('UNEXPECTED_REPLY', `The panel’s reply to ${shown} is not in the ${PLATFORM_NAMES[this.platform]} format. Check the platform chosen for this provider.`);
    if (envelope.success === false) {
      const message = text(envelope.message);
      const refusal = signed && this.platform === 'newapi' ? tokenRefusal(body) : undefined;
      if (refusal) throw new PanelError('AUTH_REJECTED', refusal);
      if (signed && identity && AUTH_FAILURE.test(message)) throw new PanelError('AUTH_REJECTED', REJECTED_TOKEN);
      throw new PanelError('UNEXPECTED_REPLY', `The panel refused ${shown}${message ? `: ${quoted(message)}` : '.'}`);
    }
    return envelope;
  }

  /** New API (`p` from 1, `{ items, total }`) and One API (`p` from 0, a bare list), merged into one reply of the same shape. */
  private async tokenPages(path: string, headers: Record<string, string>, paging: Paged, from: number, errors = false): Promise<Envelope> {
    const oneApi = this.platform === 'oneapi';
    const rows: unknown[] = [];
    let bare = oneApi;
    for (let index = 0; index < paging.pages; index++) {
      const page = oneApi ? index : index + 1;
      const envelope = await this.tokenGet(withQuery(path, oneApi ? { p: page } : { p: page, page_size: paging.size }), headers);
      const data = envelope.data;
      if (Array.isArray(data)) {
        rows.push(...data);
        bare = true;
        // A New API panel old enough to answer with a bare list pages differently: its first page is all that is read.
        if (!oneApi || !morePages(this.platform, data, from, paging.size)) break;
        continue;
      }
      const meta = record(data);
      const items = list(meta.items);
      rows.push(...items);
      const pageSize = finite(meta.page_size) ?? paging.size;
      const total = finite(meta.total);
      if (total !== undefined && page * pageSize >= total) break;
      if (!morePages(this.platform, items, from, pageSize)) break;
    }
    const kept = keptRows(this.platform, rows, from, errors);
    return { success: true, message: '', data: bare ? kept : { page: 1, page_size: kept.length, total: kept.length, items: kept } };
  }

  // ------------------------------------------------------------ Sub2API

  private async readSub2Api(adapter: PlatformAdapter): Promise<Record<string, unknown>> {
    const { auth, session } = this.target;
    let signer: Sub2ApiSigner;
    if (auth.method === 'password') signer = new PasswordSigner(this, auth);
    else if (auth.method === 'browser_session' && session) signer = new BrowserSigner(session);
    else if (auth.method === 'browser_relay' && this.target.relay) signer = new RelaySigner(this.target.relay);
    else throw new UpstreamsError(400, 'AUTH_METHOD_UNSUPPORTED', 'Sub2API has no user access tokens. Sign in with the email and password, or connect from the browser.');
    const panel = new Sub2ApiPanel(this, signer);
    try {
      const payloads: Record<string, unknown> = {};
      for (const endpoint of adapter.endpoints) {
        if (!endpoint.path.startsWith('/api/v1/')) throw new Error(`${endpoint.path} is not a Sub2API user path.`);
        const path = endpoint.path.slice('/api/v1/'.length);
        try {
          if (endpoint.key === 'usage' || endpoint.key === 'errors') {
            payloads[endpoint.key] = await panel.pages(path, PAGING.sub2api[endpoint.key], endpoint.key === 'errors' ? this.errorsFrom : this.logsFrom);
          } else {
            payloads[endpoint.key] = { code: 0, message: 'success', data: await panel.get(path, endpoint.language) };
          }
        } catch (error) {
          // The model plaza answers 404 when it is off, and older panels have no personal rates: the adapter reads that envelope as "none".
          if ((endpoint.key === 'plaza' || endpoint.key === 'rates') && error instanceof PanelError && (error.status === 403 || error.status === 404)) {
            payloads[endpoint.key] = { code: error.status, message: 'Not available on this panel.' };
            continue;
          }
          // The error log answers 403 unless the provider lets users see it. A sign-in that failed stops the read, optional or not.
          if (endpoint.optional && !networkFailure(error) && !panel.signFailed) continue;
          throw error;
        }
      }
      return payloads;
    } finally {
      if (!this.keeps) await signer.close();
    }
  }

  /** Runs one Sub2ApiClient call, turning what it throws into a PanelError. */
  async sub2api<T>(run: (client: Sub2ApiClient) => Promise<T>): Promise<T> {
    let failure: unknown;
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      try {
        const response = await this.fetch(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init, this.call());
        // No status kept: Cloudflare's answer says nothing about whether the endpoint exists.
        const cloudflare = await cloudflareReply(response);
        if (cloudflare) throw new PanelError('UNEXPECTED_REPLY', cloudflare);
        return response;
      } catch (error) { failure = error; throw error; }
    };
    try { return await run(new Sub2ApiClient(`${this.base}/api/v1`, fetcher)); }
    catch (error) { throw fromSub2Api(error, failure, this.target.auth.method === 'browser_session' || this.target.auth.method === 'browser_relay'); }
  }

  /**
   * Like `sub2api`, but what failed is handed back as it is: the guarded
   * fetch's failure, Cloudflare's PanelError, or the Sub2ApiError with the
   * panel's status, code and reason. A change classifies replies by reason.
   */
  async sub2apiAsIs<T>(run: (client: Sub2ApiClient) => Promise<T>): Promise<T> {
    let failure: unknown;
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      try {
        const response = await this.fetch(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init, this.call());
        const cloudflare = await cloudflareReply(response);
        if (cloudflare) throw new PanelError('UNEXPECTED_REPLY', cloudflare, response.status);
        return response;
      } catch (error) { failure = error; throw error; }
    };
    try { return await run(new Sub2ApiClient(`${this.base}/api/v1`, fetcher)); }
    catch (error) { throw failure instanceof SafeFetchError || failure instanceof PanelError ? failure : error; }
  }

  /** Whether a renewed sign-in may be kept (not during Test connection). */
  get keeps(): boolean { return Boolean(this.target.saveAuth); }

  async keepAuth(auth: StoredAuth): Promise<void> { await this.target.saveAuth?.(auth); }
}

/** How one read of a Sub2API panel signs its requests. */
interface Sub2ApiSigner {
  /** The access token for the next request. */
  token(): Promise<string>;
  /** After a 401 for `used`: resolves to try again with a renewed token, or throws the failure to report. */
  refused(used: string, error: PanelError): Promise<void>;
  /** At the end of a read that may keep nothing (Test connection). */
  close(): Promise<void>;
}

/**
 * A sign-in handed over from the browser: tokens from the session handle,
 * renewed once on 401 TOKEN_EXPIRED (twice at most in one read); any other
 * 401 ends the sign-in, which marks the provider as needing Connect.
 */
class BrowserSigner implements Sub2ApiSigner {
  private renewals = 0;
  private readonly renewedHere = new Set<string>();

  constructor(private readonly session: SessionHandle) {}

  token(): Promise<string> { return this.session.token(); }

  async refused(used: string, error: PanelError): Promise<void> {
    const afterRenewal = this.renewedHere.has(used) || this.session.renewed(used);
    if (error.reason === 'TOKEN_EXPIRED' && !afterRenewal && this.renewals < 2) {
      this.renewals++;
      this.renewedHere.add(await this.session.renew(used));
      return;
    }
    await this.session.end(used, endCode(error.reason, afterRenewal || this.renewals >= 2));
  }

  /** Never signs out: the panel would end the very session the server keeps. */
  async close(): Promise<void> {}
}

/**
 * A sign-in kept in the owner's Chrome (relay.ts): Chrome adds it to every
 * call and renews it itself, so the token here is only a placeholder. A 401
 * the panel still sends means the sign-in is over in Chrome: the provider
 * needs Connect again.
 */
class RelaySigner implements Sub2ApiSigner {
  constructor(private readonly relay: PanelRelay) {}

  token(): Promise<string> { return Promise.resolve(RELAY_TOKEN); }

  async refused(_used: string, error: PanelError): Promise<void> { throw await this.relay.end(error.reason); }

  async close(): Promise<void> { /* Chrome keeps the sign-in. */ }
}

/** The Sub2API session of one read: the stored one while it lasts, renewed or signed in again when it does not. */
class PasswordSigner implements Sub2ApiSigner {
  private session: PanelSession | undefined;
  /** Renewed (refreshed or signed in) during this read: a second 401 is then a real refusal. */
  private renewed = false;
  /** A session this read opened, which Test connection signs out. */
  private opened = false;

  constructor(private readonly read: PanelRead, private readonly auth: PasswordAuth) {
    this.session = sessionOf(auth);
  }

  async refused(_used: string, error: PanelError): Promise<void> {
    if (this.renewed) throw error;
    await this.renew();
  }

  close(): Promise<void> { return this.signOut(); }

  async token(): Promise<string> {
    const session = this.session;
    if (session && session.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return session.accessToken;
    return this.renew();
  }

  /** A new access token: refreshed while a refresh token is kept, and a password sign-in only when there is none or it is refused. */
  private async renew(): Promise<string> {
    this.renewed = true;
    const refreshToken = this.session?.refreshToken;
    this.session = undefined;
    if (refreshToken) {
      try { return await this.keep(await this.read.sub2api(client => client.refresh(refreshToken))); }
      catch (error) {
        // Only a refused refresh falls back to the password; a panel that is down or answers nonsense stops the read.
        if (!(error instanceof PanelError) || error.status === undefined || error.status >= 500 || error.status === 429) throw error;
      }
    }
    return this.keep(await this.signIn());
  }

  private async signIn(): Promise<PanelSession> {
    let settings: Record<string, unknown> = {};
    try { settings = record(await this.read.sub2api(client => client.request('settings/public', {}, { userUiRequest: false, timezone: 'UTC', timeoutMs: 8_000 }))); }
    catch (error) {
      // An older panel may not answer it: the sign-in tells the rest. A panel behind Cloudflare's check is not tried with the password.
      if (networkFailure(error) || (error instanceof PanelError && fromCloudflare(error.message))) throw error;
    }
    const captcha = captchaOf(settings);
    if (captcha) throw new PanelError('UNEXPECTED_REPLY', `This panel asks for a captcha (${captcha}) at sign-in, so the dashboard cannot sign in to it by itself. ${USE_CONNECT}`);
    let result: LoginResult;
    try { result = await this.read.sub2api(client => client.login({ email: this.auth.login, password: this.auth.password })); }
    catch (error) {
      if (error instanceof PanelError && error.status === 403) throw new PanelError('AUTH_REJECTED', 'The panel says this account cannot sign in: it may be disabled.', 403);
      // A sign-in is never retried: the next sync tries again.
      if (error instanceof PanelError && error.status === 429) throw new PanelError('UNEXPECTED_REPLY', 'The panel is limiting sign-ins. The next sync tries again.', 429);
      throw error;
    }
    if (result.requires2fa) throw new PanelError('AUTH_REJECTED', TWO_STEP);
    return result.tokens;
  }

  private async keep(session: PanelSession): Promise<string> {
    this.session = session;
    this.opened = true;
    if (this.read.keeps) await this.read.keepAuth(withSession(this.auth, session));
    return session.accessToken;
  }

  /** Ends a session this read opened, when nothing may keep it. A failure is ignored: the session expires by itself. */
  async signOut(): Promise<void> {
    const session = this.session;
    if (!session || !this.opened) return;
    this.session = undefined;
    try { await this.read.sub2api(client => client.logout(session.refreshToken)); } catch { /* It expires by itself. */ }
  }
}

/** One read's requests as the account, signed by its signer. */
class Sub2ApiPanel {
  /** Signing in or renewing failed: the read stops there, even on an optional endpoint. */
  signFailed = false;

  constructor(private readonly read: PanelRead, private readonly signer: Sub2ApiSigner) {}

  private async signing<T>(step: () => Promise<T>): Promise<T> {
    try { return await step(); } catch (error) { this.signFailed = true; throw error; }
  }

  /**
   * One GET as this account: a 401 goes to the signer (renew and try again, or
   * fail), a 429 is retried. Returns the reply's `data`. `language`: the
   * Accept-Language instead of `en` ('' asks for no translation).
   */
  async get(path: string, language?: string): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const accessToken = await this.signing(() => this.signer.token());
      try {
        return await this.read.sub2api(client => client.request(path, {}, { accessToken, userUiRequest: false, timezone: 'UTC', timeoutMs: REQUEST_TIMEOUT_MS, maxResponseBytes: MAX_REPLY_BYTES, ...(language !== undefined ? { language } : {}) }));
      } catch (error) {
        if (error instanceof PanelError && error.code === 'AUTH_REJECTED' && error.status === 401) { await this.signing(() => this.signer.refused(accessToken, error)); continue; }
        if (error instanceof PanelError && error.status === 429 && await this.read.backOff(attempt)) continue;
        throw error;
      }
    }
  }

  /** A paged list (`page` from 1, `{ items, pages }`), newest first, merged into one reply of the same shape. */
  async pages(path: string, paging: Paged, from: number): Promise<Envelope> {
    const rows: unknown[] = [];
    for (let page = 1; page <= paging.pages; page++) {
      const data = await this.get(withQuery(path, { page, page_size: paging.size }));
      const meta = record(data);
      const items = Array.isArray(data) ? data : list(meta.items);
      rows.push(...items);
      const pages = finite(meta.pages);
      if (Array.isArray(data) || (pages !== undefined && page >= pages)) break;
      if (!morePages('sub2api', items, from, finite(meta.page_size) ?? paging.size)) break;
    }
    const kept = keptRows('sub2api', rows, from);
    return { code: 0, message: 'success', data: { items: kept, total: kept.length, page: 1, page_size: kept.length, pages: 1 } };
  }
}

/** The captcha a Sub2API panel asks for at sign-in, from `settings/public`, or undefined. */
function captchaOf(settings: Record<string, unknown>): string | undefined {
  if (settings.turnstile_enabled === true) return 'Turnstile';
  if (settings.tencent_captcha_enabled === true) return 'Tencent';
  if (settings.aliyun_captcha_enabled === true) return 'Aliyun';
  const other = Object.keys(settings).find(key => /captcha/i.test(key) && /enabled/i.test(key) && settings[key] === true);
  return other ? other.replace(/_?enabled_?/i, '').replace(/_/g, ' ') : undefined;
}
