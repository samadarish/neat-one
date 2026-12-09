import type { OwnReadNote } from '@kineticrouter/portal-contract/upstreams';
import { Sub2ApiError } from '@kineticrouter/sub2api-client';
import { catalogueModels, ownEndpoints, pageOf, record, text, type UsedModel } from '@kineticrouter/upstream-client';
import { UpstreamsError } from './errors.js';
import { FakeSub2Api } from './fixtures/fake-sub2api.js';
import { ownPayloads, pageSample } from './fixtures/own.js';
import type { HttpMethod } from './ops.js';

/** The reads of your own Sub2API the dashboard makes, by name (upstream-client `ownEndpoints`). */
export type OwnEndpointKey = (typeof ownEndpoints)[number]['key'];

/**
 * A GET on your Sub2API as the signed-in administrator, from one request:
 * `path` is relative to SUB2API_BASE_URL (for example
 * `admin/groups/all?include_inactive=true`) and the reply comes back as
 * Sub2ApiClient gives it (its `data`). Built in app.ts from authRequest with
 * the admin's own session; a 423 means that admin has not accepted Sub2API's
 * compliance notice yet. It throws Sub2ApiError: LiveOwnGateway converts it
 * before it leaves the dashboard.
 */
export type AdminRead = (path: string) => Promise<unknown>;

/** What one read asks for. Times are ms. `page` counts from 1. `accountId` and `search`: Stage 3's single-object reads. */
export type OwnReadParams = { since?: number; until?: number; page?: number; pageSize?: number; model?: string; groupId?: string; accountId?: string; search?: string };

/**
 * Your Sub2API's group check (group-check.ts), relative to SUB2API_BASE_URL:
 * a POST that makes Sub2API ask an account's provider, with the account's own
 * stored key, which group that key is in. It changes nothing.
 */
export const GROUP_CHECK_PATH = 'admin/accounts/upstream-billing-probe/group-preview';
/** One group check waits at most this long, ms (Sub2API itself waits 10 s for the provider). */
export const GROUP_CHECK_TIMEOUT_MS = 6_000;
/** The most of a group check's reply that is read: a group name and a description. */
export const GROUP_CHECK_MAX_BYTES = 32 * 1024;

/**
 * Your Sub2API's group check of one account, as the signed-in administrator
 * making the request (built in app.ts): always `POST GROUP_CHECK_PATH` with
 * exactly `{"account_id": <accountId>}`, sent once with no retry of its own,
 * a 401 handled as every read's (the session is refreshed and it is sent
 * once more), at most `timeoutMs` (GROUP_CHECK_TIMEOUT_MS when left out or
 * larger) and GROUP_CHECK_MAX_BYTES. Resolves with the reply's `data`; throws
 * Sub2ApiError.
 */
export type AdminGroupCheck = (accountId: number, options?: { timeoutMs?: number }) => Promise<unknown>;

/** How the dashboard reads your Sub2API: one endpoint by name, with typed parameters, never a free path. */
export interface OwnGateway {
  read(endpoint: OwnEndpointKey, params?: OwnReadParams): Promise<unknown>;
  /**
   * Your Sub2API's group check of one account (`AdminGroupCheck`), when this
   * gateway can make it; left out, no account is checked. Rejects with
   * Sub2ApiError (or, in demo mode, OwnSessionExpired for a 401).
   */
  groupPreview?(accountId: number, options?: { timeoutMs?: number }): Promise<unknown>;
}

/** An account id as Sub2API binds it (int64): a positive safe integer, else nothing is sent. */
function groupCheckId(accountId: number): number {
  if (typeof accountId !== 'number' || !Number.isSafeInteger(accountId) || accountId <= 0) throw new UpstreamsError(400, 'BAD_ACCOUNT_ID', 'That is not an account id your Sub2API uses, so nothing was sent.');
  return accountId;
}

/** The group check's only body: `{"account_id": <id>}`, the id a positive safe integer (else BAD_ACCOUNT_ID and nothing is sent). Never a key, address or platform. */
export function groupCheckBody(accountId: number): string {
  return JSON.stringify({ account_id: groupCheckId(accountId) });
}


