import type { TokenBundle } from '@kineticrouter/sub2api-client';
import { originOf } from '@kineticrouter/upstream-client';
import { KeyedLock, type UpstreamContext } from './context.js';
import { UpstreamsError } from './errors.js';
import { PanelSessionError, refusalFor, refusalOf, type PanelSessionClient, type SessionRefusal } from './panel-session.js';
import { providerMissing, type BrowserSessionAuth, type BrowserSessionSummary, type UpstreamRecord } from './store.js';
import { TransportError, type SessionHandle } from './transport.js';

/**
 * Sub2API sign-ins handed over from the browser (Connect, connect.ts), kept
 * alive by the server:
 *
 * - The server keeps its own token pair, sealed (secrets.ts). An access
 *   token is renewed when it expires within 10 minutes (half its life, for
 *   panels that hand out short ones) or when the panel answers 401
 *   TOKEN_EXPIRED.
 * - One renewal at a time per provider: each starts by reading the stored
 *   pair again, so reads that wait behind one use its new pair instead of
 *   renewing again with a refresh token the panel has used up.
 * - The new pair is stored before anything uses it. The panel used the old
 *   refresh token up, so the new pair is the only one left: a failed write is
 *   tried again (SAVE_RETRY_MS). Only when every try fails is the sign-in
 *   lost, and the provider says so and asks for Connect again.
 * - When the panel ends the sign-in (401 REFRESH_TOKEN_INVALID,
 *   SESSION_BINDING_MISMATCH, TOKEN_REVOKED, a 401 right after a renewal, …)
 *   the stored pair is dropped and the provider shows `needs_connect` with
 *   the reason in plain words. Nothing calls the panel again until the owner
 *   connects again.
 * - Never a password sign-in, never a sign-out: /auth/logout would end the
 *   very session the server keeps.
 */

/** An access token closer than this to expiring is renewed before use. */
export const RENEW_BEFORE_MS = 10 * 60_000;
/** Waits before storing a pair the panel just issued again, after a failed write (a storage blip must not lose it). */
export const SAVE_RETRY_MS: readonly number[] = [100, 500, 1_500];
/**
 * A Connect capture's time on the server, the panel calls and the writes
 * together: the extension stops waiting after 25 s (and Chrome stops an
 * extension's fetch after 30 s), so the answer must come before that.
 */
export const CAPTURE_BUDGET_MS = 20_000;
/** A panel call is not started with less time than this left. */
const MIN_CALL_MS = 1_000;

export const NOT_CONNECTED = 'Not connected yet. Press Connect, then sign in to the panel in Chrome or Brave.';
export const ADDRESS_CHANGED = 'The panel address changed, so its sign-in was dropped. Press Connect to sign in again.';
export const NOT_SUB2API_CONNECT = 'Connect from the browser is for Sub2API panels. Use an access token for New API and One API.';

/** Why the panel ended a sign-in the server kept, for the provider's page and Needs attention. */
export const SESSION_ENDED: Record<SessionRefusal | 'after_refresh' | 'save_failed', string> = {
  binding: 'The panel ended this sign-in: this provider ties each sign-in to one browser (session binding), so a sign-in handed over from the browser cannot work there. Ask the provider to turn session binding off for your account, or sign in with the email and password if the panel has no captcha.',
  revoked: 'The panel ended this sign-in: the password was changed, or the account was signed out everywhere. Press Connect to sign in again.',
  expired: 'The panel ended this sign-in: it expired, or was signed out. Press Connect to sign in again.',
  token_expired: 'The panel ended this sign-in: it expired. Press Connect to sign in again.',
  disabled: 'The panel says this account is disabled. Check it on the panel, then press Connect.',
  backend: 'The panel now lets only its own admins sign in (backend mode), which ended this sign-in.',
  refused: 'The panel no longer accepts this sign-in. Press Connect to sign in again.',
  after_refresh: 'The panel refused the sign-in right after renewing it. Press Connect to sign in again.',
  save_failed: 'The renewed sign-in could not be saved, so it was lost. Press Connect to sign in again.',
};

