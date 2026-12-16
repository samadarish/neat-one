import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  PROVIDER_RELAY_HEADERS, PROVIDER_RELAY_MAX_REPLY_BYTES, PROVIDER_RELAY_MAX_REQUEST_BYTES, PROVIDER_RELAY_POLL_WAIT_MS, relayRouteAllowed,
  type RelayJob, type RelayPollInput, type RelayPollResult, type RelayResultInput,
} from '@kineticrouter/portal-contract/upstreams';
import { originOf } from '@kineticrouter/upstream-client';
import { UpstreamsError } from './errors.js';
import { needsConnect } from './browser-session.js';
import type { UpstreamContext } from './context.js';
import { Sub2ApiClient, Sub2ApiError } from '@kineticrouter/sub2api-client';
import { PanelSessionError, accountOf, fromPanel, inFrontOfPanel, panelReason, refusalFor } from './panel-session.js';
import type { UpstreamRecord } from './store.js';
import { SafeFetchError, type SafeFetch } from './safe-fetch.js';
import { TransportError, type PanelRelay } from './transport.js';

/*
 * BrowserRelay (9 Dec 2026). Some Sub2API panels tie each sign-in to the
 * browser and internet address it was made from (session binding) and ask
 * for a captcha, so the server can neither sign in by itself nor use a
 * sign-in handed over with Connect. For those, the sign-in stays in the
 * owner's Chrome: the kineticRouter Connect extension checks in here (poll),
 * makes the panel calls queued for it from that Chrome, and posts each reply
 * back (result). The transport reads such a provider through `fetchFor`,
 * which looks like the guarded fetch to the rest of the code.
 *
 * What the server keeps: only the SHA-256 of the secret the extension checks
 * in with, sealed like any sign-in. What it may ask for: only the calls in
 * PROVIDER_RELAY_ROUTES, on the provider's own panel (the extension checks
 * both again). Nothing works while Chrome is closed: a read then fails at
 * once with words that say so, and background syncs wait (schedule.ts).
 *
 * The queue is process-local, like the BFF: one process serves the console
 * and the extension.
 */

/** Chrome counts as connected while it checked in this recently (it checks in about every 20 s, and at least every 30 s while it runs). */
export const RELAY_ONLINE_MS = 75_000;
/** How long a queued call waits for Chrome to take it. Not taken by then: it was never sent. */
export const RELAY_PICKUP_MS = 45_000;
/** Added to a call's own time limit for the trip through Chrome and back. */
const RELAY_EXTRA_MS = 5_000;
/** The longest a call may take in Chrome: an extension's request that runs past about 30 s can be stopped with its worker. */
const RELAY_CALL_MAX_MS = 25_000;
/** A call's own limit when the caller gives none. */
const DEFAULT_CALL_MS = 15_000;
/** At most this many calls handed to one poll. */
const JOBS_PER_POLL = 8;
const PROVIDER_ID = /^[A-Za-z0-9._-]{1,100}$/;

/** The access token a relayed read signs with: a placeholder, since the extension adds the sign-in it keeps. Never sent anywhere. */
export const RELAY_TOKEN = 'kept-in-chrome';

/** What the extension posted for one call that the panel answered. */
type RelayReply = { status: number; contentType: string; body: string };

type Queued = {
  job: RelayJob;
  taken: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve(reply: RelayReply): void;
  reject(error: Error): void;
};

type Waiter = { ids: ReadonlySet<string>; wake(): void };