const DAY = 86_400_000;
/** How far back a snapshot reads traffic. */
export const OWN_WINDOW_DAYS = 7;

/**
 * Reads are bounded: at most this many pages of each list, newest first.
 * Live mode reads the 7 days once, then only what is new (traffic.ts), so the
 * bound matters for the first read. What is left out is said in a note.
 */
export const OWN_READ_LIMITS = {
  usage: { pageSize: 1000, pages: 20 },
  requestErrors: { pageSize: 1000, pages: 10 },
  upstreamErrors: { pageSize: 1000, pages: 10 },
  channels: { pageSize: 1000, pages: 5 },
  accounts: { pageSize: 1000, pages: 5 },
} as const;
/** Reads of one kind (a model's catalogue price, a group's composite routes) sent at once. */
const AT_ONCE = 4;

/** Your Sub2API refused or failed a read. `upstreamStatus`: the status it answered. */
export class OwnReadError extends UpstreamsError {
  constructor(readonly upstreamStatus: number, message: string) {
    super(502, 'OWN_READ_FAILED', message);
    this.name = 'OwnReadError';
  }
}

const READS: Record<OwnEndpointKey, string> = {
  groups: 'groups', channels: 'channels', catalogue: 'catalogue prices', accounts: 'upstream accounts', billingRates: 'billing snapshots',
  compositeRoutes: 'composite routes', usage: 'requests', requestErrors: 'failed requests', upstreamErrors: 'provider failures',
  account: 'upstream account', group: 'group', accountSearch: 'accounts by name', publicSettings: 'version', me: 'run mode', adminSettings: 'settings',
};

/**
 * A Sub2ApiError from a read of your Sub2API, as the dashboard answers it:
 * - 423: this administrator has not accepted Sub2API's compliance notice;
 * - 401: your own session ended, so it travels on and the console signs in again;
 * - anything else: OwnReadError, a 502 that names the read.
 */
export function ownReadError(error: unknown, endpoint: OwnEndpointKey): unknown {
  if (!(error instanceof Sub2ApiError)) return error;
  if (error.status === 423) return new UpstreamsError(423, 'SUB2API_COMPLIANCE_REQUIRED', 'Your Sub2API wants you to accept its compliance notice first. Open Sub2API’s admin pages, accept it, then read again.');
  if (error.status === 401) return error;
  const why = error.status === 504 ? 'took too long to answer' : `answered ${error.status}`;
  return new OwnReadError(error.status, `Your Sub2API ${why} when asked for its ${READS[endpoint]}.`);
}

/**
 * Whether a failed read failed because of the session it read with, not
 * because of your Sub2API: that session ended (401), its administrator has
 * not accepted the compliance notice (423) or is no longer one (403), or
 * there was no session. Another administrator's read could still work.
 */
export function isSessionFailure(error: unknown): boolean {
  if (error instanceof Sub2ApiError) return error.status === 401;
  if (error instanceof OwnReadError) return error.upstreamStatus === 401 || error.upstreamStatus === 403;
  return error instanceof UpstreamsError && (error.code === 'SUB2API_COMPLIANCE_REQUIRED' || error.code === 'OWN_READER_MISSING');
}

const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const query = (values: Record<string, string | number | undefined>) => new URLSearchParams(Object.entries(values).filter((entry): entry is [string, string | number] => entry[1] !== undefined).map(([key, value]) => [key, String(value)])).toString();

