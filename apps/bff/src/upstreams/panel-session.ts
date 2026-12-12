import { Sub2ApiClient, Sub2ApiError, type TokenBundle } from '@kineticrouter/sub2api-client';
import { record, text } from '@kineticrouter/upstream-client';
import { cloudflareReply } from './cloudflare.js';
import { SafeFetchError, type SafeFetch } from './safe-fetch.js';
import { TransportError } from './transport.js';

/**
 * The two session calls the server makes to a Sub2API panel for a sign-in
 * handed over from the browser (Connect), through the guarded fetch:
 *
 * - GET /api/v1/auth/me: whose access token it is. It changes nothing, so
 *   it is also what Test connection asks.
 * - POST /api/v1/auth/refresh: a new token pair, with no captcha. The panel
 *   uses up the refresh token it was given before it answers, with no grace
 *   period, so the caller stores the new pair before anything else uses it.
 *
 * Never /auth/logout and never /auth/revoke-all-sessions: either would end
 * the session the server keeps. Tokens are never logged and never appear in
 * a message. Failures leave as PanelSessionErrors that keep the panel's own
 * code (`reason`), so callers can tell an expired access token from a
 * session the panel ended.
 */

const TIMEOUT_MS = 12_000;
const MAX_REPLY_BYTES = 256 * 1024;

export const NOT_SUB2API = 'This address does not answer like a Sub2API panel. Check the panel address.';
export const SESSION_REFUSED = 'The panel refused this sign-in.';
const UNREACHABLE = 'The panel could not be reached from the server. Check the address and try again.';
const LIMITED = 'The panel is limiting requests. Try again in a minute.';

/** A session call that failed. `status`: the panel's HTTP status, when it answered; `reason`: its code, such as TOKEN_EXPIRED. */
export class PanelSessionError extends TransportError {
  constructor(code: TransportError['code'], message: string, readonly status?: number, readonly reason?: string) {
    super(code, message);
    this.name = 'PanelSessionError';
  }
}

export interface PanelSessionClient {
  /** The panel's email (or user ID) for this access token. `timeoutMs`: a shorter limit than the usual 12 s for the whole call. */
  me(origin: string, accessToken: string, timeoutMs?: number): Promise<{ account: string }>;
  /** A new token pair. The refresh token given is used up, whatever happens next. */
  refresh(origin: string, refreshToken: string, timeoutMs?: number): Promise<TokenBundle>;
}

/**
 * What a refused session call means:
 * - `token_expired`: the access token expired; renewing it is the answer;
 * - `binding`: the provider turned session binding on, which ties a sign-in
 *   to the browser's address and user agent;
 * - `revoked`: the password changed, or the account was signed out everywhere;
 * - `expired`: the refresh token is no longer valid (expired, or used up);
 * - `disabled`: the account is disabled or gone;
 * - `backend`: the panel lets only its own admins sign in now;
 * - `refused`: any other refusal of this sign-in.
 * Undefined: not a refusal (the panel was down, limiting, or answered nonsense).
 */
export type SessionRefusal = 'token_expired' | 'binding' | 'revoked' | 'expired' | 'disabled' | 'backend' | 'refused';

export function refusalOf(error: unknown): SessionRefusal | undefined {
  if (!(error instanceof PanelSessionError) || error.code !== 'AUTH_REJECTED') return undefined;
  return refusalFor(error.reason);
}

/** What the panel's code for a refused sign-in means (see SessionRefusal). */
export function refusalFor(reason: string | undefined): SessionRefusal {
  switch (reason) {
    case 'TOKEN_EXPIRED': return 'token_expired';
    case 'SESSION_BINDING_MISMATCH': return 'binding';
    case 'TOKEN_REVOKED': return 'revoked';
    case 'REFRESH_TOKEN_INVALID': case 'REFRESH_TOKEN_EXPIRED': case 'REFRESH_TOKEN_REUSED': return 'expired';
    case 'USER_INACTIVE': case 'USER_NOT_ACTIVE': case 'USER_NOT_FOUND': return 'disabled';
    case 'BACKEND_MODE': return 'backend';
    default: return 'refused';
  }
}

/** The panel's code for a failure: its `reason`, else a `code` that is a word rather than an HTTP status. */
export function panelReason(error: Sub2ApiError): string | undefined {
  if (error.reason) return error.reason;
  return /^[A-Z][A-Z0-9_]+$/.test(error.code) && !error.code.startsWith('HTTP_') ? error.code : undefined;
}

/**
 * Whether a failure is Sub2API's own answer. It always refuses with its JSON
 * envelope, whose `code` is a word (TOKEN_EXPIRED) or the status as a
 * number; Sub2ApiClient names a reply without one `HTTP_<status>`. A web
 * page from a firewall or proxy in front of the panel (nginx, Tengine, a
 * cloud WAF) is not: the panel never saw that request, so it says nothing
 * about the sign-in, and its refresh token was not used up.
 */
export function fromPanel(error: Sub2ApiError): boolean {
  return panelReason(error) !== undefined || error.code !== `HTTP_${error.status}`;
}

