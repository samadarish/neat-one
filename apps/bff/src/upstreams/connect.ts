import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  PROVIDER_CONNECT_CAPTURE_PREFIX, PROVIDER_CONNECT_TICKET_TTL_MS,
  type ConnectCaptureInput, type ConnectCaptureResult, type ConnectStatus, type ConnectTicket,
} from '@kineticrouter/portal-contract/upstreams';
import { originOf } from '@kineticrouter/upstream-client';
import { NOT_SUB2API_CONNECT, knownAccount } from './browser-session.js';
import { UpstreamsError } from './errors.js';
import type { UpstreamService } from './service.js';
import { providerMissing, type StoredConnectTicket } from './store.js';

/**
 * Connect: a Sub2API panel's captcha keeps the server from signing in by
 * itself, so the owner signs in by hand in Chrome or Brave and the
 * provider-connect extension hands that sign-in over.
 *
 * 1. mint (an administrator, live mode only): a ticket for one provider,
 *    bound to its panel origin and to that administrator, for 10 minutes and
 *    one capture. Its secret (32 random bytes) is returned once; only its
 *    SHA-256 is kept, in the UpstreamStore, so a restart keeps a pending
 *    Connect.
 * 2. capture (public: the extension posts to the ticket's capture URL): the
 *    secret, compared in constant time, is the only authority; a session
 *    cookie sent along counts for nothing. The ticket is claimed all or
 *    nothing before the panel is asked anything, so it serves one capture.
 *    The sign-in is then taken over (browser-session.ts `adopt`): the panel
 *    names the account, the pair is renewed at once so the server owns one
 *    the browser never saw, and it is stored sealed before anything uses it.
 * 3. status (the administrator who made the ticket): waiting, connected,
 *    failed or expired, polled by the page.
 *
 * Tokens never appear in a reply, a message or a log line.
 */

const TICKET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Tickets are kept this long after they expire, so the page can still read how one ended. The background clean-up (Stage 4) removes them after it too. */
export const KEEP_AFTER_EXPIRY_MS = 60 * 60_000;
/** A capture that claimed its ticket and still has not finished after this long never will (the BFF stopped meanwhile). */
const CAPTURE_GIVE_UP_MS = 2 * 60_000;

const START_AGAIN = 'Press Connect in the dashboard to start again.';

export type ConnectOptions = {
  /** Live mode: only then does Connect exist. */
  live: boolean;
  /** The console's origin (PORTAL_ORIGIN): capture URLs start with it, so they match the page that hands the ticket to the extension. */
  portalOrigin: string;
  now?: () => number;
};

const iso = (time: number) => new Date(time).toISOString();
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Whether `secret` is the one whose SHA-256 (hex) is kept, compared in constant time. */
function secretMatches(secret: string, keptHash: string): boolean {
  const kept = Buffer.from(keptHash, 'hex');
  const given = sha256(secret);
  return kept.length === given.length && timingSafeEqual(kept, given);
}

function ticketMissing(): UpstreamsError {
  return new UpstreamsError(404, 'CONNECT_TICKET_NOT_FOUND', `This Connect is unknown or has ended. ${START_AGAIN}`);
}

export class ConnectService {
  private readonly now: () => number;

  constructor(private readonly service: UpstreamService, private readonly options: ConnectOptions) {
    this.now = options.now ?? Date.now;
  }

  /** A ticket for one Sub2API provider, for the administrator `adminId`. 409 CONNECT_LIVE_ONLY in demo mode. */
  async mint(upstreamId: string, adminId: string): Promise<ConnectTicket> {
    if (!this.options.live) throw new UpstreamsError(409, 'CONNECT_LIVE_ONLY', 'Connect works in live mode only: demo mode signs in to no panel.');
    const store = this.service.store;
    const record = await store.getProvider(upstreamId);
    if (!record) throw providerMissing();
    if (record.platform !== 'sub2api') throw new UpstreamsError(400, 'CONNECT_SUB2API_ONLY', NOT_SUB2API_CONNECT);
    const now = this.now();
    await store.pruneConnectTickets(iso(now - KEEP_AFTER_EXPIRY_MS));
    const panelOrigin = originOf(record.baseUrl);
    const secret = randomBytes(32).toString('base64url');
    const ticket: StoredConnectTicket = {
      id: randomUUID(), upstreamId, adminId, secretHash: sha256(secret).toString('hex'), panelOrigin,
      createdAt: iso(now), expiresAt: iso(now + PROVIDER_CONNECT_TICKET_TTL_MS), usedAt: null, state: 'waiting', account: null, message: null,
    };
    await store.saveConnectTicket(ticket);
    return {
      ticketId: ticket.id, secret,
      captureUrl: `${this.options.portalOrigin}${PROVIDER_CONNECT_CAPTURE_PREFIX}${ticket.id}`,
      panelLoginUrl: `${panelOrigin}/login`, panelOrigin, providerName: record.name, expiresAt: ticket.expiresAt,
    };
  }