/** The path of one read, relative to SUB2API_BASE_URL. */
export function ownPath(endpoint: OwnEndpointKey, params: OwnReadParams = {}): string {
  const until = params.until ?? Date.now();
  const since = params.since ?? until - OWN_WINDOW_DAYS * DAY;
  const page = { page: params.page ?? 1, page_size: params.pageSize ?? 1000 };
  switch (endpoint) {
    case 'groups': return 'admin/groups/all?include_inactive=true';
    case 'channels': return `admin/channels?${query(page)}`;
    case 'catalogue': return `admin/channels/model-pricing?${query({ model: params.model ?? '' })}`;
    case 'accounts': return `admin/accounts?${query(page)}`;
    case 'billingRates': return 'admin/accounts/upstream-billing-rates';
    case 'compositeRoutes': return `admin/groups/${encodeURIComponent(params.groupId ?? '')}/composite-routes`;
    // Whole days, a day wider on each side in case Sub2API reads them in its own timezone; rows before `since` are dropped after reading.
    case 'usage': return `admin/usage?${query({ ...page, start_date: day(since - DAY), end_date: day(until + DAY), sort_by: 'created_at', sort_order: 'desc', timezone: 'UTC' })}`;
    case 'requestErrors': return `admin/ops/request-errors?${query({ ...page, start_time: new Date(since).toISOString(), end_time: new Date(until).toISOString() })}`;
    case 'upstreamErrors': return `admin/ops/upstream-errors?${query({ ...page, start_time: new Date(since).toISOString(), end_time: new Date(until).toISOString() })}`;
    // Stage 3: single objects and what your Sub2API says about itself (upstream-client ownEndpoints).
    case 'account': return `admin/accounts/${encodeURIComponent(params.accountId ?? '')}`;
    case 'group': return `admin/groups/${encodeURIComponent(params.groupId ?? '')}`;
    case 'accountSearch': return `admin/accounts?${query({ search: params.search ?? '', page: 1, page_size: 50 })}`;
    case 'publicSettings': return 'settings/public';
    case 'me': return 'auth/me';
    case 'adminSettings': return 'admin/settings';
  }
}

/** The three traffic lists, the only reads `readOwnTraffic` makes. */
export type OwnTrafficEndpoint = 'usage' | 'requestErrors' | 'upstreamErrors';

/**
 * What reading traffic needs (Stage 4): one of the three traffic lists, by
 * name. Every OwnGateway is one; so is the background reader
 * (background-reader.ts), which can read nothing else.
 */
export type TrafficGateway = { read(endpoint: OwnTrafficEndpoint, params: OwnReadParams): Promise<unknown> };

/** Runs `task` over `items`, a few at a time, keeping their order. */
async function eachLimited<T, R>(items: T[], task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const index = next++; results[index] = await task(items[index]!); } };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, worker));
  return results;
}

type Paged = { items: unknown[]; total: number | null; complete: boolean };

const createdAt = (row: unknown) => Date.parse(text(record(row).created_at));

/**
 * A list read page by page, newest first, until it ends or the limit is
 * reached. `olderThan`: the list is sorted newest first and wider than asked
 * (usage, by whole days), so it ends once a page reaches a row older than this.
 */
async function readPages<E extends keyof typeof OWN_READ_LIMITS>(gateway: { read(endpoint: E, params: OwnReadParams): Promise<unknown> }, endpoint: E, params: OwnReadParams, olderThan?: number): Promise<Paged> {
  const { pageSize, pages } = OWN_READ_LIMITS[endpoint];
  const items: unknown[] = [];
  let total: number | null = null;
  for (let page = 1; page <= pages; page++) {
    const reply = pageOf(await gateway.read(endpoint, { ...params, page, pageSize }));
    items.push(...reply.items);
    total = reply.total ?? total;
    const ended = !reply.items.length
      || (olderThan !== undefined && reply.items.some(row => createdAt(row) < olderThan))
      || (total !== null ? items.length >= total : reply.pages !== null ? page >= reply.pages : reply.items.length < pageSize);
    if (ended) return { items, total, complete: true };
  }
  return { items, total, complete: false };
}

const UTC = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' });
const count = (value: number) => value.toLocaleString('en-US');
/** A time in words, as the notes say it: 28 Nov 2026, 10:26 UTC. */
export const utcText = (time: number) => `${UTC.format(time)} UTC`;
/** The oldest `created_at` among rows, in words. */
function oldest(rows: unknown[]): string {
  const first = rows.reduce<number>((min, row) => { const time = Date.parse(text(record(row).created_at)); return Number.isFinite(time) && time < min ? time : min; }, Infinity);
  return Number.isFinite(first) ? utcText(first) : 'the start of the window';
}