/** A 401 or 403 that something in front of the panel sent: the sign-in is left as it is. */
export const inFrontOfPanel = (status: number) => `Something in front of the panel (a firewall or proxy) answered with HTTP ${status}; the panel itself never saw the request. Try again later, or ask the provider to let the server through.`;

function failureOf(error: unknown, failure: unknown): PanelSessionError {
  if (error instanceof PanelSessionError) return error;
  if (failure instanceof PanelSessionError) return failure;
  const fetchFailure = failure instanceof SafeFetchError ? failure : error instanceof SafeFetchError ? error : undefined;
  if (fetchFailure) {
    if (fetchFailure.failure === 'TIMEOUT') return new PanelSessionError('TIMEOUT', 'The panel took too long to answer. Try again shortly.');
    if (fetchFailure.failure === 'ADDRESS_REFUSED' || fetchFailure.failure === 'UNREACHABLE') return new PanelSessionError('UNREACHABLE', fetchFailure.message);
    return new PanelSessionError('UNEXPECTED_REPLY', fetchFailure.message);
  }
  if (error instanceof Sub2ApiError) {
    const { status, code } = error;
    if (code === 'UPSTREAM_TIMEOUT') return new PanelSessionError('TIMEOUT', 'The panel took too long to answer. Try again shortly.');
    if (code === 'UPSTREAM_UNAVAILABLE') return new PanelSessionError('UNREACHABLE', UNREACHABLE);
    if (code === 'UPSTREAM_INVALID_RESPONSE' || code === 'INVALID_AUTH_RESPONSE' || code === 'UPSTREAM_RESPONSE_TOO_LARGE') return new PanelSessionError('UNEXPECTED_REPLY', NOT_SUB2API, status);
    if (status === 401 || status === 403) {
      if (!fromPanel(error)) return new PanelSessionError('UNEXPECTED_REPLY', inFrontOfPanel(status), status);
      // Backend mode answers a refresh with 403 and these words, after it has used the refresh token up.
      const reason = panelReason(error) ?? (status === 403 && /backend mode/i.test(error.message) ? 'BACKEND_MODE' : undefined);
      return new PanelSessionError('AUTH_REJECTED', SESSION_REFUSED, status, reason);
    }
    if (status === 404 || status === 405) return new PanelSessionError('UNEXPECTED_REPLY', NOT_SUB2API, status);
    if (status === 429) return new PanelSessionError('UNEXPECTED_REPLY', LIMITED, status);
    return new PanelSessionError('UNEXPECTED_REPLY', `The panel answered with HTTP ${status}. Try again shortly.`, status, panelReason(error));
  }
  return new PanelSessionError('UNEXPECTED_REPLY', 'The panel’s reply could not be read.');
}

/** The account an `auth/me` reply names: its email, else its username, else its user ID. */
export function accountOf(data: unknown): { account: string } {
  const user = record(data);
  const email = text(user.email).trim();
  if (email.includes('@') && email.length <= 254) return { account: email };
  const username = text(user.username).trim();
  if (username && username.length <= 128) return { account: username };
  const id = text(user.id).trim();
  if (id && id.length <= 64) return { account: `User #${id}` };
  throw new PanelSessionError('UNEXPECTED_REPLY', NOT_SUB2API);
}

/** The session calls through the guarded fetch: HTTPS, public addresses, a time and size limit, and no redirect followed. */
export function sub2apiSessionClient(fetch: SafeFetch): PanelSessionClient {
  async function call<T>(origin: string, timeoutMs: number | undefined, run: (client: Sub2ApiClient) => Promise<T>): Promise<T> {
    const port = new URL(origin).port;
    // The guarded fetch's limit covers the whole call, the address lookup included.
    const limits = { timeoutMs: Math.min(TIMEOUT_MS, timeoutMs ?? TIMEOUT_MS), maxBytes: MAX_REPLY_BYTES, ports: port ? [Number(port)] : [] };
    let failure: unknown;
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      try {
        const response = await fetch(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init, limits);
        const cloudflare = await cloudflareReply(response);
        if (cloudflare) throw new PanelSessionError('UNEXPECTED_REPLY', cloudflare, response.status);
        return response;
      } catch (error) { failure = error; throw error; }
    };
    try { return await run(new Sub2ApiClient(`${origin}/api/v1`, fetcher)); }
    catch (error) { throw failureOf(error, failure); }
  }
  return {
    me: (origin, accessToken, timeoutMs) => call(origin, timeoutMs, async client => accountOf(await client.request('auth/me', {}, {
      accessToken, userUiRequest: false, timezone: 'UTC', timeoutMs: TIMEOUT_MS, maxResponseBytes: MAX_REPLY_BYTES,
    }))),
    refresh: (origin, refreshToken, timeoutMs) => call(origin, timeoutMs, client => client.refresh(refreshToken)),
  };
}

/** Demo mode: Connect is live only, so nothing ever asks a panel. */
export const offlineSessionClient: PanelSessionClient = {
  async me() { throw new PanelSessionError('UNREACHABLE', 'Demo mode contacts no panel.'); },
  async refresh() { throw new PanelSessionError('UNREACHABLE', 'Demo mode contacts no panel.'); },
};