/** Current hashes for the requested Chrome pairings. Unpaired IDs are absent. */
export type RelayVerifier = (providerIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;

export const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');

function hashMatches(secret: string, secretHash: string): boolean {
  const given = Buffer.from(sha256Hex(secret), 'hex');
  const kept = Buffer.from(secretHash, 'hex');
  return given.length === kept.length && timingSafeEqual(given, kept);
}

const byteLength = (text: string) => Buffer.byteLength(text, 'utf8');

/** A failure the guarded fetch would give, so the transport words it as usual. `notSent`: nothing of the call reached the panel. */
function failure(kind: SafeFetchError['failure'], message: string, notSent: boolean): SafeFetchError {
  const error = new SafeFetchError(kind, message);
  error.notConnected = notSent;
  return error;
}

const clock = (time: number) => new Date(time).toISOString().slice(11, 16);

/** Why a relayed call could not go out: Chrome is not checking in. */
export function chromeOffline(lastSeen: number | undefined): string {
  return `This provider is read through your Chrome, which ${lastSeen ? `last checked in at ${clock(lastSeen)} UTC` : 'has not checked in since this server started'}. Open Chrome with the kineticRouter Connect extension on the computer you connected it from; nothing was sent.`;
}

export const CHROME_NOT_TAKEN = 'Your Chrome did not take the request within 45 seconds, so nothing was sent. Check that Chrome is open and the kineticRouter Connect extension is on.';
/** The request a job made, for messages: its method and path, without the query. */
const requestOf = (job: RelayJob) => `${job.method} ${job.path.split('?')[0]}`;
const seconds = (ms: number) => Math.round(ms / 1000);

/** The plain words for a sign-in kept in Chrome that the panel no longer accepts (`code`: the panel's reason). */
export function chromeSignInEnded(code: string | undefined): string {
  const refusal = refusalFor(code);
  if (refusal === 'binding') return 'The panel ended the sign-in kept in your Chrome: it ties a sign-in to one browser and internet address, and one of them changed (for example a new internet address). Sign in on the panel in Chrome again, then press Connect.';
  if (refusal === 'revoked' || refusal === 'disabled' || refusal === 'expired') return 'The panel ended the sign-in kept in your Chrome (it was signed out, or the account was changed). Sign in on the panel in Chrome again, then press Connect.';
  return 'The panel no longer accepts the sign-in kept in your Chrome. Sign in on the panel in Chrome again, then press Connect.';
}

export class BrowserRelay {
  private readonly queues = new Map<string, Queued[]>();
  private readonly open = new Map<string, Queued>();
  private readonly waiters = new Set<Waiter>();
  /** When Chrome last checked in for each provider (ms), and how many of its polls wait now. */
  // Keep the same object during a pairing. A multi-request read can tell if
  // its pairing was replaced, even if Chrome reconnected in the same millisecond.
  private readonly seen = new Map<string, { at: number }>();
  private readonly waiting = new Map<string, number>();
  private closed = false;
  private pairingRevision = 0;

  constructor(
    private readonly verify: RelayVerifier,
    private readonly now: () => number = Date.now,
    private readonly limits: { pickupMs?: number; pollWaitMs?: number } = {},
  ) {}

  /** A new pairing secret: 32 random bytes, base64url, and the SHA-256 the server keeps. */
  static newSecret(): { secret: string; secretHash: string } {
    const secret = randomBytes(32).toString('base64url');
    return { secret, secretHash: sha256Hex(secret) };
  }

  /** Whether Chrome is checking in for this provider now, and when it last did. */
  status(providerId: string): { online: boolean; lastSeenAt: string | null } {
    const seen = this.seen.get(providerId)?.at;
    return { online: this.online(providerId), lastSeenAt: seen ? new Date(seen).toISOString() : null };
  }

  /** Counts as a check-in: Chrome just paired this provider (Connect), so the first sync may go through it at once. */
  touch(providerId: string): void {
    const pairing = this.seen.get(providerId);
    if (pairing) pairing.at = this.now();
    else this.seen.set(providerId, { at: this.now() });
  }

  online(providerId: string): boolean {
    if ((this.waiting.get(providerId) ?? 0) > 0) return true;
    const seen = this.seen.get(providerId)?.at;
    return seen !== undefined && this.now() - seen < RELAY_ONLINE_MS;
  }

  /**
   * Queues one panel call for Chrome and waits for its reply. Fails at once
   * when Chrome is not checking in, and after RELAY_PICKUP_MS when it does not
   * take the call (both: nothing was sent); after `timeoutMs` and a little
   * more once taken (the outcome is then unknown).
   */
  send(providerId: string, request: Pick<RelayJob, 'method' | 'path' | 'headers' | 'body'>, timeoutMs = DEFAULT_CALL_MS): Promise<RelayReply> {
    if (this.closed || !this.online(providerId)) return Promise.reject(failure('UNREACHABLE', chromeOffline(this.seen.get(providerId)?.at), true));
    const job: RelayJob = { jobId: randomBytes(16).toString('base64url'), providerId, ...request, timeoutMs: Math.max(1_000, Math.min(RELAY_CALL_MAX_MS, Math.round(timeoutMs))) };
    return new Promise<RelayReply>((resolve, reject) => {
      const queued: Queued = {
        job, taken: false,
        timer: setTimeout(() => {
          this.forgetJob(queued);
          reject(failure('UNREACHABLE', CHROME_NOT_TAKEN, true));
        }, this.limits.pickupMs ?? RELAY_PICKUP_MS),
        resolve: reply => { this.forgetJob(queued); resolve(reply); },
        reject: error => { this.forgetJob(queued); reject(error); },
      };
      this.open.set(job.jobId, queued);
      const queue = this.queues.get(providerId) ?? [];
      queue.push(queued);
      this.queues.set(providerId, queue);
      for (const waiter of this.waiters) if (waiter.ids.has(providerId)) waiter.wake();
    });
  }

  private forgetJob(queued: Queued) {
    clearTimeout(queued.timer);
    this.open.delete(queued.job.jobId);
    const queue = this.queues.get(queued.job.providerId);
    if (!queue) return;
    const index = queue.indexOf(queued);
    if (index >= 0) queue.splice(index, 1);
    if (!queue.length) this.queues.delete(queued.job.providerId);
  }

  /** The pairings of a poll or result whose secret matches: the rest are unknown here. */
  private async checked(pairings: RelayPollInput['pairings']): Promise<{ known: string[]; forget: string[] }> {
    const unique = new Map<string, string | null>();
    for (const { providerId, secret } of pairings) {
      // Never accept a provider and tell Chrome to forget it in the same poll.
      const previous = unique.get(providerId);
      unique.set(providerId, previous === undefined || previous === secret ? secret : null);
    }
    const ids = [...unique.keys()].filter(id => PROVIDER_ID.test(id) && unique.get(id) !== null);
    const active = ids.length ? await this.verify(ids) : new Map<string, string>();
    const known: string[] = [], forget: string[] = [];
    for (const [id, secret] of unique) {
      const hash = active.get(id);
      if (secret && hash && hashMatches(secret, hash)) known.push(id);
      else forget.push(id);
    }
    return { known, forget };
  }

  /** Hands over the calls queued for `ids`, at most JOBS_PER_POLL, and starts their answer timers. */
  private take(ids: readonly string[]): RelayJob[] {
    const jobs: RelayJob[] = [];
    for (const id of ids) {
      for (const queued of this.queues.get(id) ?? []) {
        if (jobs.length >= JOBS_PER_POLL) break;
        if (queued.taken) continue;
        queued.taken = true;
        clearTimeout(queued.timer);
        queued.timer = setTimeout(() => queued.reject(failure('TIMEOUT', `Your Chrome did not answer ${requestOf(queued.job)} within ${seconds(queued.job.timeoutMs + RELAY_EXTRA_MS)} s.`, false)), queued.job.timeoutMs + RELAY_EXTRA_MS);
        jobs.push(queued.job);
      }
      const left = (this.queues.get(id) ?? []).filter(queued => !queued.taken);
      if (left.length) this.queues.set(id, left);
      else this.queues.delete(id);
    }
    return jobs;
  }

  /**
   * POST …/poll: the extension checks in for its pairings. Answers at once
   * with the calls queued for them, else waits up to the poll wait for one.
   * `forget`: pairings this server no longer has (the provider was removed,
   * connected again, or set to another sign-in): the extension drops them.
   */
  async poll(input: RelayPollInput, signal?: AbortSignal): Promise<RelayPollResult> {
    if (this.closed || signal?.aborted) return { jobs: [], forget: [] };
    // A store read that overlaps a credential change can describe an old pairing.
    // Let Chrome poll again with no lost pairings and no jobs handed over.
    const revision = this.pairingRevision;
    const { known, forget } = await this.checked(input.pairings);
    if (revision !== this.pairingRevision) return { jobs: [], forget: [] };
    if (!known.length || this.closed || signal?.aborted) return { jobs: [], forget };
    const mark = (step: 1 | -1) => {
      for (const id of known) {
        if (step === 1 || this.seen.has(id)) this.touch(id);
        const count = (this.waiting.get(id) ?? 0) + step;
        if (count > 0) this.waiting.set(id, count); else this.waiting.delete(id);
      }
    };
    const jobs = this.take(known);
    if (jobs.length) { mark(1); mark(-1); return { jobs, forget }; }
    // Chrome sends one poll per batch. Allow a replacement to overlap a slow disconnect.
    if (known.some(id => (this.waiting.get(id) ?? 0) >= 2)) {
      throw new UpstreamsError(429, 'RATE_LIMITED', 'A check-in is already waiting. Try again shortly.');
    }
    mark(1);
    try {
      await new Promise<void>(resolve => {
        const waiter: Waiter = { ids: new Set(known), wake: () => finish() };
        const timer = setTimeout(() => finish(), this.limits.pollWaitMs ?? PROVIDER_RELAY_POLL_WAIT_MS);
        const finish = () => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          signal?.removeEventListener('abort', finish);
          resolve();
        };
        this.waiters.add(waiter);
        signal?.addEventListener('abort', finish, { once: true });
        if (signal?.aborted || this.closed) finish();
      });
    } finally { mark(-1); }
    // A pairing can change during the long poll. Recheck only providers with queued work,
    // and never hand a job to a disconnected caller or a superseded pairing.
    if (signal?.aborted || this.closed) return { jobs: [], forget };
    const ready = new Set(known.filter(id => this.queues.has(id)));
    if (!ready.size) return { jobs: [], forget };
    const beforeCheck = this.pairingRevision;
    const current = await this.checked(input.pairings.filter(pair => ready.has(pair.providerId)));
    if (beforeCheck !== this.pairingRevision) return { jobs: [], forget };
    return {
      jobs: signal?.aborted || this.closed ? [] : this.take(current.known),
      forget: [...new Set([...forget, ...current.forget])],
    };
  }

  /** Whether a result's pairing (from its headers) is one this server has: checked before its body is read. */
  async knows(pairing: { providerId: string; secret: string }): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(pairing.secret)) return false;
    return (await this.checked([pairing])).known.length > 0;
  }

  /** POST …/result, for a pairing `knows` accepted: how one call went. `accepted` is false when the call is unknown, already answered, or not this pairing's. */
  result(providerId: string, input: RelayResultInput): { accepted: boolean } {
    const queued = this.open.get(input.jobId);
    if (!queued || !queued.taken || queued.job.providerId !== providerId) return { accepted: false };
    this.touch(providerId);
    const { outcome } = input;
    if (outcome.kind === 'reply') {
      if (byteLength(outcome.body) > PROVIDER_RELAY_MAX_REPLY_BYTES) queued.reject(failure('TOO_LARGE', 'The panel’s reply was too large to read.', false));
      else queued.resolve({ status: outcome.status, contentType: outcome.contentType, body: outcome.body });
      return { accepted: true };
    }
    const message = outcome.message.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300) || 'Your Chrome could not reach the panel.';
    const request = requestOf(queued.job);
    if (outcome.failure === 'refused') queued.reject(failure('ADDRESS_REFUSED', `Your Chrome did not send ${request}: ${message}`, true));
    else if (outcome.failure === 'timeout') queued.reject(failure('TIMEOUT', `the panel did not answer ${request} through your Chrome within ${seconds(queued.job.timeoutMs)} s`, false));
    else if (outcome.failure === 'too_large') queued.reject(failure('TOO_LARGE', `The panel’s reply to ${request} was too large to read.`, false));
    else if (outcome.failure === 'redirected') queued.reject(failure('REDIRECTED', `The panel answered ${request} with a redirect, which is not followed.`, false));
    else queued.reject(failure('UNREACHABLE', `Your Chrome could not reach the panel for ${request}: ${message}`, false));
    return { accepted: true };
  }

  /** A replacement sign-in must not inherit old jobs, waiting polls or online status. */
  drop(providerId: string): void {
    this.pairingRevision++;
    this.seen.delete(providerId);
    for (const waiter of this.waiters) if (waiter.ids.has(providerId)) waiter.wake();
    for (const call of this.open.values()) {
      if (call.job.providerId !== providerId) continue;
      call.reject(failure('UNREACHABLE', call.taken
        ? 'The Chrome pairing changed before the reply arrived. Check the result before retrying.'
        : 'The Chrome pairing ended before the request was sent.', !call.taken));
    }
  }

  /** At shutdown: waiting polls answer with nothing, and queued calls fail as not sent. */
  close(): void {
    this.closed = true;
    for (const waiter of [...this.waiters]) waiter.wake();
    for (const queued of [...this.open.values()]) queued.reject(failure('UNREACHABLE', 'The server is restarting, so nothing more was sent.', !queued.taken));
  }

  /**
   * The guarded-fetch stand-in a read of this provider uses: only calls the
   * relay makes, on the provider's own panel, with only the allowed headers
   * (the extension adds the sign-in itself). The caller's own abort signal is
   * not used: the relay's timers bound every call.
   */
  fetchFor(providerId: string, origin: string): SafeFetch {
    return async (url, init = {}, options = {}) => {
      let parsed: URL;
      try { parsed = new URL(url); } catch { throw failure('ADDRESS_REFUSED', 'That is not an address.', true); }
      if (parsed.origin !== origin) throw failure('ADDRESS_REFUSED', 'Only the provider’s own panel is read through your Chrome.', true);
      const method = (init.method ?? 'GET').toUpperCase();
      const path = `${parsed.pathname}${parsed.search}`;
      if (!relayRouteAllowed(method, path)) throw failure('ADDRESS_REFUSED', `${method} ${parsed.pathname.slice(0, 80)} is not a request the dashboard makes through your Chrome.`, true);
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((value, name) => { if (PROVIDER_RELAY_HEADERS.includes(name.toLowerCase())) headers[name.toLowerCase()] = value; });
      let body: string | null = null;
      if (init.body !== undefined && init.body !== null) {
        if (typeof init.body !== 'string') throw failure('ADDRESS_REFUSED', 'Only text requests go through your Chrome.', true);
        if (byteLength(init.body) > PROVIDER_RELAY_MAX_REQUEST_BYTES) throw failure('ADDRESS_REFUSED', 'This request is too large to send through your Chrome.', true);
        body = init.body;
      }
      const reply = await this.send(providerId, { method: method as RelayJob['method'], path, headers, body }, options.timeoutMs ?? DEFAULT_CALL_MS);
      if (options.maxBytes !== undefined && byteLength(reply.body) > options.maxBytes) throw failure('TOO_LARGE', 'The panel’s reply was too large to read.', false);
      if (reply.status < 200) throw failure('BAD_REPLY', `The panel answered with HTTP ${reply.status}.`, false);
      const empty = reply.status === 204 || reply.status === 205 || reply.status === 304;
      return new Response(empty ? null : reply.body, { status: reply.status, headers: reply.contentType ? { 'content-type': reply.contentType } : {} });
    };
  }

  /** The relay a read of one provider uses (transport.ts PanelRelay). */
  panel(context: Pick<UpstreamContext, 'edit'>, record: Pick<UpstreamRecord, 'id' | 'baseUrl'>): PanelRelay {
    const pairing = this.seen.get(record.id);
    const current = () => pairing === this.seen.get(record.id);
    const fetch = this.fetchFor(record.id, originOf(record.baseUrl));
    return {
      fetch: (...args) => current() ? fetch(...args) : Promise.reject(failure('UNREACHABLE', 'The Chrome pairing changed. Start the request again.', true)),
      end: async code => {
        const reason = chromeSignInEnded(code);
        await endChromeSignIn(context, record.id, reason, current);
        return new TransportError('AUTH_REJECTED', reason);
      },
    };
  }
}