/** Where one list of a read started (ms), and whether it was read to its end. */
export type OwnListRead = { from: number; complete: boolean };
export type OwnReads = { usage: OwnListRead; requestErrors: OwnListRead | null; upstreamErrors: OwnListRead | null };

/** Where each traffic list starts (ms). Left out: the start of the 7 days. */
export type OwnTrafficFrom = { usage?: number; requestErrors?: number; upstreamErrors?: number };
type ListPayload = { items: unknown[]; total: number };

const asList = (paged: Paged): ListPayload => ({ items: paged.items, total: paged.total ?? paged.items.length });

/**
 * The traffic half of a read of your Sub2API as of `now`: its requests and,
 * while ops monitoring is on, its two failure lists, each from `from` (never
 * before the 7 days), page by page, newest first, up to OWN_READ_LIMITS.
 *
 * A refused failure list (OwnReadError) is left empty with a note, and its
 * `reads` entry is null, so its cursor does not move. Any other error,
 * including one from the requests, stops the read. The notes about lists cut
 * short or empty are given only for lists read from the start of the 7 days.
 *
 * readOwnPayloads uses it for its traffic, and the background reader on its
 * own (Stage 4), so both read traffic the same way.
 */
export async function readOwnTraffic(gateway: TrafficGateway, now: number, options: { from?: OwnTrafficFrom } = {}): Promise<{ payloads: { usage: ListPayload; requestErrors: ListPayload; upstreamErrors: ListPayload }; notes: OwnReadNote[]; reads: OwnReads }> {
  const windowStart = now - OWN_WINDOW_DAYS * DAY;
  const start = (from: number | undefined) => Math.max(windowStart, from ?? windowStart);
  const from = { usage: start(options.from?.usage), requestErrors: start(options.from?.requestErrors), upstreamErrors: start(options.from?.upstreamErrors) };
  const whole = (list: keyof typeof from) => from[list] <= windowStart;
  const notes: OwnReadNote[] = [];
  const note = (kind: OwnReadNote['kind'], text: string) => { notes.push({ kind, text }); };

  const read = await readPages(gateway, 'usage', { since: from.usage, until: now }, from.usage);
  // Usage is asked for by whole days: rows from before the read's start are dropped here.
  const usage = { ...read, items: read.items.filter(row => !(createdAt(row) < from.usage)) };
  if (!usage.complete && whole('usage')) {
    const of = usage.total !== null ? ` of about ${count(usage.total)}` : '';
    note('usage_capped', `Showing the last ${count(usage.items.length)}${of} requests of the last ${OWN_WINDOW_DAYS} days, since ${oldest(usage.items)}. Margins, health and days of balance left count only these.`);
  }

  const none: Paged = { items: [], total: 0, complete: true };
  let failuresOff = false;
  let retriedOff = false;
  const requestErrors = await optionalRead(() => readPages(gateway, 'requestErrors', { since: from.requestErrors, until: now }), error => {
    failuresOff = true;
    note('ops_monitoring_off', `Your Sub2API did not give its failed requests (it answered ${error.upstreamStatus}). It keeps them only while ops monitoring is on: turn it on in Sub2API to see failures, success rates and their causes here.`);
    return none;
  });
  const upstreamErrors = await optionalRead(() => readPages(gateway, 'upstreamErrors', { since: from.upstreamErrors, until: now }), error => {
    retriedOff = true;
    if (!failuresOff) note('retried_off', `Your Sub2API did not give the provider failures it retried on another account (it answered ${error.upstreamStatus}), so those are not counted.`);
    return none;
  });
  if (!failuresOff && !requestErrors.items.length && whole('requestErrors')) note('no_failures', `Your Sub2API reported no failed requests in the last ${OWN_WINDOW_DAYS} days. It keeps them only while ops monitoring is on, so check that it is on if that looks wrong.`);
  if (!requestErrors.complete && whole('requestErrors')) note('failures_capped', `Showing the last ${count(requestErrors.items.length)} failed requests, since ${oldest(requestErrors.items)}.`);
  if (!upstreamErrors.complete && whole('upstreamErrors')) note('retried_capped', `Showing the last ${count(upstreamErrors.items.length)} provider failures, since ${oldest(upstreamErrors.items)}.`);

  return {
    payloads: { usage: asList(usage), requestErrors: asList(requestErrors), upstreamErrors: asList(upstreamErrors) },
    notes,
    reads: {
      usage: { from: from.usage, complete: usage.complete },
      requestErrors: failuresOff ? null : { from: from.requestErrors, complete: requestErrors.complete },
      upstreamErrors: retriedOff ? null : { from: from.upstreamErrors, complete: upstreamErrors.complete },
    },
  };
}