/**
 * Why the panel refused a sign-in handed to Connect, for the extension and the
 * Connect dialog to show. The ticket is used up by then, so trying again
 * starts from the dashboard's Connect button.
 */
const CAPTURE_REFUSED: Record<SessionRefusal, string> = {
  binding: 'The panel ended this sign-in: this provider ties each sign-in to one browser (session binding), so it cannot be handed over. Ask the provider to turn session binding off for your account, or sign in with the email and password if the panel has no captcha.',
  revoked: 'The panel says this sign-in was ended: the password was changed, or the account was signed out everywhere. Sign in on the panel again, then press Connect again in the dashboard.',
  expired: 'The panel would not renew this sign-in: it expired, or the panel’s own tab renewed it first. Sign in on the panel again, then press Connect again in the dashboard.',
  token_expired: 'The panel says this sign-in expired. Sign in on the panel again, then press Connect again in the dashboard.',
  disabled: 'The panel says this account is disabled.',
  backend: 'The panel lets only its own admins sign in now (backend mode).',
  refused: 'The panel did not accept this sign-in. Sign in on the panel again, then press Connect again in the dashboard.',
};

/** Connect's tickets serve one capture: after a failure, the next try starts from the dashboard. */
const TRY_AGAIN = 'Press Connect again in the dashboard to try again.';

/** The view of a working browser sign-in. */
export function connectedSummary(account: string, connectedAt: string): BrowserSessionSummary {
  return { method: 'browser_session', account, connectedAt, state: 'connected', reason: null };
}

/**
 * The view of a provider that needs Connect: `account`, the account it was
 * last known by; `connectedAt`, when its last sign-in was handed over (kept
 * when the panel ends that sign-in, so the page says "Sign in again"), or null
 * when it was never connected.
 */
export function needsConnect(reason: string, account: string | null = null, connectedAt: string | null = null): BrowserSessionSummary {
  return { method: 'browser_session', account, connectedAt, state: 'needs_connect', reason };
}

/** The account a provider was last known by: its saved email or login, or the account last connected. */
export function knownAccount(record: Pick<UpstreamRecord, 'auth'> | undefined): string | null {
  if (!record) return null;
  if (record.auth.method === 'password') return record.auth.login;
  if (record.auth.method === 'browser_session') return record.auth.account;
  return null;
}

/** The stored pair as one read holds it: sealed as stored, opened, and the panel origin it is bound to. */
type Loaded = { sealed: string; bundle: BrowserSessionAuth; origin: string };

type SessionContext = Pick<UpstreamContext, 'store' | 'credentials' | 'edit'>;

/** The refusals that keep their own reason after a renewal; any other refusal then reads as "refused right after renewing it". */
const SPECIFIC: ReadonlySet<SessionRefusal> = new Set(['binding', 'revoked', 'disabled', 'backend']);

/** The code a refused sign-in ends with (SessionHandle `end`): the panel's own reason, or AFTER_REFRESH for a plain refusal right after a renewal. */
export function endCode(reason: string | undefined, afterRenewal: boolean): string | undefined {
  return afterRenewal && !SPECIFIC.has(refusalFor(reason)) ? 'AFTER_REFRESH' : reason;
}

const notFound = (error: unknown) => error instanceof UpstreamsError && error.code === 'UPSTREAM_NOT_FOUND';

function captureFailure(error: unknown): UpstreamsError {
  if (error instanceof UpstreamsError) return error;
  const refusal = refusalOf(error);
  if (refusal) return new UpstreamsError(409, 'CONNECT_REFUSED', CAPTURE_REFUSED[refusal]);
  if (error instanceof TransportError) return new UpstreamsError(502, 'CONNECT_PANEL_FAILED', `${error.message.trim().replace(/[^.!?]$/, '$&.')} ${TRY_AGAIN}`);
  return new UpstreamsError(502, 'CONNECT_PANEL_FAILED', `The panel’s reply could not be read. ${TRY_AGAIN}`);
}

export class BrowserSessions {
  private readonly locks = new KeyedLock();