/**
 * The panel no longer accepts the sign-in kept in Chrome: the provider needs
 * Connect again (with why), and the pairing is dropped, so the extension
 * forgets it on its next check-in.
 */
async function endChromeSignIn(context: Pick<UpstreamContext, 'edit'>, id: string, reason: string, stillPaired: () => boolean): Promise<void> {
  let drop = false;
  try {
    await context.edit(id, current => {
      // Check under the provider's edit lock. Saving the cleared credential
      // also drops the pairing. A delayed refusal cannot revoke a newer one.
      if (!stillPaired()) return;
      if (current.auth.method !== 'browser_session' || current.auth.keptIn !== 'chrome' || current.auth.state !== 'connected') return;
      current.auth = { ...needsConnect(reason, current.auth.account, current.auth.connectedAt), keptIn: 'chrome' };
      current.credentialsRejected = false;
      drop = true;
    }, () => drop ? null : undefined);
  } catch { /* Removed meanwhile, or the storage is down: the next read finds out again. */ }
}

/**
 * Test connection for a sign-in kept in Chrome: asks the panel, through
 * Chrome, whose sign-in it is (GET /api/v1/auth/me). A refusal by the panel
 * itself ends the sign-in, as a read's would; Chrome not checking in only
 * says so.
 */
export async function checkChromeSignIn(context: Pick<UpstreamContext, 'relay' | 'edit'>, record: Pick<UpstreamRecord, 'id' | 'baseUrl'>): Promise<string> {
  const panel = context.relay.panel(context, record);
  let failed: unknown;
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    try { return await panel.fetch(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init, { timeoutMs: DEFAULT_CALL_MS, maxBytes: 1024 * 1024 }); }
    catch (error) { failed = error; throw error; }
  };
  try {
    const data = await new Sub2ApiClient(`${originOf(record.baseUrl)}/api/v1`, fetcher).request('auth/me', {}, {
      accessToken: RELAY_TOKEN, userUiRequest: false, timezone: 'UTC', timeoutMs: DEFAULT_CALL_MS, maxResponseBytes: 1024 * 1024,
    });
    return accountOf(data).account;
  } catch (error) {
    if (failed instanceof SafeFetchError) throw new TransportError(failed.failure === 'TIMEOUT' ? 'TIMEOUT' : 'UNREACHABLE', failed.message);
    if (error instanceof Sub2ApiError && (error.status === 401 || error.status === 403)) {
      if (!fromPanel(error)) throw new TransportError('UNEXPECTED_REPLY', inFrontOfPanel(error.status));
      throw await panel.end(panelReason(error));
    }
    if (error instanceof PanelSessionError) throw new TransportError('UNEXPECTED_REPLY', error.message);
    if (error instanceof Sub2ApiError) throw new TransportError('UNEXPECTED_REPLY', `The panel answered with HTTP ${error.status}.`);
    throw new TransportError('UNEXPECTED_REPLY', 'The panel’s reply could not be read.');
  }
}