/** A read your Sub2API may refuse (OwnReadError): `fallback` answers instead. Any other error travels on. */
async function optionalRead<T>(read: () => Promise<T>, fallback: (error: OwnReadError) => T): Promise<T> {
  try { return await read(); } catch (error) {
    if (error instanceof OwnReadError) return fallback(error);
    throw error;
  }
}

/**
 * Every reply normalizeOwn needs for one snapshot of your Sub2API as of `now`,
 * under the endpoint keys, and what could not be read in full, in plain words:
 * - lists are read page by page, newest first, up to OWN_READ_LIMITS;
 * - catalogue prices are read for the models only the catalogue prices, and
 *   composite routes for each group, a few at a time;
 * - the failure lists are kept only while ops monitoring is on: when Sub2API
 *   refuses them, failures are left empty with a note, and so are billing
 *   snapshots and composite routes a Sub2API does not keep.
 * A 423 (compliance notice) or a failed read of groups, channels, accounts or
 * requests stops the read.
 *
 * Live mode reads traffic incrementally (traffic.ts): `from` says where each
 * list starts (ms; the start of the 7 days when left out), and `earlier`
 * names models used in traffic kept from before, which may need a catalogue
 * price too. `reads` says where each list started and whether it was read to
 * the end (null: Sub2API refused it). The notes about lists cut short or
 * empty are given only for lists read from the start of the 7 days; for the
 * others, what the rolling store keeps decides them.
 */
export async function readOwnPayloads(gateway: OwnGateway, now: number, options: { from?: OwnTrafficFrom; earlier?: UsedModel[] } = {}): Promise<{ payloads: Record<string, unknown>; notes: OwnReadNote[]; reads: OwnReads }> {
  const window = { since: now - OWN_WINDOW_DAYS * DAY, until: now };

  const groups = await gateway.read('groups', window);
  const channels = await readPages(gateway, 'channels', window);
  const accounts = await readPages(gateway, 'accounts', window);
  const billingRates = await optionalRead(() => gateway.read('billingRates', window), () => []);
  const groupIds = pageOf(groups).items.map(group => text(record(group).id)).filter(Boolean);
  const composite = await eachLimited(groupIds, groupId => optionalRead(() => gateway.read('compositeRoutes', { ...window, groupId }), () => []));

  // The traffic half, the same read the background reader makes (Stage 4).
  const traffic = await readOwnTraffic(gateway, now, options.from ? { from: options.from } : {});

  const payloads: Record<string, unknown> = {
    groups, channels: asList(channels), accounts: asList(accounts), billingRates,
    compositeRoutes: Object.fromEntries(groupIds.map((groupId, index) => [groupId, composite[index]])),
    ...traffic.payloads,
  };
  const models = catalogueModels(payloads, options.earlier);
  const prices = await eachLimited(models, model => optionalRead(() => gateway.read('catalogue', { ...window, model }), () => ({ found: false })));
  payloads.catalogue = Object.fromEntries(models.map((model, index) => [model, prices[index]]));
  return { payloads, notes: traffic.notes, reads: traffic.reads };
}

/**
 * The part of FakeSub2Api (fixtures/fake-sub2api.ts) a demo gateway reads
 * from: its groups and accounts over the sample payloads, a counter that
 * moves with every change to them, and its requests (the group check).
 */