  constructor(
    private readonly context: SessionContext,
    private readonly client: PanelSessionClient,
    private readonly now: () => number = Date.now,
    /** How a retry of a failed write waits (tests pass one that does not). */
    private readonly wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
  ) {}

  /**
   * Runs a write of a pair the panel has just issued, and runs it again after
   * a failure (SAVE_RETRY_MS), unless `final` says it cannot succeed or the
   * wait would pass `deadline` (a Date.now time). Each try reads the stored
   * state again, so a write that took effect although it reported a failure
   * is not made twice.
   */
  private async storing<T>(write: () => Promise<T>, final: (error: unknown) => boolean, deadline = Infinity): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await write(); }
      catch (error) {
        const wait = SAVE_RETRY_MS[attempt];
        if (final(error) || wait === undefined || Date.now() + wait > deadline) throw error;
        await this.wait(wait);
      }
    }
  }

  /** Whether an access token may still be used without renewing it first. */
  private fresh(bundle: BrowserSessionAuth): boolean {
    const issued = typeof bundle.renewedAt === 'number' && Number.isFinite(bundle.renewedAt) ? bundle.renewedAt : bundle.accessExpiresAt - 86_400_000;
    const margin = Math.min(RENEW_BEFORE_MS, Math.max(0, (bundle.accessExpiresAt - issued) / 2));
    return bundle.accessExpiresAt - this.now() > margin;
  }

  /** The handle one read of a provider uses (transport.ts `SessionHandle`). */
  handle(record: Pick<UpstreamRecord, 'id'>): SessionHandle {
    const id = record.id;
    let current: Loaded | undefined;
    /** Access tokens this handle renewed into. */
    const renewals = new Set<string>();
    const take = (next: { loaded: Loaded; renewed: boolean }) => {
      current = next.loaded;
      if (next.renewed) renewals.add(next.loaded.bundle.accessToken);
      return next.loaded.bundle.accessToken;
    };
    return {
      token: async () => current && this.fresh(current.bundle) ? current.bundle.accessToken : take(await this.current(id)),
      renew: async used => take(await this.renewFrom(id, used)),
      renewed: token => renewals.has(token),
      end: async (_used, code) => {
        const reason = code === 'AFTER_REFRESH' ? SESSION_ENDED.after_refresh : SESSION_ENDED[refusalFor(code)];
        throw await this.locks.run(id, () => this.endLocked(id, current, reason));
      },
    };
  }

  /**
   * Runs one call as the provider's browser sign-in: renewed once on 401
   * TOKEN_EXPIRED; any other refusal ends the sign-in (SESSION_ENDED).
   */
  async run<T>(handle: SessionHandle, call: (accessToken: string) => Promise<T>): Promise<T> {
    let token = await handle.token();
    let renewedHere = false;
    for (;;) {
      try { return await call(token); }
      catch (error) {
        const refusal = refusalOf(error);
        if (!refusal) throw error;
        const afterRenewal = renewedHere || handle.renewed(token);
        if (refusal === 'token_expired' && !afterRenewal) { renewedHere = true; token = await handle.renew(token); continue; }
        return handle.end(token, endCode((error as PanelSessionError).reason, afterRenewal));
      }
    }
  }

  /** Test connection: whose sign-in this is, renewed first when needed. Never signs out. */
  async check(record: Pick<UpstreamRecord, 'id' | 'baseUrl'>): Promise<string> {
    const origin = originOf(record.baseUrl);
    return (await this.run(this.handle(record), token => this.client.me(origin, token))).account;
  }

  /** The stored pair, renewed first when it expires soon. */
  private current(id: string): Promise<{ loaded: Loaded; renewed: boolean }> {
    return this.locks.run(id, async () => {
      const loaded = await this.load(id);
      return this.fresh(loaded.bundle) ? { loaded, renewed: false } : { loaded: await this.refresh(id, loaded), renewed: true };
    });
  }

  /** After a 401 TOKEN_EXPIRED for `used`: a newer stored pair if another read renewed meanwhile, else a renewal. */
  private renewFrom(id: string, used: string): Promise<{ loaded: Loaded; renewed: boolean }> {
    return this.locks.run(id, async () => {
      const loaded = await this.load(id);
      if (loaded.bundle.accessToken !== used && this.fresh(loaded.bundle)) return { loaded, renewed: false };
      return { loaded: await this.refresh(id, loaded), renewed: true };
    });
  }

  /** The provider's stored pair, read again. A provider without a working one needs Connect: nothing calls its panel. */
  private async load(id: string): Promise<Loaded> {
    const record = await this.context.store.getProvider(id);
    if (!record) throw providerMissing();
    if (record.auth.method !== 'browser_session') throw new TransportError('AUTH_REJECTED', 'This provider no longer uses a sign-in from the browser.');
    if (record.auth.state !== 'connected') throw new TransportError('AUTH_REJECTED', record.auth.reason ?? NOT_CONNECTED);
    const sealed = await this.context.store.readCredentials(id);
    if (!sealed) throw new TransportError('AUTH_REJECTED', NOT_CONNECTED);
    const origin = originOf(record.baseUrl);
    const bundle = this.context.credentials.open(sealed, { providerId: id, origin });
    if (bundle.method !== 'browser_session') throw new TransportError('AUTH_REJECTED', NOT_CONNECTED);
    return { sealed, bundle, origin };
  }

  /** Renews the pair (under the provider's lock), and stores the new one before it is used. */
  private async refresh(id: string, loaded: Loaded): Promise<Loaded> {
    let tokens: TokenBundle;
    try { tokens = await this.client.refresh(loaded.origin, loaded.bundle.refreshToken); }
    catch (error) {
      const refusal = refusalOf(error);
      if (refusal) throw await this.endLocked(id, loaded, SESSION_ENDED[refusal === 'token_expired' ? 'expired' : refusal]);
      // Down, limiting or unreadable: the stored pair is kept, and the next read tries again.
      throw error;
    }
    const next: BrowserSessionAuth = { ...loaded.bundle, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, accessExpiresAt: tokens.expiresAt, renewedAt: this.now() };
    let saved: Loaded | undefined;
    try { saved = await this.storing(() => this.replace(id, loaded, next), notFound); }
    catch (error) {
      if (notFound(error)) throw error;
      // The panel has used the old refresh token up and the new pair could not be kept, however often it was tried: this sign-in is gone.
      throw await this.endLocked(id, loaded, SESSION_ENDED.save_failed);
    }
    // A new Connect, or a change of address or method, replaced the stored sign-in meanwhile: that one counts.
    return saved ?? this.load(id);
  }

  /** Stores `next` in place of `loaded`, if the stored sign-in is still that session. Undefined when it is not. */
  private async replace(id: string, loaded: Loaded, next: BrowserSessionAuth): Promise<Loaded | undefined> {
    let sealed: string | undefined;
    await this.context.edit(id, async current => {
      if (await this.same(id, current, loaded)) sealed = this.context.credentials.seal({ providerId: id, origin: loaded.origin, auth: next });
    }, () => sealed);
    return sealed ? { sealed, bundle: next, origin: loaded.origin } : undefined;
  }

  /** Whether the provider still keeps the session `loaded` was read from (sealed again with the same tokens counts). */
  private async same(id: string, current: UpstreamRecord, loaded: Loaded): Promise<boolean> {
    if (current.auth.method !== 'browser_session' || current.auth.state !== 'connected' || originOf(current.baseUrl) !== loaded.origin) return false;
    const stored = await this.context.store.readCredentials(id);
    if (!stored) return false;
    if (stored === loaded.sealed) return true;
    try {
      const opened = this.context.credentials.open(stored, { providerId: id, origin: loaded.origin });
      return opened.method === 'browser_session' && opened.refreshToken === loaded.bundle.refreshToken;
    } catch { return false; }
  }

  /**
   * The panel ended the session `loaded` (under the provider's lock): drops
   * the stored pair and marks the provider as needing Connect, with why.
   * Only while that session is still the stored one: a newer Connect stays.
   * Returns the error the read reports.
   */
  private async endLocked(id: string, loaded: Loaded | undefined, reason: string): Promise<TransportError> {
    let drop = false;
    try {
      await this.context.edit(id, async current => {
        if (current.auth.method !== 'browser_session' || (loaded && !await this.same(id, current, loaded))) return;
        current.auth = needsConnect(reason, current.auth.account, current.auth.connectedAt);
        current.credentialsRejected = false;
        drop = true;
      }, () => drop ? null : undefined);
    } catch { /* Removed meanwhile, or the storage is down: the next read finds out again. */ }
    return new TransportError('AUTH_REJECTED', reason);
  }

  /**
   * Connect: takes over a sign-in the owner made in the browser, for a
   * Sub2API provider at `origin`. Asks the panel whose it is (renewing first
   * when its access token already expired), renews it at once so the server
   * owns a pair the browser never saw, and stores that pair, sealed, before
   * anything uses it. Returns the account. Failures are UpstreamsErrors in
   * plain words, for the extension to show.
   */
  async adopt(id: string, origin: string, captured: { accessToken: string; refreshToken: string }): Promise<string> {
    // Waiting for the provider's lock counts too: the whole capture answers within CAPTURE_BUDGET_MS.
    const deadline = Date.now() + CAPTURE_BUDGET_MS;
    /** The time a panel call may take: what is left of the budget. */
    const left = () => {
      const ms = deadline - Date.now();
      if (ms < MIN_CALL_MS) throw new PanelSessionError('TIMEOUT', 'The panel took too long to answer.');
      return ms;
    };
    return this.locks.run(id, async () => {
      const record = await this.context.store.getProvider(id);
      if (!record) throw providerMissing();
      if (record.platform !== 'sub2api') throw new UpstreamsError(409, 'CONNECT_SUB2API_ONLY', NOT_SUB2API_CONNECT);
      if (originOf(record.baseUrl) !== origin) throw new UpstreamsError(409, 'CONNECT_ADDRESS_CHANGED', 'The provider’s panel address changed after Connect started. Press Connect again.');
      let account: string;
      let pair: TokenBundle | undefined;
      try { account = (await this.client.me(origin, captured.accessToken, left())).account; }
      catch (error) {
        if (refusalOf(error) !== 'token_expired') throw captureFailure(error);
        // The tab's access token already expired: renewing first gives a pair the browser never saw.
        try { pair = await this.client.refresh(origin, captured.refreshToken, left()); } catch (failure) { throw captureFailure(failure); }
        try { account = (await this.client.me(origin, pair.accessToken, left())).account; } catch (failure) { throw captureFailure(failure); }
      }
      if (!pair) {
        try { pair = await this.client.refresh(origin, captured.refreshToken, left()); } catch (failure) { throw captureFailure(failure); }
      }
      const at = this.now();
      const bundle: BrowserSessionAuth = { method: 'browser_session', accessToken: pair.accessToken, refreshToken: pair.refreshToken, accessExpiresAt: pair.expiresAt, account, renewedAt: at };
      // The browser's refresh token is used up by now: the new pair is the only one, so a failed write is tried again while there is time.
      const refused = (error: unknown) => error instanceof UpstreamsError && error.status < 500;
      try {
        await this.storing(() => this.context.edit(id, current => {
          if (current.platform !== 'sub2api' || originOf(current.baseUrl) !== origin) throw new UpstreamsError(409, 'CONNECT_ADDRESS_CHANGED', 'The provider’s panel address changed after Connect started. Press Connect again.');
          current.auth = connectedSummary(account, new Date(at).toISOString());
          current.credentialsRejected = false;
        }, () => this.context.credentials.seal({ providerId: id, origin, auth: bundle })), refused, deadline);
      } catch (error) {
        if (error instanceof UpstreamsError && error.status < 500) throw error;
        throw new UpstreamsError(503, 'CONNECT_NOT_SAVED', 'The sign-in could not be saved. Sign in on the panel again, then press Connect.');
      }
      return account;
    });
  }
}