  /** How a ticket stands. Only the administrator who made it, on its provider, may read it; to anyone else it does not exist. */
  async status(upstreamId: string, ticketId: string, adminId: string): Promise<ConnectStatus> {
    const ticket = TICKET_ID.test(ticketId) ? await this.service.store.readConnectTicket(ticketId) : undefined;
    if (!ticket || ticket.upstreamId !== upstreamId || ticket.adminId !== adminId) throw ticketMissing();
    const now = this.now();
    if (ticket.state === 'waiting') {
      return Date.parse(ticket.expiresAt) <= now
        ? { state: 'expired', account: null, message: `Nothing was sent within 10 minutes. ${START_AGAIN}` }
        : { state: 'waiting', account: null, message: null };
    }
    if (ticket.state === 'working') {
      return ticket.usedAt && Date.parse(ticket.usedAt) + CAPTURE_GIVE_UP_MS <= now
        ? { state: 'failed', account: null, message: `The sign-in was received but taking it over did not finish. ${START_AGAIN}` }
        : { state: 'waiting', account: null, message: null };
    }
    return { state: ticket.state, account: ticket.account, message: ticket.message };
  }

  /**
   * The extension's capture. Checks the ticket (known, secret, unused, not
   * expired, same panel origin), claims it, then takes the sign-in over.
   * Failures are UpstreamsErrors in plain words; the ticket is used up by
   * any capture that got as far as claiming it.
   */
  async capture(ticketId: string, input: ConnectCaptureInput): Promise<ConnectCaptureResult> {
    if (!TICKET_ID.test(ticketId)) throw ticketMissing();
    const store = this.service.store;
    const ticket = await store.readConnectTicket(ticketId);
    if (!ticket) throw ticketMissing();
    // The secret first, so nobody without it learns anything more about the ticket.
    if (!secretMatches(input.secret, ticket.secretHash)) throw new UpstreamsError(403, 'CONNECT_SECRET_INVALID', `This Connect does not match the dashboard’s. ${START_AGAIN}`);
    const at = iso(this.now());
    if (ticket.state !== 'waiting' || ticket.usedAt !== null) throw new UpstreamsError(409, 'CONNECT_TICKET_USED', `This Connect was used already. ${START_AGAIN}`);
    if (ticket.expiresAt <= at) throw new UpstreamsError(409, 'CONNECT_TICKET_EXPIRED', `This Connect timed out. ${START_AGAIN}`);
    if (input.panelOrigin !== ticket.panelOrigin) throw new UpstreamsError(400, 'CONNECT_WRONG_PANEL', 'This sign-in is from another site than the provider’s panel. Sign in on the panel the dashboard opened, then send it.');
    const claimed = await store.claimConnectTicket(ticketId, at);
    if (!claimed) throw new UpstreamsError(409, 'CONNECT_TICKET_USED', `This Connect was used already. ${START_AGAIN}`);

    const before = await store.getProvider(claimed.upstreamId);
    let account: string;
    try {
      account = await this.service.sessions.adopt(claimed.upstreamId, claimed.panelOrigin, input.session);
    } catch (error) {
      const failure = error instanceof UpstreamsError ? error : new UpstreamsError(502, 'CONNECT_FAILED', `The sign-in could not be taken over. ${START_AGAIN}`);
      await store.finishConnectTicket(ticketId, { state: 'failed', account: null, message: failure.message }).catch(() => undefined);
      throw failure;
    }
    const saved = knownAccount(before);
    const message = saved && saved.trim().toLowerCase() !== account.trim().toLowerCase()
      ? `Connected as ${account}, not ${saved} as saved for this provider. Check this is the account you meant.`
      : null;
    // The sign-in is stored: a failure to record the ending leaves only the page's status behind.
    await store.finishConnectTicket(ticketId, { state: 'connected', account, message }).catch(() => undefined);
    this.service.syncAfterConnect(claimed.upstreamId);
    return { state: 'connected', account };
  }
}

/**
 * Captures per caller address within a window. The capture route is public,
 * so it cannot use the per-administrator limits; this one is process-local,
 * like the BFF. Only accepted captures are kept, so an address holds at most
 * `limit` times however fast it keeps trying, each call costs the same, and
 * the limit lifts `windowMs` after the captures it counted.
 */
export class CaptureLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly limit = 20, private readonly windowMs = 10 * 60_000, private readonly now: () => number = Date.now) {}

  /** Counts one capture from `key`; true when it is over the limit, and then it is not counted. */
  hit(key: string): boolean {
    const now = this.now();
    const recent = (this.hits.get(key) ?? []).filter(time => time > now - this.windowMs);
    const over = recent.length >= this.limit;
    if (!over) recent.push(now);
    this.hits.delete(key);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.hits.delete(this.hits.keys().next().value!);
    return over;
  }
}
