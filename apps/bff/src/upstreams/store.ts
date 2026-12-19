import type { DailyFind, DashboardSettings, Funding, ModelTest, Platform, ProviderErrorLog, RouteTestResult, SyncState, TestRequestApi, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { totalKey, type AccountGroups, type ChosenKeys, type DetectedChange, type GroupCheck, type KeyEvidence, type ManualRouting, type NormalizedSync, type OwnError, type OwnUsage, type SyncPoint, type UsageTotal, type UsedModel } from '@kineticrouter/upstream-client';
import { UpstreamsError } from './errors.js';
import { ingestTraffic, trafficCut, type OwnCursors, type OwnErrorList, type OwnTraffic, type OwnTrafficBatch, type TrafficTables } from './traffic.js';
import type { ProviderIcon } from './icons.js';
import type { NotServedMark } from './not-served.js';
import type { FoundModels } from './found-models.js';
import type { ChangeKind, ChangeState, ChangeStep, OverviewChange } from '@kineticrouter/portal-contract/upstreams';
import type { CreatedAccount, CreatedKey } from './plan.js';
import type { StepRecord } from './ops.js';
import type { UpstreamsSettings } from './config.js';
import { config } from '../config.js';
import { PostgresUpstreamStore } from './postgres-store.js';

/** A provider's sign-in in the clear. It exists only while a request uses it: the store keeps it sealed (secrets.ts). */
export type StoredAuth =
  | { method: 'password'; login: string; password: string }
  | { method: 'access_token'; userId?: string; accessToken: string }
  | BrowserSessionAuth
  | BrowserRelayAuth;

/**
 * A Sub2API sign-in handed over from the browser with Connect (connect.ts):
 * the server's own token pair, which the browser never saw, kept alive by
 * browser-session.ts. `accessExpiresAt` and `renewedAt` (when the pair was
 * last renewed) are in epoch milliseconds; `account` is the panel's email or
 * user ID.
 */
export type BrowserSessionAuth = { method: 'browser_session'; accessToken: string; refreshToken: string; accessExpiresAt: number; account: string; renewedAt?: number };

/**
 * A Sub2API sign-in kept in the owner's Chrome (relay.ts, BrowserRelay): the
 * server holds no token at all, only the SHA-256 (hex) of the secret the
 * extension checks in with, and the account the extension's own check found.
 */
export type BrowserRelayAuth = { method: 'browser_relay'; secretHash: string; account: string };

/** What the pages may show about a browser sign-in: who, since when, and whether it still works (with why not). */
export type BrowserSessionSummary = {
  method: 'browser_session'; account: string | null; connectedAt: string | null; state: 'connected' | 'needs_connect'; reason: string | null;
  /** 'chrome': the sign-in stays in the owner's Chrome and the panel is read through it (relay.ts). Left out: the server keeps it. */
  keptIn?: 'chrome';
};

/** What the pages may show about a sign-in. Never the secret, and at most 4 characters of a long token. */
export type AuthSummary =
  | { method: 'password'; login: string }
  | { method: 'access_token'; userId?: string; tokenHint: string }
  | BrowserSessionSummary;

/**
 * A Connect ticket (connect.ts): lets one capture hand one panel's sign-in
 * to one provider, for 10 minutes. Only the SHA-256 of its secret is kept.
 * - `waiting`: made, not used yet;
 * - `working`: a capture claimed it (it can never be used again) and is
 *   talking to the panel;
 * - `connected` / `failed`: how that capture ended.
 */
export type StoredConnectTicket = {
  id: string;
  upstreamId: string;
  /** The administrator who made it: only they can read its status. */
  adminId: string;
  /** SHA-256 of the secret, as hex. */
  secretHash: string;
  panelOrigin: string;
  createdAt: string;
  expiresAt: string;
  /** When a capture claimed it; null while unused. */
  usedAt: string | null;
  state: 'waiting' | 'working' | 'connected' | 'failed';
  account: string | null;
  message: string | null;
};

/** How a claimed ticket ended. */
export type ConnectTicketResult = { state: 'connected' | 'failed'; account: string | null; message: string | null };

/**
 * One provider as the server keeps it. No secrets: the sign-in is stored
 * apart, sealed (`saveProvider(record, credentials)`). What changes on every
 * sync (the last read, sync points, logs) is kept apart too.
 */
export type UpstreamRecord = {
  id: string;
  name: string;
  platform: Platform;
  baseUrl: string;
  /** The provider's main website, for its icon. Empty: worked out from the panel address. */
  website: string;
  icon: ProviderIcon | null;
  /** When the icon was last looked up, found or not. */
  iconCheckedAt: string | null;
  /** Extra API addresses of the same panel (cf., cdn., …), besides the panel address. */
  routes: Array<{ url: string; label: string }>;
  /** The last test of each address. */
  routeTests: RouteTestResult[];
  /** The address you pinned; null uses the fastest. */
  preferredRoute: string | null;
  /** Whether a sync has ever read the panel's own error log. */
  errorLogRead: boolean;
  auth: AuthSummary;
  funding: Funding;
  notes: string;
  createdAt: string;
  lastSync: SyncState;
  /** The panel refused the stored sign-in. Set only from a refused sign-in; a new secret clears it. */
  credentialsRejected: boolean;
  /**
   * Models a test request found the panel does not serve in a group
   * (not-served.ts). Left out: none. Kept with the record (jsonb data in
   * PostgreSQL), so no column is needed.
   */
  notServed?: NotServedMark[];
  /**
   * Sub2API panels: models a price test found by asking the panel which
   * models a group serves (found-models.ts), per group. Left out: none.
   * Kept with the record too.
   */
  foundModels?: FoundModels[];
  /** The last daily model discovery (daily-find.ts), which sets when the next is due (schedule.ts nextDailyFindDue). Kept in the record's jsonb. */
  dailyFind?: DailyFind;
  /** The newest quick test of each model in each group (probe-live.ts modelTestOf), at most MODEL_TESTS_KEPT. Kept in the record's jsonb. */
  modelTests?: ModelTest[];
  /**
   * A test finished before the panel listed all its log rows: when the next
   * background sync is due early to look for them (schedule.ts nextSyncDue),
   * and how many such looks are left (TEST_ROWS_LOOKS). Cleared once nothing
   * is waiting. Kept in the record's jsonb.
   */
  testRowsDue?: { at: string; left: number };
  /**
   * How many test requests at once the panel took, when it refused more
   * (too many at once) in a test: the next tests start there for
   * TEST_LIMIT_KEPT_MS (a day), not at the Settings' number. Kept in the
   * record's jsonb.
   */
  testAtOnce?: { value: number; at: string };
  /**
   * Sub2API panels: how test requests are sent to a group type the dashboard
   * does not know (`type`), or to one group the panel gives no type (`group`),
   * chosen by hand in Test prices (test-api.ts). Left out: none. Kept in the
   * record's jsonb too.
   */
  testFormats?: TestFormatChoice[];
};

/** One choice of `testFormats`: exactly one of `type` and `group`, and when it was made (ISO). */
export type TestFormatChoice = { type?: string; group?: string; api: TestRequestApi; at: string };

/**
 * The last successful read of a provider's panel. `testedAt`: when a price
 * test last added its requests to the provider's logs (service.ts), so a page
 * worked out before then is worked out again.
 */
export type ProviderSnapshot = { sync: NormalizedSync; observedAt: string; testedAt?: string };

/**
 * A provider with its last successful read, as `listProvidersWithSnapshots`
 * hands them out. Each version is a token that changes with every save of
 * that row (the record, the read) and means nothing else: compare it, never
 * parse it. No read yet: no `snapshot` and no `snapshotVersion`.
 */
export type ProviderEntry = { record: UpstreamRecord; recordVersion: string; snapshot?: ProviderSnapshot; snapshotVersion?: string };
/** A provider's read the caller already holds, with the version it was read at. */
export type KeptSnapshot = { version: string; snapshot: ProviderSnapshot };

/**
 * A sync point as stored: one per run of syncs that saw the same multipliers
 * and prices. `at` is when a sync first saw them (firstSeenAt), `lastSeenAt`
 * when a sync last did.
 */
export type StoredSyncPoint = SyncPoint & { lastSeenAt: string };

/** The three kinds of provider log: its usage log, its own error log, and the dashboard's price-test requests. */
export type ProviderLogKind = 'usage' | 'error' | 'test';
export type ProviderLog<K extends ProviderLogKind> = K extends 'error' ? ProviderErrorLog : UsageLog;

/**
 * A price change found on a provider, in its raw panel units, kept once found:
 * one source each (`evidence` is ['sync'] or ['logs']), as the engine found
 * it. `id` is stable for the same change (price-history.ts).
 */
export type StoredPriceChange = DetectedChange & { id: string; upstreamId: string; foundAt: string };

/** The dashboard's settings without their revision: what a save sends. */
export type SettingsValues = Omit<DashboardSettings, 'revision'>;

/** The owner's choices on the selling side. Nothing changes on Sub2API when they change. */
export type OwnerChoices = {
  /** Your Sub2API account id → the provider group it buys from, chosen by hand. */
  accountGroups: AccountGroups;
  /** Your group id → how its cost is split between providers, set by hand. */
  groupSplits: Record<string, ManualRouting>;
  /**
   * Your Sub2API account id → the provider key it uses, chosen by hand. It
   * wins over the automatic match (own.ts), which never changes it. Left out
   * (choices saved before keys were known): none chosen.
   */
  accountKeys?: ChosenKeys;
};

/**
 * Something this dashboard made, as the account matcher takes it: an upstream
 * account on your Sub2API, and the key on the provider's panel it uses
 * (own.ts `madeRecordOf`, from a made item).
 */
export type MadeRecord = { account: CreatedAccount; key: CreatedKey };

// ---------------------------------------------------------------- Stage 3: changes, step by step (design section 10)

/** Which run of a change a step belongs to: applying it (and its retries), or undoing / cleaning it up. */
export type ChangeRun = 'apply' | 'undo';

/** One step as kept: the step, and its run and attempt (attempts count up from 1 with each Retry or Retry undo). */
export type StoredStep = StepRecord & { run: ChangeRun; attempt: number };

/**
 * A Stage 3 change as kept (kr_upstreams_change_log with its steps). The
 * change's own fields are written by createChange and saveChange; its steps
 * only by createChange (the first planned ones) and saveStep, each
 * conditional on `runId`. Nothing in it is a secret: steps keep their op
 * (no key), result `{id, name, hint}` and non-secret values.
 */
export type ChangeRecord = {
  /** 10 random [a-z0-9] (ops.ts newChangeId). */
  id: string;
  /** The run that may write it now (ops.ts newRunId); null once no run holds it. Recovery replaces it. */
  runId: string | null;
  /** The client token of the click that started the latest run. Unique per admin. */
  clientToken: string | null;
  adminId: string | null;
  adminName?: string | null;
  kind: ChangeKind;
  state: ChangeState;
  /** When it was made (ISO). */
  at: string;
  updatedAt: string;
  title: string;
  detail: string;
  /** What it was planned from: a ChangeRequest, or a price or speed test's input (never a secret). */
  request: unknown;
  /** The hash of the plan applied. */
  hash: string;
  warnings: string[];
  /** Every step of every run and attempt. */
  steps: StoredStep[];
  upstreamIds: string[];
  groupIds: string[];
  /** Per object, with real ids (plan.ts targetsOf): the undo blocker compares them. */
  targets: string[];
  undoneAt: string | null;
  /** Why it can never be undone ("The requests are already paid for."). */
  final?: string | null;
  /** Why it stopped, failed or is not known, in plain words. */
  message?: string | null;
  /** The preview's step texts, one per op (the log shows them with each step's state). Plain data, no secret. */
  shown?: ChangeStep[];
  /** The latest undo's or clean-up's step texts, and which of the two it was. */
  undoShown?: ChangeStep[];
  undoLabel?: 'Undo' | 'Clean up';
  /** A price or speed test's reply, kept so a resent click gets it again. */
  testResult?: Record<string, unknown>;
  /** A price or speed test whose charge is not known yet: what a later read of the panel's logs looks for (test-spend.ts). */
  pendingSpend?: PendingSpend;
};

/**
 * What a later read of a panel's logs needs to settle a test's charge that
 * was not known when it finished (test-spend.ts): what one raw unit cost
 * then, what is known already (keys whose charge was read), and per key
 * whose charge is not known, its id and name (as its log rows name it) and
 * how many of its requests may have been charged (that many rows settle it).
 */
export type PendingSpend = {
  upstreamName: string;
  /** Null for a run cut off by a restart: the provider's rate when it is settled. */
  usdPerRaw: number | null;
  knownRaw: number;
  /** `billable` null: not known (a run cut off by a restart), so its rows are booked as they come and it stays pending. */
  keys: Array<{ keyId: string | null; name: string; billable: number | null; noReply: boolean; capUsd: number | null }>;
};

/** What a made item is for. */
export type MadePurpose = 'setup' | 'price_test' | 'speed_test';
/** key: a key exists; account: its account exists too; removed: deleted; leftover: a key that could not be deleted (Clean up offers its delete). */
export type MadeState = 'key' | 'account' | 'removed' | 'leftover';

/**
 * A key or account a Stage 3 change made (kr_upstreams_made_items). The
 * sealed key is kept apart (MadeWrite.keySealed, readMadeKey) and never in
 * `data`; `hasSealedKey` is filled in by the store on reads.
 */
export type MadeItem = {
  /** `<change id>:<n>` */
  id: string;
  changeId: string;
  upstreamId: string;
  purpose: MadePurpose;
  accountId: string | null;
  keyId: string | null;
  state: MadeState;
  data: {
    keyName?: string; keyHint?: string; providerGroup?: string | null;
    groupId?: string; accountName?: string; baseUrl?: string; platform?: string;
    /** The origins the key may be sent to, sealed with it (your Sub2API's and the provider's listed addresses then). */
    origins?: string[];
    /** The account as created, for the undo's "changed since" check (plan.ts AsCreated). */
    asCreated?: { modelMapping: Record<string, string>; priority: number; concurrency: number; loadFactor: number | null; schedulable?: boolean };
    createdAt: string; updatedAt?: string; removedAt?: string;
  };
  /** Read only: whether a sealed key is still kept for it. */
  hasSealedKey?: boolean;
};

/** A made item written with a step (saveStep): `keySealed` undefined keeps the stored key, null clears it, text replaces it. */
export type MadeWrite = { item: MadeItem; keySealed?: string | null };

/** One account's chosen provider key (OwnerChoices.accountKeys entry). */
export type AccountKeyChoice = NonNullable<OwnerChoices['accountKeys']>[string];

/** Who holds the write lock, for 409 CHANGE_RUNNING (kr_upstreams_state key `write_lock`). */
export type LockHolder = { adminId: string; adminName: string; title: string; since: string };

/**
 * The one write lock of the feature (design 7.6). `alive()` checks the lock
 * is still held (Postgres: the session lock is still granted on its
 * connection); `lost` turns true once it is known lost; `release()` frees it
 * (and clears the holder record) and never throws.
 */
export type WriteLease = { readonly holder: LockHolder; readonly lost: boolean; alive(): Promise<boolean>; release(): Promise<void> };

// ---------------------------------------------------------------- Stage 4: background work (design 3.0, 3.4, 3.5)

/** Which BFF process runs the background work: its process id, host name and when it started (ISO). */
export type RunnerHolder = { pid: number; host: string; startedAt: string };

/**
 * The runner lock (Stage 4): only the BFF holding it runs the background
 * work, so two BFFs on one database (a rolling deploy, a dev BFF) never both
 * sync. The same shape as WriteLease: `alive()` checks it is still held,
 * `lost` turns true once it is known lost, `release()` frees it and never
 * throws.
 */
export type RunnerLease = { readonly holder: RunnerHolder; readonly lost: boolean; alive(): Promise<boolean>; release(): Promise<void> };

/** Why the background read of your Sub2API failed: the kind, and the HTTP status when there was one. */
export type BackgroundFailure = { kind: 'key_refused' | 'key_not_allowed' | 'compliance' | 'unreachable' | 'storage'; status: number | null };

/**
 * What the background work keeps for the pages (kr_upstreams_state key
 * `background`), written by the runner only and shared by every BFF. Times
 * are ISO. No message text: the page words it from `failure.kind`.
 * - `runnerAt`: the runner's heartbeat, written each tick;
 * - `lastRetentionAt`: when the clean-up last ended, so a restart does not run it again at once;
 * - `readsOwn`: whether the runner reads your Sub2API (it has
 *   SUB2API_ADMIN_API_KEY), written with each heartbeat. False: `own` is an
 *   earlier runner's and nobody updates it. Left out: not known (a row saved
 *   before this field), taken as true;
 * - `own`: the background read of your Sub2API: when it last worked, since
 *   when it has failed and why, and the HTTP status of an ops list the key
 *   could not read (null: read, or not tried).
 */
export type BackgroundStatus = {
  runnerAt: string | null;
  lastRetentionAt: string | null;
  readsOwn?: boolean;
  own: {
    lastOkAt: string | null;
    failingSince: string | null;
    failure: BackgroundFailure | null;
    opsRefused: { requestErrors: number | null; upstreamErrors: number | null };
  };
};

/** The background status before anything was saved. */
export function emptyBackgroundStatus(): BackgroundStatus {
  return { runnerAt: null, lastRetentionAt: null, own: { lastOkAt: null, failingSince: null, failure: null, opsRefused: { requestErrors: null, upstreamErrors: null } } };
}

/**
 * A reservation of test spend (design 5.4, 10.1), made under the write lock:
 * the cap is `wantUsd` (the test's limit) cut to what is left of today's
 * budgets; `minUsd` (the first request's estimate) is the least worth
 * reserving. It is held only while the test runs: afterwards it is settled
 * to what the panel shows it charged, never to the cap.
 */
export type SpendReservationInput = { changeId: string; upstreamId: string; day: string; wantUsd: number; minUsd: number; perProviderDayUsd: number; globalDayUsd: number; at: string };
export type SpendReservation = { ok: true; capUsd: number } | { ok: false; providerLeftUsd: number; globalLeftUsd: number };
/** A test's spend as kept: `reserved` while it runs; `settled` to what the panel showed, `pending` while part of it is not known yet. */
export type SpendRow = { changeId: string; upstreamId: string; day: string; reservedUsd: number; spentUsd: number | null; state: 'reserved' | 'settled'; pending: boolean; updatedAt: string };

export const DEFAULT_SETTINGS: DashboardSettings ={ revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
/** Sync points kept per provider (the newest). */
export const SYNC_POINTS_KEPT = 200;
/** Change-log entries kept (the newest). */
export const CHANGE_LOG_KEPT = 500;
export const UNFINISHED_STATES: readonly ChangeState[] = ['stopped', 'unknown', 'undo_stopped'];
export const OVERVIEW_STATES: readonly ChangeState[] = [...UNFINISHED_STATES, 'applying', 'undoing'];
/** What `readLogs` returns at most when no limit is given. */
export const LOGS_READ_LIMIT = 5_000;

/**
 * Which of one kind's logs a merge keeps: the newest `perPair` of each
 * (group, model), the newest `newest` overall, and (`recent`) every log
 * within `ms` of the newest kept one, at most the newest `max` of them. Prices
 * are the average of the last 4 hours, compared with the 4 hours before
 * (upstream-client PRICE_LOGS_KEEP_MS), so a busy provider keeps all of those.
 */
export type LogBounds = { perPair: number; newest: number; recent?: { ms: number; max: number } };

/**
 * How a merge treats what is already kept:
 * - `remove`: first removes that kind's logs with these ids;
 * - `replaceFrom`: then removes that kind's logs at or after this time, because the new logs cover it in full ('' removes them all);
 * - `dropBefore`: afterwards removes that kind's logs older than this time;
 * - `keep`: last, removes every log outside these bounds.
 */
export type MergeLogsOptions = { remove?: string[]; replaceFrom?: string; dropBefore?: string; keep?: LogBounds };

/**
 * Everything the provider dashboard keeps. Every read returns a copy and
 * every write takes one, so a change is kept only when it is saved.
 * Writes about a provider (snapshot, sync points, logs, price changes) need
 * the provider to exist, else they throw 404 UPSTREAM_NOT_FOUND: services make
 * them under that provider's lock (context.ts), after checking it is there.
 *
 * Demo mode and tests use MemoryUpstreamStore; live mode keeps the same in
 * PostgreSQL (postgres-store.ts). It also keeps your Sub2API's traffic, the
 * rolling store of traffic.ts: 10-minute totals, the newest requests and a
 * week of failures. Spend budgets are added later.
 */
export interface UpstreamStore {
  /** Every provider, oldest first. */
  listProviders(): Promise<UpstreamRecord[]>;
  /** One provider, or undefined. */
  getProvider(id: string): Promise<UpstreamRecord | undefined>;
  /** Adds or replaces a provider. `credentials` (sealed) replaces its stored sign-in; left out, the stored one is kept; null removes it. */
  saveProvider(record: UpstreamRecord, credentials?: string | null): Promise<void>;
  /** The provider's sealed sign-in, or undefined. */
  readCredentials(id: string): Promise<string | undefined>;
  /** One consistent read, restricted to active Chrome pairings. Never return these rows to the console. */
  readRelayCredentials(ids: readonly string[]): Promise<Array<{ id: string; baseUrl: string; credentials: string }>>;
  /** Removes a provider with everything kept for it. False when there was none. */
  deleteProvider(id: string): Promise<boolean>;

  /** The provider's last successful read, or undefined. */
  readSnapshot(id: string): Promise<ProviderSnapshot | undefined>;
  /** Replaces the provider's last successful read. */
  saveSnapshot(id: string, snapshot: ProviderSnapshot): Promise<void>;
  /**
   * Every provider, oldest first, each with its last successful read, in one
   * go (PostgreSQL: one query). `kept`: reads the caller already holds, by
   * provider id: one whose version is unchanged is handed back as the same
   * object instead of being read again, so a caller that shares it must never
   * change it.
   */
  listProvidersWithSnapshots(kept?: ReadonlyMap<string, KeptSnapshot>): Promise<ProviderEntry[]>;

  /** The provider's sync points, oldest first (the newest SYNC_POINTS_KEPT). */
  listSyncPoints(id: string): Promise<StoredSyncPoint[]>;
  /** Adds a sync point, or replaces the one first seen at the same `at` (to move its `lastSeenAt` on). */
  saveSyncPoint(id: string, point: StoredSyncPoint): Promise<void>;

  /** Adds logs of one kind, replacing any with the same id, then applies `options` (MergeLogsOptions). With no logs it only applies them. */
  mergeLogs<K extends ProviderLogKind>(id: string, kind: K, logs: Array<ProviderLog<K>>, options?: MergeLogsOptions): Promise<void>;
  /** Logs of one kind, oldest first: the newest `limit` (LOGS_READ_LIMIT by default), only those at or after `since`. */
  readLogs<K extends ProviderLogKind>(id: string, kind: K, options?: { since?: string; limit?: number }): Promise<Array<ProviderLog<K>>>;
  /**
   * Whether the provider still has New API rows kept under the panel's own id
   * (price-history.ts findOldLogs): a usage or test row `<id>:<digits>`, or an
   * error `<id>:err:<digits>`. A cheap check, as every live New API sync asks.
   */
  hasOldLogIds(id: string): Promise<boolean>;

  /** Price changes found, newest first: one provider's, or every provider's. */
  listPriceChanges(id?: string): Promise<StoredPriceChange[]>;
  /** Adds price changes, replacing any with the same id. */
  savePriceChanges(id: string, changes: StoredPriceChange[]): Promise<void>;

  /** The settings, with their revision. Defaults (revision 0) until first saved. */
  readSettings(): Promise<DashboardSettings>;
  /** Saves the settings if they are still at `revision`, else 409 SETTINGS_CHANGED. Returns them at the next revision. */
  saveSettings(values: SettingsValues, revision: number): Promise<DashboardSettings>;

  /** The owner's choices, or undefined if never saved. */
  readChoices(): Promise<OwnerChoices | undefined>;
  /** Replaces the owner's choices. */
  saveChoices(choices: OwnerChoices): Promise<void>;

  // The change log (design 10.2; the design's `listChangeLog` is `listChanges` here).

  /** Adds a change with its first steps, before anything is sent. 409 CHANGE_EXISTS on a duplicate id (take a new id), 409 CLIENT_TOKEN_USED on a duplicate (admin, client token). */
  createChange(entry: ChangeRecord): Promise<void>;
  /** Replaces the change's own fields (not its steps) if it is still held by `runId`. False when the run id no longer matches. */
  saveChange(entry: ChangeRecord, runId: string): Promise<boolean>;
  /** One change with its steps, or undefined. */
  getChange(id: string): Promise<ChangeRecord | undefined>;
  /** The change an admin's click (client token) started, or undefined. */
  changeByClientToken(adminId: string, token: string): Promise<ChangeRecord | undefined>;
  /** Every Stage 3 change with its steps, oldest first. */
  listChanges(): Promise<ChangeRecord[]>;
  /** Tab counts and Overview alerts do not need any steps, plans or undo calculations. */
  changeSummary(): Promise<{ total: number; unfinished: string[] }>;
  /** Changes to follow or act on, including leftover keys, newest first. */
  changeAlerts(): Promise<OverviewChange[]>;
  /** Changes a run holds: `applying` or `undoing`. */
  listOpenChanges(): Promise<ChangeRecord[]>;
  /**
   * Writes one step (by run, attempt and position) and, in the same
   * transaction, what it made (`made`), if the change is still held by
   * `runId`. False when the run id no longer matches: nothing is written.
   */
  saveStep(changeId: string, runId: string, run: ChangeRun, attempt: number, position: number, step: StepRecord, made?: MadeWrite): Promise<boolean>;
  /** Every made item, oldest first, without sealed keys (`hasSealedKey` says whether one is kept). */
  listMadeItems(): Promise<MadeItem[]>;
  /** A made item's sealed key, while it is kept. */
  readMadeKey(id: string): Promise<string | undefined>;
  /** Forgets a made item's sealed key. */
  clearMadeKey(id: string): Promise<void>;
  /**
   * Sets or clears one account's chosen key in the owner's choices, leaving
   * every other entry as it is (one statement). With no choices saved yet,
   * `fallback` (else empty choices) is saved with the entry.
   */
  setAccountKeyChoice(accountId: string, value: AccountKeyChoice | null, fallback?: OwnerChoices): Promise<void>;
  /** Takes the one write lock of the feature, or null while someone holds it. */
  tryWriteLock(holder: LockHolder): Promise<WriteLease | null>;
  /** Who holds the write lock, if anyone (its record). */
  writeLockHolder(): Promise<LockHolder | undefined>;
  /** Reserves a test's cap against today's budgets (UTC day) while it runs, or says what is left. */
  reserveSpend(input: SpendReservationInput): Promise<SpendReservation>;
  /**
   * Settles a test's spend to what the panel showed it charged (never its
   * cap). `pending`: part of the charge is not known yet; `usd` is then what
   * is known, and a later read of the panel's logs settles it again.
   */
  settleSpend(changeId: string, upstreamId: string, usd: number, pending?: boolean): Promise<void>;
  /** What tests spent, or hold while they run, on a day: in all, and per provider. */
  spendToday(day: string): Promise<{ globalUsd: number; byProvider: Record<string, number> }>;
  /** A provider's tests whose charge is not known yet, from `sinceDay` (yyyy-mm-dd) on, oldest first. */
  pendingSpend(upstreamId: string, sinceDay: string): Promise<SpendRow[]>;
  /** Reservations still held (tests running, or cut off by a restart). */
  openReservations(): Promise<SpendRow[]>;

  /** What matching your accounts to provider keys has gathered (upstream-client keys.ts), one entry per account, by account id. */
  readKeyEvidence(): Promise<KeyEvidence[]>;
  /** Adds or replaces the evidence of these accounts, and forgets that of the accounts in `remove`. */
  saveKeyEvidence(evidence: KeyEvidence[], remove?: string[]): Promise<void>;

  /** What your Sub2API's group check last answered for each account (group-check.ts), one entry per account, by account id. */
  readGroupChecks(): Promise<GroupCheck[]>;
  /** Adds or replaces the answers for these accounts, and forgets those of the accounts in `remove`. */
  saveGroupChecks(checks: GroupCheck[], remove?: string[]): Promise<void>;

  /** How far each list of your Sub2API's traffic was read ({} before the first read). */
  readOwnCursors(): Promise<OwnCursors>;
  /**
   * Adds one read of your Sub2API's traffic (traffic.ts `ingestTraffic`): new
   * requests to their totals and, when recent, one by one; failures by id;
   * then drops what is older than 7 days. All or nothing, one at a time.
   * Returns the cursors after it.
   */
  ingestOwnTraffic(batch: OwnTrafficBatch): Promise<OwnCursors>;
  /** Your Sub2API's kept totals (by their bucket's start) and failures at or after `since`, every raw request kept, and the cursors. */
  readOwnTraffic(since: string): Promise<OwnTraffic>;
  /** The (group, model) pairs with kept traffic at or after `since`, the most recently used first, as a read of every request meets them. */
  listOwnTrafficModels(since: string): Promise<UsedModel[]>;

  /** Adds a Connect ticket (connect.ts). It goes with its provider when that is removed. 404 UPSTREAM_NOT_FOUND when there is none. */
  saveConnectTicket(ticket: StoredConnectTicket): Promise<void>;
  /** One Connect ticket, or undefined. */
  readConnectTicket(id: string): Promise<StoredConnectTicket | undefined>;
  /**
   * Claims a ticket for the one capture it allows, all or nothing: only a
   * `waiting` ticket not yet expired at `at` becomes `working`, used at `at`.
   * Returns it claimed, or undefined when it was not there to claim.
   */
  claimConnectTicket(id: string, at: string): Promise<StoredConnectTicket | undefined>;
  /** Records how a claimed (`working`) ticket ended. Any other ticket is left as it is. */
  finishConnectTicket(id: string, result: ConnectTicketResult): Promise<void>;
  /** Removes the tickets that expired before `before`. */
  pruneConnectTickets(before: string): Promise<void>;

  // Stage 4: background work (design 3.0, 3.4, 3.5).

  /**
   * Takes the runner lock, or null while another holder has it (or, in
   * PostgreSQL, when the database cannot be reached: that is logged, never
   * thrown). PostgreSQL holds it on a connection of its own, outside the pool.
   */
  tryRunnerLock(holder: RunnerHolder): Promise<RunnerLease | null>;
  /** What the background work last saved for the pages; emptyBackgroundStatus() before the first save. */
  readBackgroundStatus(): Promise<BackgroundStatus>;
  /** Merges these top-level fields into the background status (one write; a field left out stays as it is). */
  saveBackgroundStatus(patch: Partial<BackgroundStatus>): Promise<void>;
  /**
   * Drops your Sub2API's traffic older than what is kept at `now` (ms;
   * traffic.ts `trafficCut` with the stored cursors), one at a time with
   * ingests. The cursors are not moved. Returns how many rows went.
   */
  pruneOwnTraffic(now: number): Promise<number>;
  /** Removes every provider's price changes from before `before` (ISO, their `at`). Returns how many went. */
  prunePriceChanges(before: string): Promise<number>;
  /**
   * Removes test spend settled in full on a day before `beforeDay`
   * (yyyy-mm-dd). Reservations and spend still pending are kept. Returns how
   * many rows went.
   */
  pruneSpend(beforeDay: string): Promise<number>;

  /** Resolves when the storage can be used; rejects with the reason otherwise. */
  health(): Promise<void>;
  /** Releases connections. */
  close(): Promise<void>;
}

const copy = <T>(value: T): T => structuredClone(value);
const byTime = (left: { at: string; id: string }, right: { at: string; id: string }) => left.at.localeCompare(right.at) || left.id.localeCompare(right.id);
/** Text in code-unit order, as PostgreSQL's "C" collation orders it. */
const byText = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;

/**
 * The time from which `recent` keeps logs: `ms` before the newest log's (ISO
 * text, compared as text like every other time here). Null when there is
 * none, or the newest time cannot be read.
 */
export function recentFrom(newestAt: string | undefined, ms: number): string | null {
  const newest = newestAt === undefined ? NaN : Date.parse(newestAt);
  return Number.isFinite(newest) ? new Date(newest - ms).toISOString() : null;
}

/**
 * The ids of the logs outside `keep`: neither among the newest `perPair` of
 * their (group, model), nor among the newest `newest`, nor (`recent`) within
 * its time of the newest log and among the newest `max`.
 */
export function logsOutside(logs: Array<{ id: string; at: string; group: string | null; model: string }>, keep: LogBounds): string[] {
  const newestFirst = [...logs].sort((left, right) => byTime(right, left));
  const kept = new Set(newestFirst.slice(0, Math.max(0, keep.newest)).map(log => log.id));
  const from = keep.recent ? recentFrom(newestFirst[0]?.at, keep.recent.ms) : null;
  if (from !== null) for (const log of newestFirst.slice(0, Math.max(0, keep.recent!.max))) if (log.at >= from) kept.add(log.id);
  const seen = new Map<string, number>();
  for (const log of newestFirst) {
    const pair = JSON.stringify([log.group, log.model]);
    const count = seen.get(pair) ?? 0;
    if (count < keep.perPair) kept.add(log.id);
    seen.set(pair, count + 1);
  }
  return logs.filter(log => !kept.has(log.id)).map(log => log.id);
}

/** A write about a provider that no longer exists. */
export function providerMissing(): UpstreamsError {
  return new UpstreamsError(404, 'UPSTREAM_NOT_FOUND', 'This provider no longer exists.');
}

type ProviderData = {
  record: UpstreamRecord;
  /** Versions of the record and the read (listProvidersWithSnapshots): a new number from the store's counter on every save. */
  recordVersion: number;
  snapshotVersion?: number;
  credentials?: string;
  snapshot?: ProviderSnapshot;
  points: StoredSyncPoint[];
  logs: { [K in ProviderLogKind]: Map<string, ProviderLog<K>> };
  changes: Map<string, StoredPriceChange>;
};

/** In memory, for demo mode and tests. Hands out copies only, so a service that forgets to save loses its change. */
export class MemoryUpstreamStore implements UpstreamStore {
  private readonly providers = new Map<string, ProviderData>();
  private settings: DashboardSettings = copy(DEFAULT_SETTINGS);
  private choices?: OwnerChoices;
  /** Stage 3: changes with their steps, made items with their sealed keys (apart), the write lock and test spend. */
  private readonly changes = new Map<string, ChangeRecord>();
  private readonly madeItems = new Map<string, { item: MadeItem; keySealed?: string }>();
  private lease?: { holder: LockHolder; lost: boolean; released: boolean };
  private readonly spend = new Map<string, SpendRow>();
  private readonly keyEvidence = new Map<string, KeyEvidence>();
  private readonly groupChecks = new Map<string, GroupCheck>();
  /** Your Sub2API's traffic: totals by (bucket, key), raw requests and failures by id. */
  private readonly traffic: {
    cursors: OwnCursors;
    totals: Map<string, UsageTotal>;
    requests: Map<string, OwnUsage>;
    errors: Record<OwnErrorList, Map<string, OwnError>>;
  } = { cursors: {}, totals: new Map(), requests: new Map(), errors: { requestErrors: new Map(), upstreamErrors: new Map() } };
  private ingesting: Promise<unknown> = Promise.resolve();
  private readonly tickets = new Map<string, StoredConnectTicket>();
  /** Stage 4: the one runner lease of this store (so two schedulers on one memory store get one runner), and the background status. */
  private runner?: { holder: RunnerHolder; lost: boolean; released: boolean };
  private background: BackgroundStatus = emptyBackgroundStatus();
  /** The last version handed to a saved record or read (listProvidersWithSnapshots). */
  private version = 0;

  private data(id: string): ProviderData {
    const data = this.providers.get(id);
    if (!data) throw providerMissing();
    return data;
  }

  async listProviders() {
    return [...this.providers.values()].map(data => copy(data.record)).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }
  async getProvider(id: string) {
    const data = this.providers.get(id);
    return data ? copy(data.record) : undefined;
  }
  async saveProvider(record: UpstreamRecord, credentials?: string | null) {
    const data = this.providers.get(record.id);
    if (data) {
      data.record = copy(record);
      data.recordVersion = ++this.version;
      if (credentials === null) delete data.credentials;
      else if (credentials !== undefined) data.credentials = credentials;
      return;
    }
    this.providers.set(record.id, { record: copy(record), recordVersion: ++this.version, ...(credentials ? { credentials } : {}), points: [], logs: { usage: new Map(), error: new Map(), test: new Map() }, changes: new Map() });
  }
  async readCredentials(id: string) {
    return this.providers.get(id)?.credentials;
  }
  async readRelayCredentials(ids: readonly string[]) {
    const rows: Array<{ id: string; baseUrl: string; credentials: string }> = [];
    for (const id of new Set(ids)) {
      const data = this.providers.get(id);
      if (!data?.credentials) continue;
      const { auth, baseUrl, platform } = data.record;
      if (platform === 'sub2api' && auth.method === 'browser_session' && auth.keptIn === 'chrome' && auth.state === 'connected') {
        rows.push({ id, baseUrl, credentials: data.credentials });
      }
    }
    return rows;
  }
  async deleteProvider(id: string) {
    for (const [key, ticket] of this.tickets) if (ticket.upstreamId === id) this.tickets.delete(key);
    // Its removed made items go too (design 8); the change log keeps its entries, which say the provider was removed.
    for (const [key, { item }] of this.madeItems) if (item.upstreamId === id && item.state === 'removed') this.madeItems.delete(key);
    return this.providers.delete(id);
  }

  async readSnapshot(id: string) {
    const snapshot = this.providers.get(id)?.snapshot;
    return snapshot ? copy(snapshot) : undefined;
  }
  async saveSnapshot(id: string, snapshot: ProviderSnapshot) {
    const data = this.data(id);
    data.snapshot = copy(snapshot);
    data.snapshotVersion = ++this.version;
  }
  async listProvidersWithSnapshots(kept?: ReadonlyMap<string, KeptSnapshot>) {
    return [...this.providers.values()].sort((left, right) => left.record.createdAt.localeCompare(right.record.createdAt)).map(data => {
      const entry: ProviderEntry = { record: copy(data.record), recordVersion: String(data.recordVersion) };
      if (data.snapshot && data.snapshotVersion !== undefined) {
        const version = String(data.snapshotVersion);
        const known = kept?.get(data.record.id);
        entry.snapshot = known?.version === version ? known.snapshot : copy(data.snapshot);
        entry.snapshotVersion = version;
      }
      return entry;
    });
  }

  async listSyncPoints(id: string) {
    return copy(this.providers.get(id)?.points ?? []);
  }
  async saveSyncPoint(id: string, point: StoredSyncPoint) {
    const data = this.data(id);
    const index = data.points.findIndex(item => item.at === point.at);
    if (index >= 0) data.points[index] = copy(point);
    else data.points.push(copy(point));
    data.points.sort((left, right) => left.at.localeCompare(right.at));
    if (data.points.length > SYNC_POINTS_KEPT) data.points.splice(0, data.points.length - SYNC_POINTS_KEPT);
  }

  async mergeLogs<K extends ProviderLogKind>(id: string, kind: K, logs: Array<ProviderLog<K>>, options: MergeLogsOptions = {}) {
    const stored = this.data(id).logs[kind] as Map<string, ProviderLog<K>>;
    const { remove, replaceFrom, dropBefore, keep } = options;
    for (const key of remove ?? []) stored.delete(key);
    if (replaceFrom !== undefined) for (const [key, log] of stored) if (log.at >= replaceFrom) stored.delete(key);
    for (const log of logs) stored.set(log.id, copy(log));
    if (dropBefore) for (const [key, log] of stored) if (log.at < dropBefore) stored.delete(key);
    if (keep) for (const key of logsOutside([...stored.values()], keep)) stored.delete(key);
  }
  async readLogs<K extends ProviderLogKind>(id: string, kind: K, options: { since?: string; limit?: number } = {}) {
    const stored = this.providers.get(id)?.logs[kind] as Map<string, ProviderLog<K>> | undefined;
    const since = options.since;
    const logs = [...stored?.values() ?? []].filter(log => !since || log.at >= since).sort(byTime);
    return copy(logs.slice(-(options.limit ?? LOGS_READ_LIMIT)));
  }
  async hasOldLogIds(id: string) {
    const logs = this.providers.get(id)?.logs;
    if (!logs) return false;
    const old = (prefix: string, key: string) => key.startsWith(prefix) && /^[0-9]+$/.test(key.slice(prefix.length));
    return [...logs.usage.keys(), ...logs.test.keys()].some(key => old(`${id}:`, key)) || [...logs.error.keys()].some(key => old(`${id}:err:`, key));
  }

  async listPriceChanges(id?: string) {
    const sources = id === undefined ? [...this.providers.values()] : [this.providers.get(id)].filter((item): item is ProviderData => Boolean(item));
    return copy(sources.flatMap(data => [...data.changes.values()]).sort((left, right) => right.at.localeCompare(left.at) || left.id.localeCompare(right.id)));
  }
  async savePriceChanges(id: string, changes: StoredPriceChange[]) {
    const stored = this.data(id).changes;
    for (const change of changes) stored.set(change.id, copy(change));
  }

  async readSettings() {
    return copy(this.settings);
  }
  async saveSettings(values: SettingsValues, revision: number) {
    if (revision !== this.settings.revision) throw settingsChanged();
    this.settings = { ...copy(values), revision: revision + 1 };
    return copy(this.settings);
  }

  async readChoices() {
    return this.choices ? copy(this.choices) : undefined;
  }
  async saveChoices(choices: OwnerChoices) {
    this.choices = copy(choices);
  }

  // ------------------------------------------------ Stage 3 (design 10.2)

  async createChange(entry: ChangeRecord) {
    if (this.changes.has(entry.id)) throw new UpstreamsError(409, 'CHANGE_EXISTS', 'A change with this id exists already.');
    if (entry.clientToken && entry.adminId && [...this.changes.values()].some(item => item.adminId === entry.adminId && item.clientToken === entry.clientToken)) {
      throw new UpstreamsError(409, 'CLIENT_TOKEN_USED', 'This click already started a change.');
    }
    this.changes.set(entry.id, copy(entry));
    this.trimChanges();
  }
  async saveChange(entry: ChangeRecord, runId: string) {
    const stored = this.changes.get(entry.id);
    if (!stored || stored.runId !== runId) return false;
    if (entry.clientToken && entry.adminId && [...this.changes.values()].some(item => item.id !== entry.id && item.adminId === entry.adminId && item.clientToken === entry.clientToken)) {
      throw new UpstreamsError(409, 'CLIENT_TOKEN_USED', 'This click already started a change.');
    }
    this.changes.set(entry.id, { ...copy(entry), steps: stored.steps });
    this.trimChanges();
    return true;
  }
  async getChange(id: string) {
    const change = this.changes.get(id);
    return change ? copy(change) : undefined;
  }
  async changeByClientToken(adminId: string, token: string) {
    const change = [...this.changes.values()].find(item => item.adminId === adminId && item.clientToken === token);
    return change ? copy(change) : undefined;
  }
  async listChanges() {
    return copy([...this.changes.values()]);
  }
  async changeSummary() {
    const unfinished: string[] = [];
    for (const { id, state } of this.changes.values()) if (UNFINISHED_STATES.includes(state)) unfinished.push(id);
    return { total: this.changes.size, unfinished };
  }
  async changeAlerts(): Promise<OverviewChange[]> {
    const leftovers = new Map<string, NonNullable<OverviewChange['leftover']>>();
    for (const { item } of this.madeItems.values()) {
      if (item.state !== 'leftover') continue;
      const list = leftovers.get(item.changeId) ?? [];
      list.push({ upstreamId: item.upstreamId, name: item.data.keyName ?? item.keyId ?? item.id });
      leftovers.set(item.changeId, list);
    }
    const alerts: OverviewChange[] = [];
    for (const { id, title, state, message } of this.changes.values()) {
      if (OVERVIEW_STATES.includes(state) || leftovers.has(id)) {
        alerts.push({ id, state, title, message: message ?? null, leftover: leftovers.get(id) ?? [] });
      }
    }
    return alerts.reverse();
  }
  async listOpenChanges() {
    return copy([...this.changes.values()].filter(change => change.state === 'applying' || change.state === 'undoing'));
  }
  async saveStep(changeId: string, runId: string, run: ChangeRun, attempt: number, position: number, step: StepRecord, made?: MadeWrite) {
    const change = this.changes.get(changeId);
    if (!change || change.runId !== runId) return false;
    const stored: StoredStep = { ...copy(step), position, run, attempt };
    const index = change.steps.findIndex(item => item.run === run && item.attempt === attempt && item.position === position);
    if (index >= 0) change.steps[index] = stored; else change.steps.push(stored);
    change.steps.sort((left, right) => left.run.localeCompare(right.run) || left.attempt - right.attempt || left.position - right.position);
    if (made) {
      const { hasSealedKey: _read, ...item } = copy(made.item);
      const kept = this.madeItems.get(item.id);
      this.madeItems.set(item.id, { item, keySealed: made.keySealed === undefined ? kept?.keySealed : made.keySealed ?? undefined });
    }
    return true;
  }
  async listMadeItems() {
    return [...this.madeItems.values()].map(({ item, keySealed }) => ({ ...copy(item), hasSealedKey: Boolean(keySealed) }));
  }
  async readMadeKey(id: string) {
    return this.madeItems.get(id)?.keySealed;
  }
  async clearMadeKey(id: string) {
    const kept = this.madeItems.get(id);
    if (kept) kept.keySealed = undefined;
  }
  async setAccountKeyChoice(accountId: string, value: AccountKeyChoice | null, fallback?: OwnerChoices) {
    const choices = this.choices ?? copy(fallback ?? { accountGroups: {}, groupSplits: {} });
    const keys = { ...choices.accountKeys };
    if (value === null) delete keys[accountId]; else keys[accountId] = copy(value);
    this.choices = { ...choices, accountKeys: keys };
  }
  async tryWriteLock(holder: LockHolder): Promise<WriteLease | null> {
    if (this.lease && !this.lease.released && !this.lease.lost) return null;
    const lease = { holder: copy(holder), lost: false, released: false };
    this.lease = lease;
    return {
      holder: copy(holder),
      get lost() { return lease.lost; },
      alive: async () => !lease.lost && !lease.released && this.lease === lease,
      release: async () => { lease.released = true; if (this.lease === lease) this.lease = undefined; },
    };
  }
  async writeLockHolder() {
    return this.lease && !this.lease.released && !this.lease.lost ? copy(this.lease.holder) : undefined;
  }
  /** Tests only: the lock is lost, as when its database connection drops. */
  loseWriteLock(): void {
    if (this.lease) this.lease.lost = true;
  }
  async reserveSpend(input: SpendReservationInput): Promise<SpendReservation> {
    const { globalUsd, byProvider } = await this.spendToday(input.day);
    const providerLeftUsd = Math.max(0, input.perProviderDayUsd - (byProvider[input.upstreamId] ?? 0));
    const globalLeftUsd = Math.max(0, input.globalDayUsd - globalUsd);
    const capUsd = Math.min(input.wantUsd, providerLeftUsd, globalLeftUsd);
    if (!(capUsd > 0) || capUsd < input.minUsd) return { ok: false, providerLeftUsd, globalLeftUsd };
    this.spend.set(`${input.changeId}\u0000${input.upstreamId}`, { changeId: input.changeId, upstreamId: input.upstreamId, day: input.day, reservedUsd: capUsd, spentUsd: null, state: 'reserved', pending: false, updatedAt: input.at });
    return { ok: true, capUsd };
  }
  async settleSpend(changeId: string, upstreamId: string, usd: number, pending = false) {
    const row = this.spend.get(`${changeId}\u0000${upstreamId}`);
    if (row) Object.assign(row, { spentUsd: usd, state: 'settled', pending, updatedAt: new Date().toISOString() });
  }
  async spendToday(day: string) {
    const byProvider: Record<string, number> = {};
    let globalUsd = 0;
    for (const row of this.spend.values()) {
      if (row.day !== day) continue;
      // A running test holds its reservation; afterwards only what the panel showed counts.
      const usd = row.state === 'reserved' ? row.reservedUsd : row.spentUsd ?? 0;
      byProvider[row.upstreamId] = (byProvider[row.upstreamId] ?? 0) + usd;
      globalUsd += usd;
    }
    return { globalUsd, byProvider };
  }
  async pendingSpend(upstreamId: string, sinceDay: string) {
    return [...this.spend.values()].filter(row => row.upstreamId === upstreamId && row.pending && row.day >= sinceDay)
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt)).map(row => ({ ...row }));
  }
  async openReservations() {
    return [...this.spend.values()].filter(row => row.state === 'reserved').map(row => ({ ...row }));
  }

  /**
   * Keeps the newest CHANGE_LOG_KEPT changes, trimming only finished ones
   * (`failed`, `undone`, `final`) whose made items are all removed: undoable
   * or unfinished changes are never trimmed.
   */
  private trimChanges(): void {
    let extra = this.changes.size - CHANGE_LOG_KEPT;
    if (extra <= 0) return;
    const live = new Set([...this.madeItems.values()].filter(({ item }) => item.state !== 'removed').map(({ item }) => item.changeId));
    for (const change of [...this.changes.values()].sort((left, right) => left.at.localeCompare(right.at))) {
      if (extra <= 0) break;
      if (!['failed', 'undone', 'final'].includes(change.state) || live.has(change.id)) continue;
      this.changes.delete(change.id);
      extra -= 1;
    }
  }

  async readKeyEvidence() {
    return copy([...this.keyEvidence.values()].sort((left, right) => byText(left.accountId, right.accountId)));
  }
  async saveKeyEvidence(evidence: KeyEvidence[], remove: string[] = []) {
    for (const accountId of remove) this.keyEvidence.delete(accountId);
    for (const entry of evidence) this.keyEvidence.set(entry.accountId, copy(entry));
  }

  async readGroupChecks() {
    return copy([...this.groupChecks.values()].sort((left, right) => byText(left.accountId, right.accountId)));
  }
  async saveGroupChecks(checks: GroupCheck[], remove: string[] = []) {
    for (const accountId of remove) this.groupChecks.delete(accountId);
    for (const check of checks) this.groupChecks.set(check.accountId, copy(check));
  }

  async readOwnCursors() {
    return copy(this.traffic.cursors);
  }
  async ingestOwnTraffic(batch: OwnTrafficBatch) {
    return copy(await this.oneAtATime(() => ingestTraffic(this.trafficTables(), copy(batch))));
  }
  async pruneOwnTraffic(now: number) {
    return this.oneAtATime(async () => this.trafficTables().prune(trafficCut(this.traffic.cursors, now)));
  }
  /** Ingests and prunes of the traffic one at a time, as PostgreSQL's transaction lock makes them there. */
  private oneAtATime<T>(task: () => Promise<T>): Promise<T> {
    const run = this.ingesting.then(task);
    this.ingesting = run.catch(() => undefined);
    return run;
  }
  async readOwnTraffic(since: string): Promise<OwnTraffic> {
    const { cursors, totals, requests, errors } = this.traffic;
    const from = <T extends { at: string }>(rows: Iterable<T>) => [...rows].filter(row => row.at >= since).sort((left, right) => left.at.localeCompare(right.at));
    const all = [...requests.values()].sort((left, right) => left.at.localeCompare(right.at));
    return copy({ cursors, totals: from(totals.values()), requests: all, requestErrors: from(errors.requestErrors.values()), upstreamErrors: from(errors.upstreamErrors.values()) });
  }
  async listOwnTrafficModels(since: string) {
    const pairs = new Map<string, UsedModel & { last: string }>();
    for (const total of this.traffic.totals.values()) {
      if (total.at < since) continue;
      const key = JSON.stringify([total.groupId, total.model]);
      const pair = pairs.get(key);
      if (!pair) pairs.set(key, { groupId: total.groupId, model: total.model, last: total.lastAt });
      else if (total.lastAt > pair.last) pair.last = total.lastAt;
    }
    return [...pairs.values()]
      .sort((left, right) => byText(right.last, left.last) || byText(left.groupId, right.groupId) || byText(left.model, right.model))
      .map(({ groupId, model }) => ({ groupId, model }));
  }

  private trafficTables(): TrafficTables {
    const traffic = this.traffic;
    const id = (at: string, key: string) => `${at}\u0000${key}`;
    const keepAll = <T extends { id: string }>(stored: Map<string, T>, rows: T[]) => { for (const row of rows) if (!stored.has(row.id)) stored.set(row.id, copy(row)); };
    const dropBefore = <T extends { at: string }>(stored: Map<string, T>, time: string) => {
      let dropped = 0;
      for (const [key, row] of stored) if (row.at < time) { stored.delete(key); dropped++; }
      return dropped;
    };
    return {
      cursors: async () => copy(traffic.cursors),
      saveCursors: async cursors => { traffic.cursors = copy(cursors); },
      requestIds: async since => new Set([...traffic.requests.values()].filter(row => row.at >= since).map(row => row.id)),
      addRequests: async rows => keepAll(traffic.requests, rows),
      totals: async keys => keys.map(({ at, key }) => traffic.totals.get(id(at, key))).filter((total): total is UsageTotal => Boolean(total)).map(copy),
      saveTotals: async totals => { for (const total of totals) traffic.totals.set(id(total.at, totalKey(total)), copy(total)); },
      addErrors: async (list, rows) => keepAll(traffic.errors[list], rows),
      prune: async cut => dropBefore(traffic.requests, cut.requestsBefore) + dropBefore(traffic.totals, cut.totalsBefore)
        + dropBefore(traffic.errors.requestErrors, cut.errorsBefore) + dropBefore(traffic.errors.upstreamErrors, cut.errorsBefore),
    };
  }

  async saveConnectTicket(ticket: StoredConnectTicket) {
    this.data(ticket.upstreamId);
    this.tickets.set(ticket.id, copy(ticket));
  }
  async readConnectTicket(id: string) {
    const ticket = this.tickets.get(id);
    return ticket ? copy(ticket) : undefined;
  }
  async claimConnectTicket(id: string, at: string) {
    // Nothing is awaited between the check and the change, so two claims at once cannot both win.
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.state !== 'waiting' || ticket.usedAt !== null || ticket.expiresAt <= at) return undefined;
    Object.assign(ticket, { state: 'working', usedAt: at });
    return copy(ticket);
  }
  async finishConnectTicket(id: string, result: ConnectTicketResult) {
    const ticket = this.tickets.get(id);
    if (ticket?.state === 'working') Object.assign(ticket, copy(result));
  }
  async pruneConnectTickets(before: string) {
    for (const [key, ticket] of this.tickets) if (ticket.expiresAt < before) this.tickets.delete(key);
  }

  // ------------------------------------------------ Stage 4 (design 3.0, 3.4, 3.5)

  async tryRunnerLock(holder: RunnerHolder): Promise<RunnerLease | null> {
    if (this.runner && !this.runner.released && !this.runner.lost) return null;
    const lease = { holder: copy(holder), lost: false, released: false };
    this.runner = lease;
    return {
      holder: copy(holder),
      get lost() { return lease.lost; },
      alive: async () => !lease.lost && !lease.released && this.runner === lease,
      release: async () => { lease.released = true; if (this.runner === lease) this.runner = undefined; },
    };
  }
  /** Tests only: the runner lock is lost, as when its database connection drops. */
  loseRunnerLock(): void {
    if (this.runner) this.runner.lost = true;
  }
  async readBackgroundStatus() {
    return copy(this.background);
  }
  async saveBackgroundStatus(patch: Partial<BackgroundStatus>) {
    // A field given as undefined is left out, as JSON leaves it out in PostgreSQL.
    const given = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    this.background = { ...this.background, ...copy(given) };
  }
  async prunePriceChanges(before: string) {
    let dropped = 0;
    for (const data of this.providers.values()) for (const [key, change] of data.changes) if (change.at < before) { data.changes.delete(key); dropped++; }
    return dropped;
  }
  async pruneSpend(beforeDay: string) {
    let dropped = 0;
    for (const [key, row] of this.spend) if (row.state === 'settled' && !row.pending && row.day < beforeDay) { this.spend.delete(key); dropped++; }
    return dropped;
  }

  async health() {}
  async close() {}
}

/** The answer to a settings save that started from an older revision. */
export function settingsChanged(): UpstreamsError {
  return new UpstreamsError(409, 'SETTINGS_CHANGED', 'The settings were changed since you opened them. Reload them and try again.');
}

/**
 * The store for one BFF: in memory in demo mode and under Vitest (or
 * NODE_ENV=test), PostgreSQL in live mode, at UPSTREAMS_DATABASE_URL or the
 * first configured of the support, Playground and analytics databases
 * (config.ts). Without any, every call answers 503 and the BFF still starts.
 */
export function createUpstreamStore(settings: UpstreamsSettings): UpstreamStore {
  if (settings.mode === 'demo' || process.env.VITEST || config.nodeEnv === 'test') return new MemoryUpstreamStore();
  return new PostgresUpstreamStore(settings.databaseUrl ?? '');
}
