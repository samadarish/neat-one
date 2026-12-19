import type { AccountKey, AccountKeyInput, ChangeEffect, ChangePlan, ChangeRequest, ChangeStep, CompareReport, CompareView, OverviewCompare, OverviewPriceDetail, DashboardSettings, ErrorReport, HealthReport, HealthWindow, MarginReport, OwnAccount, OwnBackground, OwnPlatform, Platform, PriceChange, PriceComponents, ProviderKey, ProviderVerdict, RoutingInput, Runway, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import type { OwnReadNote } from '@kineticrouter/portal-contract/upstreams';
import { healthReport, errorReport, compareReport, compareView, compareKey, notInCatalogId, modelKey, matchCatalogModel, revenuePerCredit, scalePrices, joinKey, marginReport, normalizeOwn, ownEndpoints, ownFailures, ownUsage, type OwnUsage, type OwnSnapshot, matchAccounts, routeGroup, routingFromSub2Api, type ProviderRef, runways, providerVerdicts, hostOf, originOf, trafficOf, BUCKET_MS, bucketStart, matchAccountKeys, withAccountKeys, keyLogGroups, type AccountKeyMatch, type GroupCheck, type GroupEvidence, type KeyCoverage, type KeyEvidence, type OwnAccountRaw, unknownCostOf } from '@kineticrouter/upstream-client';
import { logger } from '../logger.js';
import { KeyedLock } from './context.js';
import { ownAccountGroups } from './fixtures/own.js';
import { GROUP_CHECKS_AT_ONCE, GROUP_CHECKS_PER_READ, GROUP_CHECK_BUDGET_MS, GROUP_CHECK_MIN_START_MS, GROUP_CHECK_MISSING_PAUSE_MS, canGroupCheck, groupCheckFailure, groupChecksDue, nextGroupCheck, readGroupCheckReply, type DueCheck } from './group-check.js';
import { DemoOwnGateway, GROUP_CHECK_TIMEOUT_MS, OWN_READ_LIMITS, OWN_WINDOW_DAYS, isSessionFailure, readOwnPayloads, utcText, type AdminGroupCheck, type AdminRead, type OwnGateway, type OwnListRead, type OwnReads } from './own-gateway.js';
import { READ_OVERLAP_MS, nextReadFrom, trafficSnapshot, type OwnTraffic, type OwnTrafficBatch, type TrafficCursor } from './traffic.js';
import { STALLED_AFTER_MS } from './schedule.js';
import { applyOps, buildPlan, modelsRemovedHere, type PlanContext } from './plan.js';
import { UpstreamsError } from './errors.js';
import type { ProviderData, UpstreamService } from './service.js';
import { canonical } from './price-history.js';
import type { AccountKeyChoice, BackgroundFailure, BackgroundStatus, ChangeRecord, MadeItem, MadeRecord, OwnerChoices, UpstreamStore } from './store.js';
import type { OwnStatus } from '@kineticrouter/upstream-client';
import { isRef, newChangeId, newRunId, planHash, scrub, toWireId, type AllowList, type Op, type OwnWire, type Ref } from './ops.js';
import { readOwnStatus } from './own-writer.js';

/**
 * What a failed key match logs, from an allowlist: the error's class name, a
 * short code, and only the engine's own message (a bug here), scrubbed as
 * executor.ts scrubs step messages. Any other message may quote a reply of a
 * panel or of your Sub2API, so it is left out.
 */
export function keyMatchFailure(error: unknown): { name: string; code?: string; message?: string } {
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(error.name) ? error.name : 'Error';
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(error.code) ? error.code : undefined;
  const engine = error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError;
  return { name, ...(code ? { code } : {}), ...(engine ? { message: scrub(error.message, [], 160) } : {}) };
}

/** The log line of a failed key match (worked out again at the next read). */
export function logKeyMatchFailure(error: unknown): void {
  logger.warn({ scope: 'upstreams-keys', failure: keyMatchFailure(error) }, 'Matching accounts to provider keys failed');
}

/**
 * What a Stage 3 plan is worked out from (changes.ts): the plan context and
 * your Sub2API as read, and the cost of each model once some ops ran.
 */
export type ChangeWorld = {
  context: PlanContext;
  own: OwnSnapshot;
  accounts: OwnAccount[];
  /** Each model's cost and margin before and after `ops` (new accounts named by `idOf`), for the models in `affected`. */
  effects(ops: Op[], idOf: (ref: Ref) => string, affected: Array<{ groupId: string; model: string }>): ChangeEffect[];
};

/**
 * What changes.ts adds to a plan context: trial mode, the models this
 * dashboard took out of accounts and has not put back, and whether set-ups
 * are switched on (UPSTREAMS_WRITE_KINDS; left out: on).
 */
export type ChangeExtras = { allow?: AllowList; removed?: Array<{ accountId: string; model: string }>; setupAllowed?: boolean; panelPlatforms?: Platform[] };

/**
 * A made item of Stage 3 as the account matcher takes what was made here:
 * the account (with its provider group) and its key. Items without an
 * account, or removed, give none.
 */
export function madeRecordOf(item: MadeItem): MadeRecord | undefined {
  if (!item.accountId || (item.state !== 'account' && item.state !== 'key')) return undefined;
  const group = item.data.providerGroup ?? '';
  return {
    account: {
      id: item.accountId, name: item.data.accountName ?? item.accountId, platform: item.data.platform ?? '', baseUrl: item.data.baseUrl ?? '', groupId: item.data.groupId ?? '',
      upstreamId: item.upstreamId, group, keyId: item.keyId ?? '', models: Object.keys(item.data.asCreated?.modelMapping ?? {}), createdAt: item.data.createdAt,
      priority: item.data.asCreated?.priority ?? null,
    },
    key: { id: item.keyId ?? '', upstreamId: item.upstreamId, group, name: item.data.keyName ?? '', hint: item.data.keyHint ?? '' },
  };
}

/** An OwnWire that only reads, through an administrator's AdminRead (status reads for the fact strip). */
const readingWire = (read: AdminRead): OwnWire => ({
  request: (method, path) => method === 'GET' ? read(path) : Promise.reject(new UpstreamsError(403, 'READ_ONLY', 'Only reads are made here.')),
});

const DAYS = 7;
/** How old a read of your Sub2API may be, in live mode, before a page that needs it reads it again. */
export const OWN_MAX_AGE_MS = 60_000;
/**
 * Matching accounts to keys compares your requests and the providers' logs of
 * this long before your Sub2API was read: it keeps requests one by one for
 * the newest half hour (upstream-client RAW_KEEP_MS), and a provider logs a
 * request up to 2 minutes either side of it (KEY_MATCH_SECONDS).
 */
export const KEY_MATCH_LOGS_MS = 40 * 60_000;
/** How often your Sub2API's version, run mode and session binding are read again (they change only with an upgrade or a setting). */
export const STATUS_MAX_AGE_MS = 10 * 60_000;

/** Which key each of your accounts uses, and the keys each provider's logs show: GET …/own/account-keys. */
export type AccountKeysView = {
  accounts: Array<{ accountId: string; accountName: string; upstreamId: string | null; key: AccountKey | null }>;
  providers: Array<{ upstreamId: string; upstreamName: string; keys: ProviderKey[] }>;
};

/** Everything an OwnService and the copies withReader() makes of it share. All mutable state lives here. */
type Shared = {
  snapshot?: OwnSnapshot;
  /** When the snapshot was read: ms, and as ISO time. */
  readTime: number;
  syncedAt: string;
  /** The read in progress, and the reader it reads with. Every caller that needs a read meanwhile waits for this one. */
  reading?: { promise: Promise<void>; reader: AdminRead | undefined };
  /** One change at a time: applies, undos and choices load, change and save the same state. */
  lock: KeyedLock;
  /**
   * Your Sub2API's accounts matched to providers, worked out once per
   * snapshot, providers, choices and what is known of their keys (picture()):
   * the few latest, for the snapshot in hand.
   */
  accounts?: { own: OwnSnapshot; byKey: Map<string, OwnAccount[]> };
  /** Your accounts matched to provider keys, worked out once per snapshot and provider syncs (keyMatches()). */
  keys?: { own: OwnSnapshot; key: string; matches: Promise<AccountKeyMatch[]> };
  /** The last matches worked out, used while working them out again fails. */
  lastMatches?: AccountKeyMatch[];
  /** Live mode: the rolling store's traffic as last read here, and the time of that read (ms). */
  traffic?: { through: number; traffic: OwnTraffic };
  /** Your Sub2API's version, run mode and session binding (live mode), and when they were read (ms): again every STATUS_MAX_AGE_MS. */
  status?: OwnStatus;
  statusAt?: number;
  /**
   * The last provider group Sub2API's billing check named for each account. A
   * change of an account's credentials (an address switch) clears Sub2API's
   * stored result until its next check (C12): meanwhile this one is shown.
   */
  billingGroups: Map<string, string>;
  /** A change was made since the snapshot was read: the next page reads your Sub2API again. */
  stale?: boolean;
  /** Accounts whose group check is being asked now: never two at once. */
  checking: Set<string>;
  /** Your Sub2API showed it has no group check: none is asked until then (ms). */
  checksPausedUntil?: number;
  /** Matching after a provider sync is running (matchAfterSync); `matchAgain`: another sync ended meanwhile, so it runs once more. */
  matching?: boolean;
  matchAgain?: boolean;
  /** Stage 4: the background status as last read from the store, and when (ms): read again after BACKGROUND_STATUS_MAX_AGE_MS. */
  backgroundStatus?: { at: number; value: Promise<BackgroundStatus> };
  /** The last picture worked out, with what it was worked out from (pictureOf): a call that finds none of it changed gets the same one. */
  picture?: { key: PictureKey; picture: Picture };
  /** Only the dashboard reports can join this pending store read. */
  readingReports?: { own: OwnSnapshot; result: Promise<Picture> };
  /** The reports worked out from each picture (report()). A new picture starts with none, so a change never shows an old report. */
  reports: WeakMap<Picture, Reports>;
};

/**
 * How long the reports worked out from one picture serve calls that give no
 * time of their own (ms): the Overview's reads, sent at once, then share one
 * time and each report is worked out once. A picture is new whenever your
 * Sub2API is read again or anything it is worked out from changed.
 */
export const REPORT_REUSE_MS = 10_000;
/** Reports kept per picture at most (each window, each time a call gave). */
const REPORTS_KEPT = 24;
/** The time of a report that takes none (the comparison, the providers' error logs). */
const TIMELESS = 0;
/** The reports of one picture: the time calls without one share (`at`), and each report by name and time. */
type Reports = { at: number; byKey: Map<string, unknown> };

/** Stage 4: how long a read of the background status serves the pages. */
export const BACKGROUND_STATUS_MAX_AGE_MS = 30_000;

/**
 * One read of your Sub2API's traffic as the rolling store takes it
 * (traffic.ts): each list with the time it was asked from and whether it
 * came in full. A failure list that was not read (`reads` null: ops
 * monitoring off, or refused) is left out, so its cursor stays. The signed-in
 * read and the background reader (background-reader.ts) both add their reads
 * this way, so the two give the same rows the same ids. `usage`: the
 * requests already parsed from `payloads` (left out: parsed here).
 */
export function trafficBatch(payloads: Record<string, unknown>, reads: OwnReads, now: number, usage: OwnUsage[] = ownUsage(payloads)): OwnTrafficBatch {
  const failures = ownFailures(payloads);
  const list = <T>(rows: T[], range: OwnListRead) => ({ rows, from: iso(range.from), complete: range.complete });
  return {
    now: iso(now), usage: list(usage, reads.usage),
    ...(reads.requestErrors ? { requestErrors: list(failures.requestErrors, reads.requestErrors) } : {}),
    ...(reads.upstreamErrors ? { upstreamErrors: list(failures.upstreamErrors, reads.upstreamErrors) } : {}),
  };
}

/** Why background reading of your Sub2API fails, in plain words (the status row keeps only the kind and status). */
export function backgroundFailureText(failure: BackgroundFailure): string {
  const code = failure.status === null ? '' : ` (${failure.status})`;
  switch (failure.kind) {
    case 'key_refused': return `Your Sub2API refused the key${code}.`;
    case 'key_not_allowed': return `The key is not allowed to read requests${code}.`;
    case 'compliance': return 'Sub2API wants the key’s admin to accept its compliance notice.';
    case 'storage': return 'The dashboard’s storage is unavailable.';
    case 'unreachable': return failure.status === null || failure.status === 502 || failure.status === 503 || failure.status === 504
      ? `Your Sub2API did not answer${code}.`
      : `Your Sub2API answered with an error${code}.`;
  }
}

/** A failure list the key could not read, in plain words; null when it read both. */
export function opsRefusedText(refused: BackgroundStatus['own']['opsRefused']): string | null {
  const lists = ([['failed requests', refused.requestErrors], ['provider failures', refused.upstreamErrors]] as Array<[string, number | null]>)
    .filter((entry): entry is [string, number] => entry[1] !== null);
  if (!lists.length) return null;
  const what = lists.length === 2 && lists[0]![1] === lists[1]![1]
    ? `${lists[0]![0]} or ${lists[1]![0]} (${lists[0]![1]})`
    : lists.map(([name, status]) => `${name} (${status})`).join(' or ');
  // 403 and 404: ops monitoring is off, or a scoped key may not read ops; anything else is a failure of this read only.
  return lists.every(([, status]) => status === 403 || status === 404)
    ? `The key could not read ${what}: ops monitoring may be off, or the key is not allowed to read them.`
    : `The key could not read ${what}: your Sub2API did not give them this time, so they are read again next time.`;
}

/**
 * Background reading of your Sub2API as the page shows it (Stage 4), from
 * the status the runner keeps. `own`: an admin key is set (meta.backgroundOwn).
 * Stalled: no heartbeat for STALLED_AFTER_MS, counted only once this server
 * has run that long, so a restart is not reported. A runner without the
 * key (`readsOwn` false) reads nothing, so what `own` says then is stale.
 */
export function ownBackground(status: BackgroundStatus, options: { own: boolean; now: number; startedAt: number }): OwnBackground {
  const { now } = options;
  const runnerAt = status.runnerAt;
  const beat = runnerAt ? Date.parse(runnerAt) : NaN;
  const stalled = now - options.startedAt >= STALLED_AFTER_MS && (!Number.isFinite(beat) || now - beat > STALLED_AFTER_MS);
  if (!options.own) return { stalled, runnerAt, own: 'off', lastReadAt: null, failingSince: null, message: null, opsMessage: null };
  if (status.readsOwn === false) {
    return {
      stalled, runnerAt, own: 'failing', lastReadAt: status.own.lastOkAt, failingSince: null,
      message: 'The server running background work has no SUB2API_ADMIN_API_KEY, so it does not read your Sub2API.', opsMessage: null,
    };
  }
  const failure = status.own.failure;
  return {
    stalled, runnerAt, own: failure ? 'failing' : 'ok',
    lastReadAt: status.own.lastOkAt,
    failingSince: failure ? status.own.failingSince : null,
    message: failure ? backgroundFailureText(failure) : null,
    // A failing read says nothing new about the failure lists.
    opsMessage: failure ? null : opsRefusedText(status.own.opsRefused),
  };
}

const DAY = 86_400_000;
const iso = (time: number) => new Date(time).toISOString();
const count = (value: number) => value.toLocaleString('en-US');
/** Notes of a read that hold whatever the rolling store keeps; the others are worked out from what it keeps. */
const READ_NOTES = new Set<OwnReadNote['kind']>(['ops_monitoring_off', 'retried_off']);
/** The lists the rolling store keeps, each with its own cursor. */
const TRAFFIC_LISTS = ['usage', 'requestErrors', 'upstreamErrors'] as const;

/**
 * What the rolling store cannot show in full, in plain words: a list kept
 * complete only from a later time than the start of the 7 days (a read
 * stopped at its limit), and no failures kept at all.
 */
function trafficNotes(traffic: OwnTraffic, reads: OwnReads, now: number): OwnReadNote[] {
  const notes: OwnReadNote[] = [];
  const weekStart = now - OWN_WINDOW_DAYS * DAY;
  // A gap shorter than a bucket is no gap: the 7 days start inside the oldest bucket kept.
  const gap = (cursor: TrafficCursor | undefined) => cursor && Date.parse(cursor.coveredFrom) > weekStart + BUCKET_MS ? Date.parse(cursor.coveredFrom) : null;
  const limit = (list: keyof typeof OWN_READ_LIMITS) => count(OWN_READ_LIMITS[list].pageSize * OWN_READ_LIMITS[list].pages);
  const usage = gap(traffic.cursors.usage);
  if (usage !== null) notes.push({ kind: 'usage_capped', text: `Requests are counted from ${utcText(usage)} on: a read of your Sub2API stopped at its limit of ${limit('usage')} requests, so older ones of the last ${OWN_WINDOW_DAYS} days are missing until ${utcText(usage + OWN_WINDOW_DAYS * DAY)}. Margins, health and days of balance left count only these.` });
  if (reads.requestErrors) {
    const failures = gap(traffic.cursors.requestErrors);
    if (failures !== null) notes.push({ kind: 'failures_capped', text: `Failed requests are counted from ${utcText(failures)} on: a read stopped at its limit of ${limit('requestErrors')}, so older ones are missing.` });
    if (!traffic.requestErrors.length) notes.push({ kind: 'no_failures', text: `Your Sub2API reported no failed requests in the last ${OWN_WINDOW_DAYS} days. It keeps them only while ops monitoring is on, so check that it is on if that looks wrong.` });
  }
  if (reads.upstreamErrors) {
    const retried = gap(traffic.cursors.upstreamErrors);
    if (retried !== null) notes.push({ kind: 'retried_capped', text: `Provider failures are counted from ${utcText(retried)} on: a read stopped at its limit of ${limit('upstreamErrors')}, so older ones are missing.` });
  }
  return notes;
}

/** What every report is built from, loaded once per call. */
type Picture = {
  own: OwnSnapshot;
  readAt: string;
  providers: ProviderData[];
  settings: DashboardSettings;
  choices: OwnerChoices;
  /** What changes made here (keys, accounts, leftovers). */
  madeItems: MadeItem[];
  /** The same, as the account matcher takes them: an account made here buys from the provider group it was made for. */
  matchMade: MadeRecord[];
  refs: ProviderRef[];
  /** Your accounts matched to provider keys (keyMatches()). */
  matches: AccountKeyMatch[];
  /** What your Sub2API's group check last answered for each account (group-check.ts). */
  checks: GroupCheck[];
  /** Your accounts, each with its provider, group and key. */
  accounts: OwnAccount[];
  /** Stage 4: background reading of your Sub2API, only while background work is on (OwnServiceOptions.background). */
  background?: OwnBackground;
};

/**
 * What a picture is worked out from: the read of your Sub2API, the providers
 * (service.ts providers() hands out the same array while none changed), the
 * key matches (the same array while they hold), and, as text, the settings,
 * choices, things made here, group checks and background status.
 */
type PictureKey = { own: OwnSnapshot; readAt: string; readTime: number; providers: ProviderData[]; matches: AccountKeyMatch[]; text: string };
const samePicture = (left: PictureKey, right: PictureKey) => left.own === right.own && left.readAt === right.readAt && left.readTime === right.readTime
  && left.providers === right.providers && left.matches === right.matches && left.text === right.text;

/** What the section tabs' counts are worked out from (summary.ts): the same reports the pages get from the same picture. */
export type SummaryReports = {
  providers: ProviderData[]; accounts: OwnAccount[]; groups: number; background?: OwnBackground; now: number;
  margins: MarginReport; compare: CompareReport; changes: PriceChange[]; health: HealthReport; errors: ErrorReport; runway: Runway[];
};

/** The group checks as matchAccounts takes them, by account id. */
const checkEvidence = (checks: GroupCheck[]): Record<string, GroupEvidence> => Object.fromEntries(checks.map(check => [check.accountId, { check }]));
/** Kinds of picture the matched accounts are kept for at once (shared.accounts): without and with the keys' logs, and a choice or two. */
const ACCOUNT_CACHE = 4;

export type OwnServiceOptions = {
  /**
   * How your Sub2API is read, given the reader of the request that needs it
   * and its group check (both undefined outside a request). Left out (tests):
   * the sample Sub2API kept with this service's store, so services that share
   * a store share it too, as two BFF processes share one Sub2API.
   */
  gateway?: (read?: AdminRead, check?: AdminGroupCheck) => OwnGateway;
  /** Demo mode: start from the sample account choices. Default: on without `gateway`. */
  demo?: boolean;
  /** How old the snapshot may be before a page that needs it reads it again. Default: 60 s in live mode; in demo mode only "Read again" reads. */
  maxAgeMs?: number;
  /** Your Sub2API's address, shown on its page (live mode). */
  baseUrl?: string;
  /** The clock: when a read is due, and what it reads up to. Tests only. */
  now?: () => number;
  /**
   * Stage 4: background work is on (meta.background), so your Sub2API's page
   * says how background reading goes; `own`: an admin key is set
   * (meta.backgroundOwn). Left out: off, and nothing of it is shown.
   */
  background?: { own: boolean };
};

/** The sample Sub2API that goes with a store when none is given (tests). */
const sampleSub2Apis = new WeakMap<UpstreamStore, DemoOwnGateway>();
function sampleSub2Api(store: UpstreamStore): DemoOwnGateway {
  let gateway = sampleSub2Apis.get(store);
  if (!gateway) sampleSub2Apis.set(store, gateway = new DemoOwnGateway());
  return gateway;
}

/**
 * Your own Sub2API: its groups and selling prices, its upstream accounts, and
 * the margin on every group and model. Read through an OwnGateway: in live
 * mode with the signed-in administrator's own session, handed over per
 * request with `withReader`. A page that needs it reads it when there is no
 * read yet or the last is older than a minute, one read at a time. Live
 * mode reads only the traffic that is new each time and keeps the week in
 * the rolling store (traffic.ts); the engines count its 10-minute totals as
 * they count requests (upstream-client rollup.ts).
 *
 * Who serves each model is what your Sub2API says: its Model Routing rules,
 * the accounts' model lists, whether they can be scheduled.
 *
 * Which provider group each account buys from (upstream-client
 * matchAccount): Sub2API's billing snapshot or its group check of the key
 * (asked after each read, group-check.ts), your choice, the key's requests in
 * the provider's logs, or the panel's only group.
 *
 * Changes (an address switch, who serves a model, a new account for a
 * provider) are worked out from what it reads here (`changeWorld`) and made
 * by changes.ts through the executor. Your choices are kept in the store.
 */
export class OwnService {
  private readonly gateways: (read?: AdminRead, check?: AdminGroupCheck) => OwnGateway;
  private readonly demoMode: boolean;
  private readonly maxAgeMs: number;
  private readonly baseUrl: string;
  private readonly clock: () => number;
  private readonly shared: Shared;
  /** The reader of the request this copy serves (withReader). */
  private reader?: AdminRead;
  /** Its group check (withReader). */
  private checker?: AdminGroupCheck;
  /** Stage 4 (OwnServiceOptions.background). */
  private readonly background?: { own: boolean };
  /** When this service was made (ms): background work counts as stalled only once it has run STALLED_AFTER_MS. */
  private readonly startedAt: number;

  constructor(private readonly upstreams: UpstreamService, private readonly latencyMs: () => number = () => 500 + Math.random() * 600, options: OwnServiceOptions = {}) {
    this.gateways = options.gateway ?? (() => sampleSub2Api(upstreams.store));
    this.demoMode = options.demo ?? !options.gateway;
    this.maxAgeMs = options.maxAgeMs ?? (this.demoMode ? Infinity : OWN_MAX_AGE_MS);
    this.baseUrl = options.baseUrl ?? '';
    this.clock = options.now ?? Date.now;
    if (options.background) this.background = { own: options.background.own };
    this.startedAt = this.clock();
    this.shared = { readTime: 0, syncedAt: '', lock: new KeyedLock(), billingGroups: new Map(), checking: new Set(), reports: new WeakMap() };
    // After a provider sync its logs may hold requests your Sub2API's last read has one by one: match them while it does.
    upstreams.onSynced(() => { this.invalidateReportRead(); void this.matchAfterSync(); });
  }

  /**
   * The same service for one request: when it reads your Sub2API, it reads
   * (and makes the group checks, `check`) with this administrator's session.
   * Everything else is shared with the service it came from.
   */
  withReader(read: AdminRead, check?: AdminGroupCheck): OwnService {
    return Object.assign(Object.create(OwnService.prototype) as OwnService, this, { reader: read, checker: check });
  }

  private get store() {
    return this.upstreams.store;
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    return this.shared.lock.run('own', task);
  }

  // ---------------------------------------------------------------- Reading

  /** Reads your Sub2API again ("Read again"), as of `now`. */
  async refresh(now = this.clock(), instant = false): Promise<void> {
    const delay = instant ? 0 : this.latencyMs();
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    await this.readShared(now);
  }

  /**
   * One read at a time: a caller that comes while one runs waits for it. A
   * read started for another request fails for that request's administrator
   * when it fails because of their session (signed out, compliance notice
   * not accepted, no longer an administrator): this caller then reads again
   * with its own, so it never gets another administrator's sign-out.
   */
  private async readShared(now: number, checks = true): Promise<void> {
    const shared = this.shared;
    for (;;) {
      const current = shared.reading;
      if (!current) {
        const reading: NonNullable<Shared['reading']> = { reader: this.reader, promise: this.read(now, checks).finally(() => { if (shared.reading === reading) shared.reading = undefined; }) };
        shared.reading = reading;
        return reading.promise;
      }
      if (current.reader === this.reader) return current.promise;
      try {
        await current.promise;
        return;
      } catch (error) {
        if (!isSessionFailure(error)) throw error;
      }
    }
  }

  /** One read of your Sub2API; `checks`: then the group checks due (group-check.ts), which a change's fresh read leaves for the next page. */
  private async read(now: number, checks: boolean): Promise<void> {
    const gateway = this.gateways(this.reader, this.checker);
    const read = this.demoMode ? await this.readWhole(gateway, now) : await this.readRolling(gateway, now);
    const snapshot = this.withBillingGroups(read);
    this.shared.snapshot = snapshot;
    this.shared.readTime = now;
    this.shared.syncedAt = new Date(now).toISOString();
    this.shared.stale = false;
    if (checks) await this.checkGroups(gateway, snapshot, now);
  }

  // ---------------------------------------------------------------- Which group each account's key is in (group-check.ts)

  /**
   * Asks your Sub2API which provider group the keys of hand-made accounts at
   * Sub2API providers are in (group-check.ts), after a read of it and inside
   * the same request, with the same administrator's session: at most
   * GROUP_CHECKS_PER_READ accounts, GROUP_CHECKS_AT_ONCE at a time, every
   * check over within GROUP_CHECK_BUDGET_MS; the rest are asked after the
   * next reads. Answers are kept in the store; those of accounts that are
   * gone are forgotten. Your own session ending (401) or the compliance
   * notice (423) fails the read as any read's would; anything else is kept as
   * the account's answer.
   */
  private async checkGroups(gateway: OwnGateway, own: OwnSnapshot, now: number): Promise<void> {
    const ask = gateway.groupPreview?.bind(gateway);
    if (!ask) return;
    const shared = this.shared;
    const [providers, choices, madeItems, stored] = await Promise.all([this.upstreams.providers(), this.choices(), this.store.listMadeItems(), this.store.readGroupChecks()]);
    const live = new Set(own.accounts.map(account => account.id));
    const gone = stored.filter(check => !live.has(check.accountId)).map(check => check.accountId);
    if (gone.length) await this.store.saveGroupChecks([], gone);
    if (shared.checksPausedUntil !== undefined && now < shared.checksPausedUntil) return;
    const refs = this.refsOf(providers);
    const made = madeItems.map(madeRecordOf).filter((record): record is MadeRecord => Boolean(record));
    const due = groupChecksDue({
      accounts: this.sharedAccounts(own, choices, made, refs, checkEvidence(stored)), raw: own.accounts,
      providers: providers.map(({ upstream, groups }) => ({ upstreamId: upstream.id, platform: upstream.platform, groups: groups.length })),
      checks: stored, busy: shared.checking, now, limit: GROUP_CHECKS_PER_READ,
    });
    if (!due.length) return;
    const previous = new Map(stored.map(check => [check.accountId, check]));
    const deadline = Date.now() + GROUP_CHECK_BUDGET_MS;
    let next = 0;
    let stop = false;
    let thrown: { error: unknown } | undefined;
    const worker = async () => {
      while (!stop && next < due.length) {
        const left = deadline - Date.now();
        if (left < GROUP_CHECK_MIN_START_MS) return;
        const item = due[next++]!;
        if (shared.checking.has(item.account.id)) continue;
        shared.checking.add(item.account.id);
        try {
          const outcome = await this.checkGroup(ask, item, Math.min(GROUP_CHECK_TIMEOUT_MS, left), previous.get(item.account.id), now);
          if (outcome === 'all') shared.checksPausedUntil = now + GROUP_CHECK_MISSING_PAUSE_MS;
          if (outcome) stop = true;
        } catch (error) {
          thrown ??= { error };
          stop = true;
        } finally {
          shared.checking.delete(item.account.id);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(GROUP_CHECKS_AT_ONCE, due.length) }, worker));
    if (thrown) throw thrown.error;
  }

  /**
   * One group check, kept in the store. Returns whether the checks of this
   * read stop (`read`), or stop for a while (`all`: your Sub2API has no group
   * check); throws on your own session's end.
   */
  private async checkGroup(ask: NonNullable<OwnGateway['groupPreview']>, { account, upstreamId }: DueCheck, timeoutMs: number, before: GroupCheck | undefined, now: number): Promise<'read' | 'all' | undefined> {
    const kept = { accountId: account.id, upstreamId, at: new Date(now).toISOString(), fingerprint: { baseUrl: account.baseUrl, updatedAt: account.updatedAt ?? null } };
    let answer: Omit<GroupCheck, 'failures' | 'lastFound'>;
    let stop: 'read' | 'all' | undefined;
    try {
      answer = { ...kept, ...readGroupCheckReply(await ask(toWireId(account.id), { timeoutMs })), reason: null };
    } catch (error) {
      const failure = groupCheckFailure(error, { timeoutMs });
      if (failure.outcome === 'retry') return undefined;
      if (failure.outcome === 'gone') { await this.store.saveGroupChecks([], [account.id]); return undefined; }
      answer = { ...kept, outcome: failure.outcome, group: null, reason: failure.reason };
      stop = failure.stop;
    }
    // A failure or an empty name keeps the group an earlier check found (group-check.ts `nextGroupCheck`).
    await this.store.saveGroupChecks([nextGroupCheck(before, answer)]);
    return stop;
  }

  /**
   * Asks the group check about one account now, outside a read: when you
   * choose another group than its key's last answer (setAccountGroup), so a
   * key moved to another group on the provider's panel shows at once instead
   * of after the answer's 24 hours. Same session, timeout and rules as a
   * read's checks; never while that account is being asked, or while checks
   * are paused. Returns whether an answer may have been kept.
   */
  private async checkNow(account: OwnAccountRaw, upstreamId: string, before: GroupCheck | undefined): Promise<boolean> {
    const shared = this.shared;
    const now = this.clock();
    const gateway = this.gateways(this.reader, this.checker);
    const ask = gateway.groupPreview?.bind(gateway);
    if (!ask || !canGroupCheck(account) || shared.checking.has(account.id) || (shared.checksPausedUntil !== undefined && now < shared.checksPausedUntil)) return false;
    shared.checking.add(account.id);
    try {
      if (await this.checkGroup(ask, { account, upstreamId }, GROUP_CHECK_TIMEOUT_MS, before, now) === 'all') shared.checksPausedUntil = now + GROUP_CHECK_MISSING_PAUSE_MS;
      return true;
    } finally {
      shared.checking.delete(account.id);
    }
  }

  /**
   * Live mode: what your Sub2API says about itself (version, run mode,
   * session binding), read with this request's administrator session when
   * the page or a plan needs it, at most every STATUS_MAX_AGE_MS. A read
   * that fails leaves it unknown.
   */
  private async readStatus(): Promise<void> {
    const shared = this.shared;
    if (this.demoMode || !this.reader || (shared.statusAt !== undefined && this.clock() - shared.statusAt < STATUS_MAX_AGE_MS)) return;
    shared.statusAt = this.clock();
    shared.status = await readOwnStatus(readingWire(this.reader)).catch((): OwnStatus => ({ version: null, runMode: null, sessionBinding: null }));
  }

  /** Keeps each account's last known provider group while Sub2API's billing check has none (C12). */
  private withBillingGroups(snapshot: OwnSnapshot): OwnSnapshot {
    const known = this.shared.billingGroups;
    const live = new Set(snapshot.accounts.map(account => account.id));
    for (const id of [...known.keys()]) if (!live.has(id)) known.delete(id);
    return {
      ...snapshot,
      accounts: snapshot.accounts.map(account => {
        if (account.billingGroup) { known.set(account.id, account.billingGroup); return account; }
        const last = known.get(account.id);
        return last ? { ...account, billingGroup: last } : account;
      }),
    };
  }

  /** After a change: the next page that needs your Sub2API reads it again (nothing is read inside the change's request). */
  markStale(): void {
    this.shared.stale = true;
  }

  /** Demo mode: the sample Sub2API's whole week, every request one by one. */
  private async readWhole(gateway: OwnGateway, now: number): Promise<OwnSnapshot> {
    const { payloads, notes } = await readOwnPayloads(gateway, now);
    return { ...normalizeOwn(payloads), notes };
  }

  /**
   * Live mode: your Sub2API's groups, prices and accounts as they are now,
   * and of its traffic only what is new since the last read, added to the
   * rolling store (traffic.ts). The week of traffic the pages count comes
   * from the store: 10-minute totals, the newest half hour one by one, and
   * every failure.
   */
  private async readRolling(gateway: OwnGateway, now: number): Promise<OwnSnapshot> {
    const store = this.store;
    const weekStart = iso(now - OWN_WINDOW_DAYS * DAY);
    const [cursors, earlier] = await Promise.all([store.readOwnCursors(), store.listOwnTrafficModels(weekStart)]);
    const { payloads, notes, reads } = await readOwnPayloads(gateway, now, {
      from: { usage: nextReadFrom(cursors.usage, now), requestErrors: nextReadFrom(cursors.requestErrors, now), upstreamErrors: nextReadFrom(cursors.upstreamErrors, now) },
      earlier,
    });
    const read = normalizeOwn(payloads, { earlier });
    await store.ingestOwnTraffic(trafficBatch(payloads, reads, now, read.usage));
    const traffic = await this.storedTraffic(now);
    return { ...read, ...trafficSnapshot(traffic), notes: [...notes.filter(note => READ_NOTES.has(note.kind)), ...trafficNotes(traffic, reads, now)] };
  }

  /**
   * The week of traffic the rolling store keeps, as of `now`. Only what can
   * have changed since the last read here is read again. Every ingest since
   * then (this BFF's or another's) read each list from that list's cursor,
   * less the overlap, and a cursor only moves on: so from where the cursors
   * stood at the last read here. That is about the last read's time, except
   * for a failure list whose read failed meanwhile (or before it was ever
   * read): its cursor is further back, and once it is read again, all it
   * brought is read here too. Older totals and failures are taken from the
   * last read; raw requests are always read whole.
   */
  private async storedTraffic(now: number): Promise<OwnTraffic> {
    const weekStart = now - OWN_WINDOW_DAYS * DAY;
    const kept = this.shared.traffic;
    const start = (time: number) => time > weekStart ? bucketStart(time) : weekStart;
    let since = kept ? start(kept.through - READ_OVERLAP_MS) : weekStart;
    let fresh = await this.store.readOwnTraffic(iso(since));
    if (kept && since !== weekStart) {
      const moved = TRAFFIC_LISTS.filter(list => fresh.cursors[list]?.through !== kept.traffic.cursors[list]?.through);
      const earliest = start(Math.min(since, ...moved.map(list => nextReadFrom(kept.traffic.cursors[list], now))));
      if (earliest < since) {
        since = earliest;
        fresh = await this.store.readOwnTraffic(iso(since));
      }
    }
    const older = <T extends { at: string }>(rows: T[]) => rows.filter(row => row.at >= iso(bucketStart(weekStart)) && row.at < iso(since));
    const traffic: OwnTraffic = !kept || since === weekStart ? fresh : {
      cursors: fresh.cursors, requests: fresh.requests,
      totals: [...older(kept.traffic.totals), ...fresh.totals],
      requestErrors: [...older(kept.traffic.requestErrors), ...fresh.requestErrors],
      upstreamErrors: [...older(kept.traffic.upstreamErrors), ...fresh.upstreamErrors],
    };
    this.shared.traffic = { through: Math.max(now, kept?.through ?? 0), traffic };
    return traffic;
  }

  /** The snapshot, read first when there is none or it is too old. */
  private async own(): Promise<OwnSnapshot> {
    const shared = this.shared;
    if (!shared.snapshot || shared.stale || this.clock() - shared.readTime >= this.maxAgeMs) await this.readShared(this.clock());
    return shared.snapshot!;
  }


  // ---------------------------------------------------------------- Loading and saving

  /** Your choices: `accountKeys` is always there (choices saved before keys were known have none). */
  private async choices(): Promise<OwnerChoices & { accountKeys: NonNullable<OwnerChoices['accountKeys']> }> {
    const choices = await this.savedChoices();
    return { ...choices, accountKeys: choices.accountKeys ?? {} };
  }

  private async savedChoices(): Promise<OwnerChoices> {
    return await this.store.readChoices() ?? { accountGroups: this.demoMode ? { ...ownAccountGroups } : {}, groupSplits: {} };
  }

  private refsOf(providers: ProviderData[]): ProviderRef[] {
    return providers.map(({ upstream, groups }) => {
      // Sub2API panels: groups shown translated, by their own name (the group check answers with it).
      const aliases = Object.fromEntries(groups.flatMap(group => group.ownName && group.ownName !== group.name ? [[group.ownName, group.name]] : []));
      return {
        upstreamId: upstream.id, upstreamName: upstream.name, baseUrl: upstream.baseUrl, groups: groups.map(group => group.name),
        routes: upstream.routes.filter(route => !route.panel).map(route => route.url),
        ...(Object.keys(aliases).length ? { aliases } : {}),
      };
    });
  }

  /** Your Sub2API's accounts, each matched to its provider and group (`evidence`: what is known of each key); those made here say so. */
  private accountsOf(own: OwnSnapshot, choices: OwnerChoices, made: MadeRecord[], refs: ProviderRef[], evidence: Record<string, GroupEvidence> = {}): OwnAccount[] {
    const chosen = { ...choices.accountGroups, ...Object.fromEntries(made.map(({ account }) => [account.id, { upstreamId: account.upstreamId, group: account.group }])) };
    return matchAccounts(own.accounts, trafficOf(own), refs, chosen, evidence).map(account => {
      const record = made.find(item => item.account.id === account.id);
      if (!record) return account;
      const { account: source, key } = record;
      return {
        ...account,
        match: account.match.groupSource === 'manual' ? { ...account.match, groupSource: 'created' as const, reason: `This dashboard made its key in ${source.group}` } : account.match,
        madeHere: { at: source.createdAt, keyName: key.name, keyHint: key.hint, models: account.models?.length ? account.models : source.models },
      };
    });
  }

  /**
   * The accounts matched, worked out once for the same snapshot, providers,
   * choices, things made here and what is known of the keys: matching tries
   * every provider address for every account, so with hundreds of providers
   * it is worth keeping.
   */
  private sharedAccounts(own: OwnSnapshot, choices: OwnerChoices, made: MadeRecord[], refs: ProviderRef[], evidence: Record<string, GroupEvidence>): OwnAccount[] {
    const key = JSON.stringify([refs, choices.accountGroups, made, evidence]);
    let kept = this.shared.accounts;
    if (kept?.own !== own) kept = this.shared.accounts = { own, byKey: new Map() };
    const found = kept.byKey.get(key);
    if (found) return found;
    const accounts = this.accountsOf(own, choices, made, refs, evidence);
    if (kept.byKey.size >= ACCOUNT_CACHE) kept.byKey.delete(kept.byKey.keys().next().value!);
    kept.byKey.set(key, accounts);
    return accounts;
  }

  /** Each account with the key it uses: your choice, else its match, else none known (upstream-client `withAccountKeys`). */
  private keyed(accounts: OwnAccount[], matches: AccountKeyMatch[], choices: OwnerChoices): OwnAccount[] {
    return withAccountKeys(accounts, matches, choices.accountKeys ?? {});
  }

  /**
   * Your accounts, each with its provider, group and key: matched with their
   * group checks, given the key each uses (your choice or its match), then
   * matched again where that key's requests in its provider's logs show its
   * group (upstream-client `keyLogGroups`). `cached`: pages keep it per
   * snapshot; a picture of what a change would make does not.
   */
  private resolveAccounts(input: { own: OwnSnapshot; choices: OwnerChoices; made: MadeRecord[]; refs: ProviderRef[]; providers: ProviderData[]; checks: GroupCheck[]; matches: AccountKeyMatch[] }, cached: boolean): OwnAccount[] {
    const { own, choices, made, refs, providers, matches } = input;
    const match = (evidence: Record<string, GroupEvidence>) => cached ? this.sharedAccounts(own, choices, made, refs, evidence) : this.accountsOf(own, choices, made, refs, evidence);
    const evidence = checkEvidence(input.checks);
    const first = this.keyed(match(evidence), matches, choices);
    const fromLogs = keyLogGroups(first, providers.map(({ upstream, keys }) => ({ upstreamId: upstream.id, keys })));
    if (!Object.keys(fromLogs).length) return first;
    const withLogs = { ...evidence };
    for (const [accountId, keyLogs] of Object.entries(fromLogs)) withLogs[accountId] = { ...withLogs[accountId], keyLogs };
    return this.keyed(match(withLogs), matches, choices);
  }

  /** The picture with your Sub2API as given, and what a change would make there: what the change would look like. */
  private withState(picture: Picture, own: OwnSnapshot, extra: MadeRecord[] = []): Picture {
    const matchMade = [...picture.matchMade, ...extra];
    return { ...picture, own, matchMade, accounts: this.resolveAccounts({ ...picture, own, made: matchMade }, false) };
  }

  private withChoices(picture: Picture, choices: OwnerChoices): Picture {
    return { ...picture, choices, accounts: this.resolveAccounts({ ...picture, choices, made: picture.matchMade }, false) };
  }

  /** Detach a pending read after edits. Its existing callers can finish. */
  invalidateReportRead(): void {
    this.shared.readingReports = undefined;
  }

  /**
   * Reports on one page need the same provider, settings and account data.
   * Each caller first resolves its own admin read. Only the subsequent store
   * work for that snapshot is shared. Plans and writes always use picture().
   */
  private async reportPicture(): Promise<Picture> {
    const own = await this.own();
    const shared = this.shared;
    if (shared.readingReports?.own === own) return shared.readingReports.result;
    const result = this.pictureOf(own, shared.syncedAt, shared.readTime).finally(() => {
      if (shared.readingReports?.result === result) shared.readingReports = undefined;
    });
    shared.readingReports = { own, result };
    return result;
  }

  private async picture(): Promise<Picture> {
    const own = await this.own();
    return this.pictureOf(own, this.shared.syncedAt, this.shared.readTime);
  }

  /** The picture for one read of your Sub2API, read at `readTime` (ms). */
  private async pictureOf(own: OwnSnapshot, readAt: string, readTime: number): Promise<Picture> {
    const readSettings = this.store.readSettings();
    const [providers, settings, choices, madeItems, checks, background] = await Promise.all([
      readSettings.then(value => this.upstreams.providers(value)), readSettings,
      this.choices(), this.store.listMadeItems(), this.store.readGroupChecks(), this.backgroundOf(),
    ]);
    const refs = this.refsOf(providers);
    const matchMade = madeItems.map(madeRecordOf).filter((record): record is MadeRecord => Boolean(record));
    // Matching keys needs only each account's provider, which the keys' logs never change.
    const matches = await this.keyMatches(own, readTime, this.sharedAccounts(own, choices, matchMade, refs, checkEvidence(checks)), providers);
    const key: PictureKey = { own, readAt, readTime, providers, matches, text: JSON.stringify([settings, choices, madeItems, checks, background ?? null]) };
    const kept = this.shared.picture;
    if (kept && samePicture(kept.key, key)) return kept.picture;
    const accounts = this.resolveAccounts({ own, choices, made: matchMade, refs, providers, checks, matches }, true);
    const picture: Picture = { own, readAt, providers, settings, choices, madeItems, matchMade, refs, matches, checks, accounts, ...(background ? { background } : {}) };
    this.shared.picture = { key, picture };
    return picture;
  }

  // ---------------------------------------------------------------- Reports kept per picture

  /**
   * The time reports of this picture are worked out for when a call gives
   * none: the first such call's, for REPORT_REUSE_MS. Reports are worked out
   * after the picture's reads, so nothing they count is newer than it. A new
   * time drops the reports of the old one (those that take no time stay), so
   * a picture that lives long keeps one set, not one per time.
   */
  private reportTime(picture: Picture): number {
    const now = Date.now();
    const reports = this.shared.reports.get(picture);
    if (reports && now - reports.at < REPORT_REUSE_MS && now >= reports.at) return reports.at;
    const timeless = [...reports?.byKey ?? []].filter(([key]) => key.endsWith(`@${TIMELESS}`));
    this.shared.reports.set(picture, { at: now, byKey: new Map(timeless) });
    return now;
  }

  /**
   * One report of this picture for `now`, worked out once and then shared
   * (calls at the same time share one being worked out); a failure is not
   * kept. Shared: never change what it returns.
   */
  private report<T>(picture: Picture, name: string, now: number, work: () => T): T {
    let reports = this.shared.reports.get(picture);
    if (!reports) this.shared.reports.set(picture, reports = { at: now, byKey: new Map() });
    const key = `${name}@${now}`;
    if (reports.byKey.has(key)) return reports.byKey.get(key) as T;
    const value = work();
    if (reports.byKey.size >= REPORTS_KEPT) reports.byKey.delete(reports.byKey.keys().next().value!);
    reports.byKey.set(key, value);
    const byKey = reports.byKey;
    if (value instanceof Promise) value.catch(() => { if (byKey.get(key) === value) byKey.delete(key); });
    return value;
  }

  private marginsAt(picture: Picture, now: number): MarginReport {
    return this.report(picture, 'margins', now, () => this.marginsOf(picture, new Date(now)));
  }

  /** `idle` left out (statuses only): the full report serves when it is kept, as its idle rows change no status. */
  private healthAt(picture: Picture, window: HealthWindow, now: number, idle = true): HealthReport {
    const full = `health:${window}:idle`;
    if (!idle) {
      const kept = this.shared.reports.get(picture)?.byKey.get(`${full}@${now}`) as HealthReport | undefined;
      if (kept) return kept;
    }
    return this.report(picture, idle ? full : `health:${window}:statuses`, now, () => this.healthOf(picture, window, now, idle));
  }

  /** The providers' own error logs: only a sync changes them, and a sync makes a new picture. */
  private panels(picture: Picture): ReturnType<UpstreamService['errorPanels']> {
    return this.report(picture, 'panels', TIMELESS, () => this.upstreams.errorPanels());
  }

  private async errorsAt(picture: Picture, window: HealthWindow, now: number): Promise<ErrorReport> {
    const panels = await this.panels(picture);
    return this.report(picture, `errors:${window}`, now, () => this.errorsOf(picture, panels, window, now));
  }

  private async runwayAt(picture: Picture, now: number): Promise<Runway[]> {
    const errors = await this.errorsAt(picture, '24h', now);
    return this.report(picture, 'runway', now, () => this.runwayOf(picture, errors, now));
  }

  /**
   * The reports the section tabs' counts are worked out from (summary.ts),
   * kept with the picture like the pages' own. Null when your Sub2API cannot
   * be read (its own reports fail then too).
   */
  async summaryReports(): Promise<SummaryReports | null> {
    let picture: Picture;
    try { picture = await this.reportPicture(); } catch (error) {
      if (error instanceof UpstreamsError) return null;
      throw error;
    }
    const now = this.reportTime(picture);
    const [errors, runway, changes] = await Promise.all([this.errorsAt(picture, '24h', now), this.runwayAt(picture, now), this.changesOf(picture, undefined, now)]);
    return {
      providers: picture.providers, accounts: picture.accounts, groups: picture.own.groups.length, ...(picture.background ? { background: picture.background } : {}), now,
      margins: this.marginsAt(picture, now), compare: this.compareOf(picture, undefined), changes, health: this.healthAt(picture, '24h', now, false), errors, runway,
    };
  }

  /**
   * Stage 4: background reading of your Sub2API as the page shows it, while
   * background work is on: from the status the runner keeps (read at most
   * every BACKGROUND_STATUS_MAX_AGE_MS, calls at the same time share it).
   * When it cannot be read, nothing is shown: the page never fails for it.
   */
  private async backgroundOf(): Promise<OwnBackground | undefined> {
    const options = this.background;
    if (!options) return undefined;
    const shared = this.shared;
    const now = this.clock();
    let kept = shared.backgroundStatus;
    if (!kept || now - kept.at >= BACKGROUND_STATUS_MAX_AGE_MS || now < kept.at) {
      const value = this.store.readBackgroundStatus();
      kept = shared.backgroundStatus = { at: now, value };
      value.catch(() => { if (shared.backgroundStatus?.value === value) shared.backgroundStatus = undefined; });
    }
    try {
      return ownBackground(await kept.value, { own: options.own, now, startedAt: this.startedAt });
    } catch {
      return undefined;
    }
  }

  // ---------------------------------------------------------------- Which provider key each account uses

  /**
   * Your accounts matched to the provider keys they use (upstream-client
   * `matchAccountKeys`): your Sub2API's newest requests, one by one, against
   * each provider's logs of the same time. Worked out once for each read of
   * your Sub2API and each provider sync, one run at a time; what a run gathered
   * is kept in the store, so a match survives restarts and grows with each
   * read. While working it out fails, the last matches stand.
   */
  private keyMatches(own: OwnSnapshot, readTime: number, accounts: OwnAccount[], providers: ProviderData[]): Promise<AccountKeyMatch[]> {
    const key = JSON.stringify([
      providers.map(({ upstream }) => [upstream.id, upstream.lastSync.at, upstream.lastSync.status]),
      accounts.map(account => [account.id, account.match.upstreamId]),
    ]);
    const kept = this.shared.keys;
    if (kept && kept.own === own && kept.key === key) return kept.matches;
    const matches: Promise<AccountKeyMatch[]> = this.shared.lock.run('keys', () => this.matchKeys(own, readTime, accounts, providers)).catch((error: unknown) => {
      // Worked out again next time; meanwhile the last matches.
      if (this.shared.keys?.matches === matches) this.shared.keys = undefined;
      if (!(error instanceof UpstreamsError)) logKeyMatchFailure(error);
      return this.shared.lastMatches ?? [];
    });
    this.shared.keys = { own, key, matches };
    return matches;
  }

  /**
   * One run of matching: adds what this read shows to what was kept, keeps
   * what changed, and returns the matches. Each provider's logs count as
   * complete (`coverage`) from the start of the matching time (or of its kept
   * logs, when they start later) to its last read (`lastSync.dataFrom`): a
   * request of yours is matched only once its own log must be among them.
   */
  private async matchKeys(own: OwnSnapshot, readTime: number, accounts: OwnAccount[], providers: ProviderData[]): Promise<AccountKeyMatch[]> {
    const from = new Date(readTime - KEY_MATCH_LOGS_MS).toISOString();
    const buying = new Set(accounts.map(account => account.match.upstreamId).filter((id): id is string => Boolean(id)));
    const logs: Record<string, UsageLog[]> = {};
    const coverage: Record<string, KeyCoverage> = {};
    for (const provider of providers) {
      if (!buying.has(provider.upstream.id)) continue;
      // Newest first: the logs of the matching time are at the front.
      const recent: UsageLog[] = [];
      for (const log of provider.logs) {
        if (log.at < from) break;
        recent.push(log);
      }
      if (recent.length) logs[provider.upstream.id] = recent;
      const oldest = provider.logs.at(-1)?.at;
      const readAt = provider.upstream.lastSync.dataFrom ?? provider.logs[0]?.at;
      coverage[provider.upstream.id] = { from: oldest && oldest > from ? oldest : from, ...(readAt ? { to: readAt } : {}) };
    }
    const mappings = new Map(own.accounts.map(account => [account.id, account.modelMapping]));
    const previous = await this.store.readKeyEvidence();
    const { evidence, matches } = matchAccountKeys({
      usage: own.usage.filter(row => row.at >= from),
      accounts: accounts.map(account => {
        const modelMapping = mappings.get(account.id);
        return { id: account.id, upstreamId: account.match.upstreamId, ...(modelMapping && Object.keys(modelMapping).length ? { modelMapping } : {}) };
      }),
      logs, previous, coverage,
    });
    const before = new Map(previous.map(entry => [entry.accountId, canonical(entry)]));
    const changed: KeyEvidence[] = evidence.filter(entry => before.get(entry.accountId) !== canonical(entry));
    const kept = new Set(evidence.map(entry => entry.accountId));
    const gone = previous.filter(entry => !kept.has(entry.accountId)).map(entry => entry.accountId);
    if (changed.length || gone.length) await this.store.saveKeyEvidence(changed, gone);
    this.shared.lastMatches = matches;
    return matches;
  }

  /**
   * After a provider sync: matching again with the read of your Sub2API in
   * hand, when there is one younger than KEY_MATCH_LOGS_MS (matching looks
   * only at the requests of that time before the read, so an older one gains
   * nothing from new provider logs). Nothing is read from your Sub2API. One
   * run at a time: syncs that end meanwhile (background syncs come in a
   * stream) are matched by one more run once it ends.
   */
  private async matchAfterSync(): Promise<void> {
    const shared = this.shared;
    if (shared.matching) {
      shared.matchAgain = true;
      return;
    }
    shared.matching = true;
    try {
      do {
        shared.matchAgain = false;
        const own = shared.snapshot;
        if (!own || this.clock() - shared.readTime >= KEY_MATCH_LOGS_MS) return;
        try { await this.pictureOf(own, shared.syncedAt, shared.readTime); } catch { /* The next page that needs it works it out. */ }
      } while (shared.matchAgain);
    } finally {
      shared.matching = false;
      shared.matchAgain = false;
    }
  }

  /** Which key each of your accounts uses, and the keys each provider's logs show. */
  async accountKeys(): Promise<AccountKeysView> {
    const { accounts, providers } = await this.picture();
    return {
      accounts: accounts.map(account => ({ accountId: account.id, accountName: account.name, upstreamId: account.match.upstreamId, key: account.key ?? null })),
      providers: providers.map(provider => ({ upstreamId: provider.upstream.id, upstreamName: provider.upstream.name, keys: provider.keys })),
    };
  }

  /**
   * Which provider key one of your accounts uses, chosen by you: it wins over
   * the automatic match, which never changes it. `key: null` clears it, so the
   * match counts again. Kept here only: nothing changes on your Sub2API or the panel.
   */
  async setAccountKey(accountId: string, input: AccountKeyInput, now = this.clock()): Promise<OwnPlatform> {
    return this.exclusive(async () => {
      const picture = await this.picture();
      const account = picture.accounts.find(item => item.id === accountId);
      if (!account) throw new UpstreamsError(404, 'ACCOUNT_NOT_FOUND', 'This account no longer exists on your Sub2API.');
      const provider = picture.providers.find(item => item.upstream.id === input.upstreamId);
      if (!provider) throw new UpstreamsError(400, 'UPSTREAM_NOT_FOUND', 'Choose a provider from the list.');
      if (!account.match.upstreamId) throw new UpstreamsError(400, 'ACCOUNT_UNMATCHED', `${account.name} is not matched to a provider in this dashboard.`);
      if (account.match.upstreamId !== input.upstreamId) throw new UpstreamsError(400, 'ACCOUNT_PROVIDER_MISMATCH', `${account.name} buys from ${account.match.upstreamName ?? 'another provider'}, not ${provider.upstream.name}.`);
      const choices = structuredClone(picture.choices);
      const keys = { ...choices.accountKeys };
      if (input.key === null) delete keys[accountId];
      else {
        const shown = provider.keys.find(item => item.key === input.key);
        const name = shown ? shown.name : account.key?.key === input.key ? account.key.name : undefined;
        if (name === undefined) throw new UpstreamsError(400, 'KEY_NOT_FOUND', `${provider.upstream.name}’s logs show no such key. Choose one from the list.`);
        const current = keys[accountId];
        if (!current || current.upstreamId !== input.upstreamId || current.key !== input.key) keys[accountId] = { upstreamId: input.upstreamId, key: input.key, name, at: new Date(now).toISOString() };
      }
      choices.accountKeys = keys;
      // One entry, one statement (store.setAccountKeyChoice): a set-up recording its account's key meanwhile is never overwritten.
      if (canonical(keys[accountId] ?? null) !== canonical(picture.choices.accountKeys?.[accountId] ?? null)) await this.store.setAccountKeyChoice(accountId, keys[accountId] ?? null, this.firstChoices());
      return this.platformOf(this.withChoices(picture, choices));
    });
  }

  /** The choices saved with the first entry when none were saved yet (demo mode starts from the sample's). */
  private firstChoices(): OwnerChoices {
    return { accountGroups: this.demoMode ? { ...ownAccountGroups } : {}, groupSplits: {} };
  }

  /** Records the key an account a change made uses (executor.ts), under the same lock as the page's own edits. */
  setMadeKeyChoice(accountId: string, value: AccountKeyChoice | null): Promise<void> {
    return this.exclusive(() => this.store.setAccountKeyChoice(accountId, value, this.firstChoices()));
  }


  // ---------------------------------------------------------------- Your Sub2API and its margins

  private platformOf(picture: Picture): OwnPlatform {
    const { own, settings, accounts, refs, choices } = picture;
    const now = this.clock();
    const traffic = trafficOf(own);
    return {
      ...(this.demoMode
        ? { name: 'kineticRouter', baseUrl: 'https://api.kineticrouter.com', version: 'v0.2.26', runMode: 'standard' as const, sessionBinding: null }
        : { name: 'kineticRouter', baseUrl: this.baseUrl, version: this.shared.status?.version ?? null, runMode: this.shared.status?.runMode ?? null, sessionBinding: this.shared.status?.sessionBinding ?? null }),
      syncedAt: picture.readAt, notes: own.notes ?? [],
      ...(picture.background ? { background: picture.background } : {}),
      revenuePerCredit: revenuePerCredit(settings.sell, settings.usdPerCny),
      groups: own.groups.map(group => ({ ...group, modelCount: own.prices.filter(price => price.groupId === group.id).length, routing: routeGroup(group, accounts, traffic, refs, choices.groupSplits[group.id], undefined, { now }) })),
      accounts,
      providers: picture.providers.map(provider => ({
        upstreamId: provider.upstream.id, upstreamName: provider.upstream.name,
        groups: provider.groups.filter(group => group.multiplier !== null).map(group => ({ name: group.name, multiplier: group.multiplier })),
        keys: provider.keys,
      })),
    };
  }

  async platform(): Promise<OwnPlatform> {
    const picture = await this.reportPicture();
    await this.readStatus();
    return this.platformOf(picture);
  }

  private marginsOf(picture: Picture, now: Date): MarginReport {
    const { providers } = picture;
    return {
      ...marginReport({
        own: picture.own, accounts: picture.accounts, refs: picture.refs,
        providers: providers.map(provider => ({ upstreamId: provider.upstream.id, prices: provider.prices })),
        names: new Map(providers.map(provider => [provider.upstream.id, provider.upstream.name])),
        manual: picture.choices.groupSplits, settings: picture.settings, now, days: DAYS,
      }),
      readAt: picture.readAt, notes: picture.own.notes ?? [],
    };
  }

  async margins(now?: Date): Promise<MarginReport> {
    const picture = await this.reportPicture();
    return this.marginsAt(picture, now?.getTime() ?? this.reportTime(picture));
  }

  /**
   * Compare prices as the page shows it, sold at one of your groups' prices
   * (the first group when none is named): each model's cheapest few provider
   * groups and those serving it in that group now, one provider's groups
   * (`upstreamId`), or every provider group of one catalog model (`model`).
   * See CompareView. The page's first view is kept with the picture.
   */
  async compare(groupId?: string, filter: { model?: string; upstreamId?: string } = {}): Promise<CompareView> {
    return this.compareViewFor(await this.reportPicture(), groupId, filter);
  }

  /** Include price moves in the overview so each alert doesn't need a separate provider page. */
  async overviewCompare(): Promise<OverviewCompare> {
    const picture = await this.reportPicture();
    return this.report(picture, 'overview-compare', this.reportTime(picture), () => {
      const { charged, marketplaces, unmatched, unmatchedTotal } = this.compareViewFor(picture);
      const moves: OverviewPriceDetail[] = [];
      for (const { upstream: { id, name, funding }, prices } of picture.providers) {
        const changes: OverviewPriceDetail['prices'] = [];
        for (const { group, model, move, byKey } of prices) {
          if (move) changes.push({ group, model, move });
          else if (byKey) {
            const keys = byKey.filter(key => key.move).map(({ key, name, move }) => ({ key, name, move }));
            if (keys.length) changes.push({ group, model, byKey: keys });
          }
        }
        if (changes.length) moves.push({ upstream: { id, name, funding: { unit: funding.unit, unitsPerRawUnit: funding.unitsPerRawUnit } }, prices: changes });
      }
      return { charged, marketplaces, unmatched, unmatchedTotal, moves };
    });
  }

  private compareViewFor(picture: Picture, groupId?: string, filter: { model?: string; upstreamId?: string } = {}): CompareView {
    const now = this.reportTime(picture);
    const work = () => {
      const full = this.compareOf(picture, groupId);
      return compareView(full, { model: filter.model ?? null, upstreamId: filter.upstreamId ?? null, serving: this.servingNow(picture, full.sellingGroup?.id, now) });
    };
    // Only the default view is kept: one per model or provider asked for would push the pages' reports out of the cache.
    return filter.model || filter.upstreamId ? work() : this.report(picture, `compare-view:${groupId ?? ''}`, now, work);
  }

  /**
   * Compare row ID (a catalog model ID, or the name key of a model not in the
   * catalog: notInCatalogId) → the provider groups serving it in one of your
   * groups now (on, or a backup), from its margins.
   */
  private servingNow(picture: Picture, groupId: string | undefined, now: number): Map<string, Set<string>> {
    const serving = new Map<string, Set<string>>();
    const group = this.marginsAt(picture, now).groups.find(item => item.group.id === groupId);
    for (const row of group?.rows ?? []) {
      const id = row.catalogModelId ?? notInCatalogId(row.model);
      const keys = serving.get(id) ?? new Set<string>();
      for (const source of row.sources) if (source.share > 0 || source.role === 'backup') keys.add(compareKey(source));
      serving.set(id, keys);
    }
    return serving;
  }

  private compareOf(picture: Picture, groupId: string | undefined): CompareReport {
    return this.report(picture, `compare:${groupId ?? ''}`, TIMELESS, () => this.comparison(picture, groupId));
  }

  private comparison({ own, settings, providers, readAt }: Picture, groupId: string | undefined): CompareReport {
    const group = own.groups.find(item => item.id === groupId) ?? own.groups[0];
    const perCredit = revenuePerCredit(settings.sell, settings.usdPerCny);
    const revenue = new Map<string, PriceComponents>();
    // Models it sells that are not in the catalog get rows of their own, by name (9 Dec 2026).
    const notInCatalog = new Map<string, { name: string; sell: PriceComponents }>();
    for (const price of own.prices.filter(item => item.groupId === group?.id)) {
      if (price.billing !== 'token') continue;
      const id = matchCatalogModel(price.model, settings.mappings);
      const sell = scalePrices(price.credits, perCredit)!;
      if (id) revenue.set(id, sell);
      else if (!notInCatalog.has(modelKey(price.model))) notInCatalog.set(modelKey(price.model), { name: price.model, sell });
    }
    return {
      ...compareReport({
        upstreams: providers.map(provider => ({ upstream: provider.upstream, prices: provider.prices, multipliers: new Map(provider.groups.map(item => [item.name, item.multiplier])) })),
        settings, selling: group ? { id: group.id, name: group.name, multiplier: group.multiplier, revenue, notInCatalog } : null,
      }),
      readAt,
    };
  }

  private validSource(providers: ProviderData[], upstreamId: string, group: string) {
    const provider = providers.find(item => item.upstream.id === upstreamId);
    if (!provider) throw new UpstreamsError(400, 'UPSTREAM_NOT_FOUND', 'Choose a provider from the list.');
    if (!provider.groups.some(item => item.name === group)) throw new UpstreamsError(400, 'GROUP_NOT_FOUND', `${provider.upstream.name} has no group named ${group}.`);
  }

  private async saveChoices(choices: OwnerChoices): Promise<void> {
    await this.store.saveChoices(choices);
  }

  /** How the dashboard splits a group's cost between its providers. Kept here only: nothing changes on your Sub2API. */
  async setRouting(groupId: string, input: RoutingInput): Promise<OwnPlatform> {
    return this.exclusive(async () => {
      const picture = await this.picture();
      if (!picture.own.groups.some(group => group.id === groupId)) throw new UpstreamsError(404, 'GROUP_NOT_FOUND', 'This group no longer exists on your Sub2API.');
      for (const source of input.sources) this.validSource(picture.providers, source.upstreamId, source.group);
      const choices = structuredClone(picture.choices);
      choices.groupSplits[groupId] = input.sources.filter(source => source.share > 0);
      await this.saveChoices(choices);
      return this.platformOf(this.withChoices(picture, choices));
    });
  }

  async clearRouting(groupId: string): Promise<OwnPlatform> {
    return this.exclusive(async () => {
      const picture = await this.picture();
      const choices = structuredClone(picture.choices);
      delete choices.groupSplits[groupId];
      if (JSON.stringify(choices) !== JSON.stringify(picture.choices)) await this.saveChoices(choices);
      return this.platformOf(this.withChoices(picture, choices));
    });
  }

  /**
   * Your choice of an account's provider group. When its key's last group
   * check names another group (which would win over the choice), the account
   * is asked again first: the key may have moved on the provider's panel,
   * and the page then shows the answer as it is now.
   */
  async setAccountGroup(accountId: string, input: { upstreamId: string; group: string }): Promise<OwnPlatform> {
    return this.exclusive(async () => {
      const picture = await this.picture();
      const raw = picture.own.accounts.find(account => account.id === accountId);
      if (!raw) throw new UpstreamsError(404, 'ACCOUNT_NOT_FOUND', 'This account no longer exists on your Sub2API.');
      this.validSource(picture.providers, input.upstreamId, input.group);
      const choices = structuredClone(picture.choices);
      choices.accountGroups[accountId] = input;
      let next = this.withChoices(picture, choices);
      const match = next.accounts.find(account => account.id === accountId)?.match;
      if (match?.conflict && match.groupSource === 'group_check' && await this.checkNow(raw, input.upstreamId, picture.checks.find(check => check.accountId === accountId))) {
        next = this.withChoices({ ...picture, checks: await this.store.readGroupChecks() }, choices);
      }
      await this.saveChoices(choices);
      return this.platformOf(next);
    });
  }

  // ---------------------------------------------------------------- What changes are worked out from

  /**
   * What a plan is worked out from (changes.ts): your Sub2API and its
   * accounts as matched here, its run mode, trial mode, and the models this
   * dashboard took out of accounts. No id is guessed: an id comes only from
   * the reply of the step that makes it.
   */
  private context(picture: Picture, report: MarginReport, now: number, extras: ChangeExtras): PlanContext {
    const status = this.demoMode ? { runMode: 'standard' as const } : this.shared.status;
    return {
      report, accounts: picture.accounts, own: picture.own, made: picture.matchMade, mappings: picture.settings.mappings, now,
      routes: routingFromSub2Api(picture.own.groups, picture.accounts, picture.own.prices, now),
      runMode: status?.runMode ?? null,
      ...(extras.allow ? { allow: extras.allow } : {}),
      ...(extras.removed ? { removed: extras.removed } : {}),
      ...(extras.setupAllowed === false ? { setupAllowed: false } : {}),
      ...(extras.panelPlatforms ? { panelPlatforms: extras.panelPlatforms } : {}),
      providers: picture.providers.map(({ upstream, groups }) => ({
        upstreamId: upstream.id, upstreamName: upstream.name, platform: upstream.platform, groups: groups.map(group => group.name),
        address: upstream.route.preferred,
        addressNote: upstream.route.pinned ? 'the address you pinned' : upstream.route.fastest === upstream.route.preferred ? 'its fastest address in the last speed test' : 'its panel address: no speed test has picked a faster one',
        addresses: [...new Set([upstream.baseUrl, ...upstream.routes.map(route => route.url)])],
        signInFailing: upstream.lastSync.status === 'error',
      })),
    };
  }

  /** One row's cost, margin and who serves it, for a change's before and after. */
  private sideOf(report: MarginReport, groupId: string, model: string) {
    const row = report.groups.find(group => group.group.id === groupId)?.rows.find(item => item.model === model);
    const name = (source: { upstreamName: string; group: string }) => `${source.upstreamName} · ${source.group}`;
    // A provider serving it whose cost is not known yet (a new account with no traffic counts at its equal share), or
    // traffic through accounts with no known provider: the blend would leave them out, so none is given.
    const { unknownCost, unknownShare } = row ? unknownCostOf(row) : { unknownCost: [], unknownShare: 0 };
    const known = !unknownCost.length && !unknownShare;
    return {
      cost: row && known ? (row.billing === 'per_request' ? row.cost?.perRequest ?? null : row.costBlended) : null, marginPct: known ? row?.margin.blended ?? null : null,
      servedBy: row?.sources.filter(source => source.share > 0).map(name) ?? [], backup: row?.sources.filter(source => source.role === 'backup').map(name) ?? [],
      unknownCost, ...(unknownShare ? { unknownShare } : {}),
    };
  }

  /**
   * The plan context and your Sub2API as read (changes.ts), from a fresh
   * read when `fresh` (apply, retry, undo: groups, accounts and billing rates
   * as they are now; the rolling traffic read comes along), with each model's
   * cost before and after a list of ops.
   */
  async changeWorld(options: { fresh: boolean; now?: number } & ChangeExtras): Promise<ChangeWorld> {
    const now = options.now ?? this.clock();
    // A change reads afresh under its lock: it asks no group check, so it is quick and the groups it planned with stay as they were.
    if (options.fresh) await this.readShared(this.clock(), false);
    const picture = await this.picture();
    await this.readStatus();
    const before = this.marginsOf(picture, new Date(now));
    const context = this.context(picture, before, now, { ...(options.allow ? { allow: options.allow } : {}), removed: options.removed ?? [], ...(options.setupAllowed === false ? { setupAllowed: false } : {}) });
    return {
      context, own: picture.own, accounts: picture.accounts,
      effects: (ops, idOf, affected) => {
        let after = before;
        if (ops.length) {
          // New accounts buy from the provider group they are made for, as the account matcher reads what was made here.
          const made: MadeRecord[] = ops.flatMap((op, position) => op.kind !== 'own.createAccount' ? [] : [{
            account: { id: idOf({ step: position, field: 'id' }), name: op.name, platform: op.platform, baseUrl: op.baseUrl, groupId: op.groupId, upstreamId: op.upstreamId, group: op.providerGroup, keyId: '', models: Object.keys(op.modelMapping), createdAt: new Date(now).toISOString(), priority: op.priority },
            key: { id: '', upstreamId: op.upstreamId, group: op.providerGroup, name: '', hint: '' },
          }]);
          try {
            after = this.marginsOf(this.withState(picture, applyOps(picture.own, ops, ref => isRef(ref) ? idOf(ref) : String(ref)), made), new Date(now));
          } catch { after = before; }
        }
        const seen = new Set<string>();
        return affected.filter(item => { const key = `${item.groupId}\u0000${item.model}`; if (seen.has(key)) return false; seen.add(key); return true; }).map(({ groupId, model }) => {
          const { backup: _backup, ...was } = this.sideOf(before, groupId, model);
          return { groupId, groupName: before.groups.find(group => group.group.id === groupId)?.group.name ?? groupId, model, before: was, after: this.sideOf(after, groupId, model) };
        });
      },
    };
  }

  /**
   * A change worked out without making it, as changes.ts previews it (without
   * trial mode, which changes.ts adds): every request it would send in order,
   * what could go wrong, the hash apply must send, and each model's cost and
   * margin before and after (unchanged while the plan is blocked).
   */
  async plan(request: ChangeRequest, now = this.clock()): Promise<ChangePlan> {
    const removed = modelsRemovedHere((await this.store.listChanges()).map(change => ({ state: change.state, steps: change.steps.filter(step => step.run === 'apply') })));
    const world = await this.changeWorld({ fresh: false, now, removed });
    const built = buildPlan(world.context, request);
    return {
      title: built.title, detail: built.detail, steps: built.steps, warnings: built.warnings,
      effects: world.effects(built.blocked ? [] : built.ops, ref => built.previewIds[ref.step] ?? `new-${ref.step}`, built.affected),
      blocked: built.blocked, hash: built.hash, ...(built.needsConfirm.length ? { needsConfirm: built.needsConfirm } : {}),
    };
  }

  /**
   * Demo: one change from two days ago, so the log shows what an entry looks
   * like: an address switch of a sample account, done, with its request as
   * the executor records it. It matches the sample Sub2API, so it can be undone.
   */
  async seedLog(now = Date.now()): Promise<void> {
    await this.exclusive(async () => {
      if ((await this.store.changeSummary()).total) return;
      const { accounts, refs } = await this.picture();
      const account = accounts.find(item => item.id === '101');
      if (!account?.baseUrl || !account.match.upstreamId) return;
      const panel = refs.find(ref => ref.upstreamId === account.match.upstreamId)?.baseUrl;
      if (!panel || hostOf(panel) === hostOf(account.baseUrl)) return;
      const before = `${originOf(panel)}${new URL(account.baseUrl).pathname.replace(/\/+$/, '')}`;
      const op: Op = { kind: 'own.updateAccount', accountId: account.id, accountName: account.name, groupIds: [...account.groupIds], field: 'base_url', before, after: account.baseUrl };
      const at = new Date(now - 2 * 86_400_000 - 37 * 60_000).toISOString();
      const request: ChangeRequest = { kind: 'accounts_route', accountIds: [account.id], url: originOf(account.baseUrl) };
      const shown: ChangeStep = {
        on: 'own', where: 'Your Sub2API', text: `Point ${account.name} at ${hostOf(account.baseUrl)}`, call: 'POST /api/v1/admin/accounts/bulk-update', position: 0,
        note: 'Only credentials.base_url changes, through Sub2API’s merge update with this one account, so its key and every other setting stay.',
      };
      const change: ChangeRecord = {
        // A run id as every finished change keeps one, so Undo can take it over.
        id: newChangeId(), runId: newRunId(), clientToken: null, adminId: null, adminName: null, kind: 'accounts_route', state: 'applied', at, updatedAt: at,
        title: `${account.name} moved to ${hostOf(account.baseUrl)}`,
        detail: `${account.name}: ${hostOf(before)} → ${hostOf(account.baseUrl)}. It was the fastest address in that day’s speed test.`,
        request, hash: planHash({ kind: 'accounts_route', request, ops: [op] }), warnings: [],
        steps: [{ position: 0, op, state: 'done', sentAt: at, note: `read back: base_url ${account.baseUrl}`, updatedAt: at, run: 'apply', attempt: 1 }],
        upstreamIds: [account.match.upstreamId], groupIds: [...account.groupIds], targets: [`account:${account.id}`], undoneAt: null, message: null, shown: [shown],
      };
      await this.store.createChange(change);
    });
  }

  // ---------------------------------------------------------------- Reports

  /**
   * `idle`: also a row for every model a provider group lists that had no
   * traffic. Those rows never change a status (they have no requests, so no
   * TTFT or cache to compare), so a caller that wants only statuses leaves
   * them out: with hundreds of providers they are most of the work.
   */
  private healthOf(picture: Picture, window: HealthWindow, now: number, idle = true): HealthReport {
    const { own, providers } = picture;
    const mappings = picture.settings.mappings;
    const keys = new Map<string, { id: string; catalogModelId: string | null }>();
    return {
      ...healthReport({
        usage: trafficOf(own), errors: own.errors, retried: own.retried ?? [], accounts: picture.accounts, window, now,
        key: model => {
          let key = keys.get(model);
          if (!key) keys.set(model, key = { id: joinKey(model, mappings), catalogModelId: matchCatalogModel(model, mappings) });
          return key;
        },
        listed: idle ? providers.flatMap(provider => provider.prices.map(price => ({ upstreamId: provider.upstream.id, upstreamName: provider.upstream.name, group: price.group, model: price.model }))) : [],
        price: (upstreamId, group, keyId) => providers.find(provider => provider.upstream.id === upstreamId)?.prices.find(price => price.group === group && joinKey(price.model, mappings) === keyId)?.real ?? null,
      }),
      readAt: picture.readAt, notes: own.notes ?? [],
    };
  }

  /** Health of every model in every provider group, from your Sub2API's own requests and failures. */
  async health(window: HealthWindow, now?: number): Promise<HealthReport> {
    const picture = await this.reportPicture();
    return this.healthAt(picture, window, now ?? this.reportTime(picture));
  }

  private errorsOf(picture: Picture, panels: Awaited<ReturnType<UpstreamService['errorPanels']>>, window: HealthWindow, now: number): ErrorReport {
    const { own } = picture;
    return { ...errorReport({ window, now, own: own.errors, retried: own.retried ?? [], accounts: picture.accounts, panels }), readAt: picture.readAt, notes: own.notes ?? [] };
  }

  /** Every failure, from your Sub2API and from the providers' own error logs, grouped into issues. */
  async errors(window: HealthWindow, now?: number): Promise<ErrorReport> {
    const picture = await this.reportPicture();
    return this.errorsAt(picture, window, now ?? this.reportTime(picture));
  }

  private runwayOf(picture: Picture, errors: ErrorReport, now: number): Runway[] {
    const failing = new Map<string, string>();
    for (const issue of errors.issues) {
      if (issue.kind !== 'balance' || !issue.ongoing) continue;
      const known = failing.get(issue.upstreamId);
      if (!known || issue.firstAt < known) failing.set(issue.upstreamId, issue.firstAt);
    }
    return runways({
      providers: picture.providers.map(({ upstream, prices }) => ({
        upstreamId: upstream.id, upstreamName: upstream.name, prices,
        balanceUsd: upstream.balanceRaw === null ? null : upstream.balanceRaw * upstream.usdPerRawUnit,
        balanceAt: upstream.lastSync.dataFrom, stale: upstream.lastSync.status === 'error', failingSince: failing.get(upstream.id) ?? null,
      })),
      usage: trafficOf(picture.own), accounts: picture.accounts, mappings: picture.settings.mappings, now,
    });
  }

  /** How long each provider's balance lasts at the pace your accounts spend it. */
  async runway(now?: number): Promise<Runway[]> {
    const picture = await this.reportPicture();
    return this.runwayAt(picture, now ?? this.reportTime(picture));
  }

  /** Whether each provider is worth using for what your groups sell, with what to weigh against its price. */
  async verdicts(now?: number): Promise<ProviderVerdict[]> {
    const picture = await this.reportPicture();
    const at = now ?? this.reportTime(picture);
    const runways = await this.runwayAt(picture, at);
    return this.report(picture, 'verdicts', at, () => this.verdictsOf(picture, runways, at));
  }

  private verdictsOf(picture: Picture, runways: Runway[], now: number): ProviderVerdict[] {
    const { providers } = picture;
    const health = this.healthAt(picture, '24h', now, false);
    const runway = new Map(runways.map(item => [item.upstreamId, item]));
    return providerVerdicts(this.marginsAt(picture, now), providers.map(provider => ({ upstreamId: provider.upstream.id, upstreamName: provider.upstream.name, prices: provider.prices.filter(price => price.real).length }))).map(verdict => {
      const upstream = providers.find(provider => provider.upstream.id === verdict.upstreamId)!.upstream;
      const status = health.providers.find(item => item.upstreamId === verdict.upstreamId)?.status;
      const left = runway.get(verdict.upstreamId);
      const cautions: string[] = [];
      if (upstream.lastSync.status === 'error') cautions.push('Its sign-in is failing, so these prices may be out of date.');
      if (status === 'down') cautions.push('Your requests to it are failing right now.');
      else if (status === 'degraded') cautions.push('Some of your requests to it failed or were slow in the last 24 hours.');
      if (left?.status === 'empty') cautions.push('Its balance has run out.');
      else if (left && (left.status === 'critical' || left.status === 'low') && left.daysLeft !== null) cautions.push(`Its balance lasts about ${left.daysLeft < 1 ? 'less than a day' : `${Math.floor(left.daysLeft)} day${Math.floor(left.daysLeft) === 1 ? '' : 's'}`} at the current pace.`);
      if (upstream.counts.missing) cautions.push(`${upstream.counts.missing} of its prices ${upstream.counts.missing === 1 ? 'is' : 'are'} not known yet. A price test finds ${upstream.counts.missing === 1 ? 'it' : 'them'}.`);
      return { ...verdict, cautions };
    });
  }

  endpoints() {
    return ownEndpoints.map(({ path, note }) => ({ path, note }));
  }

  /**
   * Provider price changes, each with the groups of your Sub2API it reaches: those
   * whose traffic goes to that provider group (and, for a price change, that sell the model).
   * Without a read of your Sub2API (it refused, or cannot be reached) they come without it.
   */
  async changes(upstreamId?: string): Promise<PriceChange[]> {
    let picture: Picture;
    try { picture = await this.reportPicture(); } catch (error) {
      if (error instanceof UpstreamsError) return this.upstreams.changes(upstreamId);
      throw error;
    }
    return this.changesOf(picture, upstreamId, this.reportTime(picture));
  }

  private changesOf(picture: Picture, upstreamId: string | undefined, now: number): Promise<PriceChange[]> {
    return this.report(picture, `changes:${upstreamId ?? ''}`, now, async () => this.affected(picture, await this.upstreams.changes(upstreamId)));
  }

  private affected(picture: Picture, changes: PriceChange[]): PriceChange[] {
    const { own } = picture;
    const platform = this.platformOf(picture);
    const mappings = picture.settings.mappings;
    return changes.map(change => ({
      ...change,
      affects: platform.groups.flatMap(group => {
        const source = group.routing.sources.find(item => item.upstreamId === change.upstreamId && item.group === change.group);
        if (!source) return [];
        if (change.model !== null && !own.prices.some(price => price.groupId === group.id && joinKey(price.model, mappings) === joinKey(change.model!, mappings))) return [];
        return [{ groupId: group.id, groupName: group.name, share: source.share }];
      }),
    }));
  }
}