export type SampleSub2ApiState = {
  overlay(payloads: Record<string, unknown>): Record<string, unknown>;
  readonly revision: number;
  request(method: HttpMethod, path: string, body?: unknown): Promise<unknown>;
};

/**
 * Demo mode: a sample Sub2API, nothing contacted. It answers each read from
 * the sample payloads as of the read's `until`, page by page.
 *
 * Given the demo's FakeSub2Api (`sub2api`), its groups and accounts come from
 * that fake, so what the executor writes through it shows in the next read
 * (design 12). Without one (tests that only read), the sample as it is.
 */
export class DemoOwnGateway implements OwnGateway {
  private base?: { now: number; payloads: Record<string, unknown> };
  private current?: { now: number; revision: number; payloads: Record<string, unknown> };
  /** Without a FakeSub2Api of the demo's: one of its own, made on the first group check, that only answers those. */
  private checker?: SampleSub2ApiState;

  constructor(private readonly sub2api?: SampleSub2ApiState) {}

  /** The group check, answered by the sample Sub2API as Sub2API 0.2.26 answers it (FakeSub2Api). */
  async groupPreview(accountId: number): Promise<unknown> {
    const fake = this.sub2api ?? (this.checker ??= new FakeSub2Api());
    return fake.request('POST', GROUP_CHECK_PATH, { account_id: groupCheckId(accountId) });
  }

  private at(now: number): Record<string, unknown> {
    const revision = this.sub2api?.revision ?? 0;
    if (this.current && this.current.now === now && this.current.revision === revision) return this.current.payloads;
    if (this.base?.now !== now) this.base = { now, payloads: ownPayloads(now) };
    const payloads = this.sub2api ? this.sub2api.overlay(this.base.payloads) : this.base.payloads;
    this.current = { now, revision, payloads };
    return payloads;
  }

  async read(endpoint: OwnEndpointKey, params: OwnReadParams = {}): Promise<unknown> {
    const payloads = this.at(Number(params.until ?? Date.now()));
    switch (endpoint) {
      case 'catalogue': return record(payloads.catalogue)[params.model ?? ''] ?? { code: 0, message: 'success', data: { found: false } };
      case 'compositeRoutes': return record(payloads.compositeRoutes)[params.groupId ?? ''] ?? { code: 0, message: 'success', data: [] };
      case 'channels': case 'accounts': case 'usage': case 'requestErrors': case 'upstreamErrors':
        return pageSample(payloads[endpoint], params.page ?? 1, params.pageSize ?? Infinity);
      default: return payloads[endpoint];
    }
  }
}

/**
 * Live mode: your Sub2API through the signed-in administrator's session
 * (`adminRead`), GET only, the path built from the endpoint's name and typed
 * parameters (`ownPath`). Its errors are converted by `ownReadError`. Without
 * a reader (no request behind it) it cannot read. With `groupCheck` (app.ts)
 * it also makes the group check, its one POST, whose errors group-check.ts
 * reads; without one, no account is checked.
 */
export class LiveOwnGateway implements OwnGateway {
  readonly groupPreview?: (accountId: number, options?: { timeoutMs?: number }) => Promise<unknown>;

  constructor(private readonly adminRead?: AdminRead, groupCheck?: AdminGroupCheck) {
    if (groupCheck) this.groupPreview = async (accountId, options) => groupCheck(groupCheckId(accountId), { timeoutMs: Math.min(GROUP_CHECK_TIMEOUT_MS, options?.timeoutMs ?? GROUP_CHECK_TIMEOUT_MS) });
  }

  async read(endpoint: OwnEndpointKey, params: OwnReadParams = {}): Promise<unknown> {
    if (!this.adminRead) throw new UpstreamsError(503, 'OWN_READER_MISSING', 'Your Sub2API is read with a signed-in administrator’s session, and there is none here.');
    try { return await this.adminRead(ownPath(endpoint, params)); }
    catch (error) { throw ownReadError(error, endpoint); }
  }
}
