import { randomUUID } from 'node:crypto';
import { CACHE_PROMPT_TOKENS, MAX_REQUESTS_PER_MODEL, NOT_SERVED_DAYS, quickTestRequestsOf, spendLimitsOf, testRequestsAtOnceOf, type BilledTokens, type ModelTest, type ModelTestResult, type SyncAllResult, type DailyFind, type ConnectionTest, type DashboardSettings, type Derivation, type GroupModelPrice, type LogPage, type PriceChange, type PriceComponents, type PriceHistory, type ProviderErrorLog, type ProviderKey, type ProbeCandidate, type ProbePlan, type ProbePlanInput, type ProbeResult, type Platform, type SpeedTestPlanInput, type SpendBudget, type TestFormatInput, type TestSpend, type Upstream, type UpstreamDetail, type UpstreamGroup, type UpstreamInput, type UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { assemble, catalogModel, finite, isMarketplace, labelLogs, newApiBalance, providerErrorText, providerKeys, QUOTA_PER_UNIT, record as recordOf, TEST_CACHE_NOTE, usdPerUnit, originOf } from '@kineticrouter/upstream-client';
import { demoSeeds, templateFor } from './fixtures/demo.js';
import type { DemoPanels } from './fixtures/panels.js';
import { FixtureIconFetcher } from './fixtures/sites.js';
import { FixtureRouteProber, demoFirstByteMs } from './fixtures/routes.js';
import { FakePanels } from './fixtures/fake-panels.js';
import { BrowserSessions, NOT_CONNECTED } from './browser-session.js';
import { KeyedLock, fundingOf, usdPerRawOf, type LoadedProvider, type UpstreamContext } from './context.js';
import { adapters, authSummary, browserSessionForm, checkProviderInput, resolveAuth, reusableAuth, secretGiven, testConnection } from './connection.js';
import { offlineSessionClient, type PanelSessionClient } from './panel-session.js';
import { ERROR_LOG_DAYS, currentSync, listingStartsOf, priceHistory, providerChanges } from './price-history.js';
import { createCredentialBox, type CredentialBox } from './secrets.js';
import { MemoryUpstreamStore, type KeptSnapshot, type LogBounds, type PendingSpend, type ProviderEntry, type ProviderSnapshot, type UpstreamRecord, type UpstreamStore } from './store.js';
import { TEST_ROWS_FIRST_LOOK_MS, TEST_ROWS_LOOKS, nextDailyFindDue, nextRouteTestDue, nextSyncDue, syncSkipReason } from './schedule.js';
import { openStored, runSync, sealAgain } from './sync.js';
import { FixtureTransport, type PanelAccess, type TransportTarget, type UpstreamTransport } from './transport.js';
import { HttpTransport } from './http-transport.js';
import { BrowserRelay } from './relay.js';
import { isRef, resolveSymbols, type PanelWire, type StepRecord } from './ops.js';
import { createPanelKeyHandlers, quotaPerUnitOf, type PanelKeyHandlers } from './panel-keys.js';
import {
  billedOf, billedTokens, CACHE_PAIR_OUTPUT, CACHE_WRITE_FACTOR, createTestHandlers, marketplaceNotes, measuredSpend, modelTestOf, pingsOf, planModelTest, planProbeRun, planSpeedTest, QUICK_MAX_TOKENS, QUICK_OUTPUT_TOKENS, TestRuns,
  type BuiltTestRun, type ModelTestRunInput, type SentTest, type TestCandidate, type TestHandlers, type TestModel, type TestRun, type TestRunContext, type TestShape,
} from './probe-live.js';
import type { TestPlanInputs } from './changes.js';
import { formatHintsOf, sub2apiTypeLabel, testApiOf, testFactsOf, type TestApiChoice } from './test-api.js';
import { pendingOf, pendingWhy, spendView } from './test-spend.js';
import { activeNotServed, isNotServedReply, marksAfterRun, notServedText, shortMessage, withNotServed } from './not-served.js';
import { findableGroups, mergeFound, withFound } from './found-models.js';
import { ICON_MAX_AGE_MS, defaultWebsite, findIcon, type IconFetcher } from './icons.js';
import { fastestRoute, testRoutes, type RouteProber } from './latency.js';
import { UpstreamsError } from './errors.js';

export { adapters } from './connection.js';

/** What a provider's pages are worked out from: its groups and prices, its logs (labelled, newest first), and the keys they show. */
type Assembled = { groups: UpstreamGroup[]; prices: GroupModelPrice[]; logs: UsageLog[]; keys: ProviderKey[] };
/** Something worked out for each provider, with the key it was worked out for. */
type Kept<T> = Map<string, { key: string; value: Promise<T> }>;

/** The value kept for `id` under `key`, else `work()`, kept in its place: calls at the same time share it, and a failure is not kept. */
function keep<T>(kept: Kept<T>, id: string, key: string, work: () => Promise<T>): Promise<T> {
  const found = kept.get(id);
  if (found?.key === key) return found.value;
  const value = work();
  kept.set(id, { key, value });
  value.catch(() => { if (kept.get(id)?.value === value) kept.delete(id); });
  return value;
}
/**
 * A provider as margins, routing and matching see it. `logs`: every kept usage
 * log, labelled and newest first (matching accounts to keys reads the newest);
 * `keys`: the keys they show (upstream-client `providerKeys`).
 */
export type ProviderData = { upstream: Upstream; groups: UpstreamGroup[]; prices: GroupModelPrice[]; logs: UsageLog[]; keys: ProviderKey[] };

export type UpstreamServiceOptions = {
  /** Seals the providers' sign-ins. Left out: a demo box with a key that lives as long as the process. */
  credentials?: CredentialBox;
  /** Demo mode's sample panels. Left out: FixtureTransport's own; live mode has none. */
  demo?: DemoPanels;
  /** Live mode: how sign-ins handed over from the browser are checked and renewed on Sub2API panels. Left out: none is ever contacted. */
  sessions?: PanelSessionClient;
  /** Tests only: how a retry of a failed write of a browser sign-in waits (browser-session.ts SAVE_RETRY_MS). */
  wait?: (ms: number) => Promise<void>;
  /** Sign-ins kept in the owner's Chrome (relay.ts). Left out: a relay of this service's own. */
  relay?: BrowserRelay;
  /** Tests only: the own relay's waits (relay.ts RELAY_PICKUP_MS, PROVIDER_RELAY_POLL_WAIT_MS). */
  relayLimits?: { pickupMs?: number; pollWaitMs?: number };
  /**
   * How changes reach the providers' panels (their locks and wires). Left
   * out: the HttpTransport itself in live mode, sample panels (FakePanels)
   * in demo mode.
   */
  panels?: PanelAccess;
  /** Your Sub2API's address: its origin is sealed with every key a change makes, so an account create may send it there. */
  ownOrigin?: string;
  /** Tests only: the clock "not served" marks are aged by (not-served.ts). Left out: Date.now. */
  now?: () => number;
  /**
   * Stage 4: background work is on (live mode with UPSTREAMS_BACKGROUND, the
   * same as meta.background). Each provider's view then says when its next
   * background sync and quick address test are due. Left out: off.
   */
  background?: boolean;
};

/**
 * Stage 4: what the clean-up keeps of each provider's test logs (`tidyLogs`):
 * the newest 50 of each group and model, 5,000 in all, and every log of the
 * last 8 days (at most 5,000), which settling test spend reads
 * (test-spend.ts SETTLE_DAYS). Nothing goes by age alone, so a paid price
 * "as of" a test keeps its evidence.
 */
export const TEST_LOG_BOUNDS: LogBounds = { perPair: 50, newest: 5_000, recent: { ms: 8 * 86_400_000, max: 5_000 } };
/** Sync all's syncs at once: half of the transport's 4 slots, like the background syncs (scheduler.ts SYNCS_IN_FLIGHT). */
export const SYNC_ALL_IN_FLIGHT = 2;

/** The provider.* handlers of Stage 3 (panel-keys.ts and probe-live.ts), bound to this service. */
export type ProviderHandlers = PanelKeyHandlers & TestHandlers;

/**
 * A finished test: what the panel shows it charged (`spend`; `spentUsd` is
 * its known amount, the one today's budget books), what a later read of the
 * panel's logs looks for while part of it is not known (`pending`), and the
 * reply.
 */
export type TestFinish = { spentUsd: number; spend: TestSpend; pending?: PendingSpend; result: Record<string, unknown> };

/** What the change service calls to run price and speed tests (changes.ts TestHooks, same shape). */
export type ServiceTestHooks = {
  context(upstreamId: string, now: number): Promise<TestRunContext>;
  plan(kind: 'price_test' | 'speed_test', context: TestRunContext, input: ProbePlanInput | SpeedTestPlanInput): BuiltTestRun;
  begin(input: { kind: 'price_test' | 'speed_test'; upstreamId: string; changeId: string; built: BuiltTestRun; capUsd: number }): Promise<void>;
  timeUp(changeId: string, now: number): string | null;
  sentSoFar(changeId: string, keyStep: number): number | undefined;
  finish(input: { kind: 'price_test' | 'speed_test'; upstreamId: string; change: { id: string; steps: StepRecord[] }; built: BuiltTestRun; capUsd: number }): Promise<TestFinish>;
};

/** A model speed test's outcome: the provider with its addresses' new times, and what the panel charged for it. */
export type SpeedTestResult = Upstream & { changeId: string; spentUsd: number; spend: TestSpend; leftover: Array<{ name: string; keyId: string | null }>; billed?: BilledTokens };

/** The UTC day a spend counts for (yyyy-mm-dd). */
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

const notFound = () => new UpstreamsError(404, 'UPSTREAM_NOT_FOUND', 'This provider no longer exists.');
/** The provider is gone (deleted, maybe by another BFF). */
const isNotFound = (error: unknown) => error instanceof UpstreamsError && error.code === 'UPSTREAM_NOT_FOUND';
const isoOrNull = (time: number | null) => time === null ? null : new Date(time).toISOString();
const NEVER_SYNCED = { status: 'never', at: null, message: null, dataFrom: null } as const;

/**
 * The providers you buy from: adding and editing them, their pages, their
 * API addresses and icons, syncs (sync.ts), price changes (price-history.ts),
 * sign-ins (connection.ts) and price tests. Every change is load → change →
 * save through the store, one at a time per provider.
 */
export class UpstreamService implements UpstreamContext {
  readonly credentials: CredentialBox;
  readonly sessions: BrowserSessions;
  /** Sub2API sign-ins kept in the owner's Chrome, whose panels are read through it (relay.ts). */
  readonly relay: BrowserRelay;
  readonly demo?: DemoPanels;
  /** Syncs and speed tests running now. Process-local and never stored, so a crash cannot leave one stuck. */
  private readonly syncing = new Set<string>();
  /**
   * Stage 4: background syncs running now (syncScheduled). Kept apart from
   * `syncing`, so the page does not show them as syncing (and its quick
   * polling stays off); a manual Sync meanwhile joins the one running.
   */
  private readonly scheduled = new Map<string, Promise<void>>();
  /** The Sync all sending its syncs now: a second one answers 409 while any of its providers is still syncing. */
  private syncAllRun?: { ids: readonly string[] };
  /** Stage 4: background work is on (UpstreamServiceOptions.background). */
  private readonly background: boolean;
  private readonly routeTesting = new Set<string>();
  private readonly locks = new KeyedLock();
  /** Price and speed tests being sent (probe-live.ts). */
  readonly testRuns = new TestRuns();
  /** How changes reach the panels: undefined when this composition has none. */
  private readonly panelAccess?: PanelAccess;
  /** Each provider's platform once read, for panel wires made before their provider is read. */
  private readonly platforms = new Map<string, Platform>();
  private readonly ownOrigin?: string;
  /** Demo mode: the clock first bytes are timed on, which the sample panels move on as their replies "take" time. */
  private readonly demoClock?: () => number;
  /** Called after each sync this service ran (syncNow), with the provider's id: own.ts matches accounts to keys again. */
  private readonly synced = new Set<(id: string) => void>();
  /** What "not served" marks are aged by (UpstreamServiceOptions.now). */
  private readonly clock: () => number;
  /**
   * What the pages are worked out from, kept per provider with what it
   * depends on (`dataKey`), so a page reads and works out again only the
   * providers that changed: the assembled groups, prices and logs (working
   * prices out from logs is the costly part), the panel's error log, and the
   * price changes. Calls at the same time (the Overview sends nine) share
   * one piece of work. Process-local; a sync by another BFF changes the key,
   * so this one works it out again too.
   */
  private readonly kept = {
    assembled: new Map() as Kept<Assembled>,
    errors: new Map() as Kept<ProviderErrorLog[]>,
    changes: new Map() as Kept<PriceChange[]>,
  };
  /**
   * Each provider's last read as the last full read of the store handed it
   * out, with its version (`catalog`): the next read sends only the ones
   * that changed. Shared between calls: never change them.
   */
  private snapshots = new Map<string, KeptSnapshot>();
  /**
   * The last `providers()` answer and what it was worked out from, so calls
   * that find nothing changed get the very same array (own.ts keeps its
   * picture and reports by it).
   */
  private providersKept?: { key: unknown[]; value: ProviderData[] };

  constructor(
    readonly store: UpstreamStore = new MemoryUpstreamStore(),
    private readonly transport: UpstreamTransport = new FixtureTransport(),
    private readonly icons: IconFetcher = new FixtureIconFetcher(),
    private readonly prober: RouteProber = new FixtureRouteProber(),
    options: UpstreamServiceOptions = {},
  ) {
    this.demo = options.demo ?? (transport instanceof FixtureTransport ? transport.panels : undefined);
    this.credentials = options.credentials ?? createCredentialBox({ mode: 'demo' });
    this.sessions = new BrowserSessions(this, options.sessions ?? offlineSessionClient, undefined, options.wait);
    this.relay = options.relay ?? new BrowserRelay(ids => this.relayPairings(ids), undefined, options.relayLimits);
    // Demo mode: sample panels whose replies take their address's sample time, on a clock of their own (nothing really waits).
    const virtual = { ms: 0 };
    const panels = options.panels ?? (transport instanceof HttpTransport ? transport
      : this.demo ? new FakePanels({ demo: this.demo, firstByteMs: demoFirstByteMs(), wait: async ms => { virtual.ms += ms; } }) : undefined);
    if (panels) this.panelAccess = panels;
    if (!options.panels && this.demo) this.demoClock = () => performance.now() + virtual.ms;
    if (options.ownOrigin) this.ownOrigin = originOf(options.ownOrigin);
    this.clock = options.now ?? Date.now;
    this.background = options.background ?? false;
  }

  async edit(id: string, change: (record: UpstreamRecord) => void | Promise<void>, seal?: (record: UpstreamRecord) => string | null | undefined): Promise<UpstreamRecord> {
    return this.locks.run(id, async () => {
      const record = await this.store.getProvider(id);
      if (!record) throw notFound();
      const hadRelay = record.auth.method === 'browser_session' && record.auth.keptIn === 'chrome';
      await change(record);
      const sealed = seal?.(record);
      await this.store.saveProvider(record, sealed);
      if (hadRelay && sealed !== undefined) this.relay.drop(id);
      return record;
    });
  }

  /**
   * Demo mode: loads the sample providers with a fortnight of syncs behind
   * them, so changes the providers made in that time show up. Pine Proxy keeps
   * data from two days ago and a failed sync since.
   */
  async seed(now = Date.now()): Promise<void> {
    const demo = this.demo;
    if (!demo) throw new Error('The sample providers exist in demo mode only.');
    const instant = new FixtureTransport(() => 0, demo);
    const day = 86_400_000;
    for (const [index, seed] of demoSeeds.entries()) {
      demo.register(seed.id, { ...seed.kind, origin: now } as typeof seed.kind);
      const record: UpstreamRecord = {
        id: seed.id, name: seed.name, platform: seed.kind.platform, baseUrl: seed.baseUrl, website: seed.website ?? '', icon: null, iconCheckedAt: null,
        routes: seed.routes ?? [], routeTests: [], preferredRoute: null, errorLogRead: false, auth: authSummary(seed.auth), funding: structuredClone(seed.funding), notes: seed.notes,
        createdAt: new Date(now - 15 * day + index * 60_000).toISOString(), lastSync: { ...NEVER_SYNCED }, credentialsRejected: false,
      };
      await this.store.saveProvider(record, this.credentials.seal({ providerId: seed.id, origin: originOf(seed.baseUrl), auth: seed.auth }));
      for (const daysAgo of [14, 11, 7.5, 4.5, 2]) await runSync(this, instant, seed.id, now - daysAgo * day - index * 600_000);
      if (!seed.credentialsRejected) await runSync(this, instant, seed.id, now - Math.floor((index + 1) * 7 * 60_000));
      if (seed.credentialsRejected) {
        await this.edit(seed.id, current => { current.credentialsRejected = true; });
        await runSync(this, instant, seed.id, now - 40 * 60_000);
      }
      await this.refreshIcon(seed.id, new FixtureIconFetcher(() => 0), now);
      if (seed.routeTestedHoursAgo !== undefined) {
        const routeTests = await testRoutes(new FixtureRouteProber(0, 'seed'), this.routeUrls(record), 'quick', now - seed.routeTestedHoursAgo * 3_600_000);
        await this.edit(seed.id, current => { current.routeTests = routeTests; });
      }
    }
  }

  private async require(id: string): Promise<UpstreamRecord> {
    const record = await this.store.getProvider(id);
    if (!record) throw notFound();
    this.platforms.set(id, record.platform);
    return record;
  }

  private async loaded(record: UpstreamRecord): Promise<LoadedProvider> {
    const snapshot = await this.store.readSnapshot(record.id);
    const [sync, listings] = await Promise.all([currentSync(this.store, record.id, snapshot), listingStartsOf(this.store, record.id, snapshot)]);
    return { record, snapshot, sync, listings };
  }

  private async load(id: string): Promise<LoadedProvider> {
    return this.loaded(await this.require(id));
  }

  /** One provider's record and last read. */
  private async loadedRecord(id: string): Promise<{ record: UpstreamRecord; snapshot: ProviderSnapshot | undefined }> {
    const record = await this.require(id);
    return { record, snapshot: await this.store.readSnapshot(id) };
  }

  /** `listings`: when each listed price began, so requests from before it neither confirm nor contradict it (price-history.ts `listingStartsOf`). */
  private assembled({ record, snapshot, sync, listings }: LoadedProvider, settings: DashboardSettings): Assembled {
    if (!sync || !snapshot) return { groups: [], prices: [], logs: [], keys: [] };
    // Models found by asking the panel (found-models.ts) count for groups its own lists name none in.
    const result = assemble({ upstreamId: record.id, sync: withFound(sync, record.foundModels), usdPerRawUnit: usdPerRawOf(record, snapshot, settings), mappings: settings.mappings, observedAt: snapshot.observedAt, ...(listings ? { listings } : {}) });
    // Pairs a test found the panel does not serve (not-served.ts) say so on their price.
    return { ...result, prices: withNotServed(result.prices, activeNotServed(record.notServed, this.clock())), keys: providerKeys(result.logs) };
  }

  /**
   * What a provider's pages depend on besides its id: its last sync (a sync
   * replaces its read, logs, sync points and price changes; the sync points
   * give when each listed price began, `listingStartsOf`, so only a sync
   * changes that), a price test since then (`testedAt`), its funding and
   * name, and the settings' revision.
   */
  private dataKey(record: UpstreamRecord, snapshot: ProviderSnapshot | undefined, settings?: DashboardSettings): string {
    const notServed = activeNotServed(record.notServed, this.clock()).map(mark => [mark.group, mark.model, mark.at]);
    const found = (record.foundModels ?? []).map(entry => [entry.group, entry.at]);
    return JSON.stringify([record.lastSync.at, record.lastSync.status, snapshot?.observedAt ?? null, snapshot?.testedAt ?? null, fundingOf(record, snapshot), record.name, settings?.revision ?? null, notServed, found]);
  }

  /** A provider's assembled groups, prices and logs, worked out again only when its `dataKey` changed. Shared between calls: never change what it returns. */
  private async assembledFor(record: UpstreamRecord, snapshot: ProviderSnapshot | undefined, settings: DashboardSettings): Promise<Assembled> {
    return keep(this.kept.assembled, record.id, this.dataKey(record, snapshot, settings), async () => {
      const [sync, listings] = await Promise.all([currentSync(this.store, record.id, snapshot), listingStartsOf(this.store, record.id, snapshot)]);
      return this.assembled({ record, snapshot, sync, listings }, settings);
    });
  }

  /**
   * Every provider with its last read, oldest first, in one read of the
   * store (listProvidersWithSnapshots): reads held from the last call come
   * back as they are while unchanged. Shared: never change the reads.
   */
  private async catalog(): Promise<ProviderEntry[]> {
    const entries = await this.store.listProvidersWithSnapshots(this.snapshots);
    const kept = new Map<string, KeptSnapshot>();
    for (const { record, snapshot, snapshotVersion } of entries) if (snapshot && snapshotVersion !== undefined) kept.set(record.id, { version: snapshotVersion, snapshot });
    this.snapshots = kept;
    this.forgetOthers(entries.map(entry => entry.record));
    return entries;
  }

  /** Every provider with its last read and its assembled data, oldest first. */
  private async summaries(settings: DashboardSettings): Promise<Array<{ provider: LoadedProvider; data: Assembled; entry: ProviderEntry }>> {
    const entries = await this.catalog();
    return Promise.all(entries.map(async entry => {
      const { record, snapshot } = entry;
      return { provider: { record, snapshot }, data: await this.assembledFor(record, snapshot, settings), entry };
    }));
  }

  /** Drops what is kept for one provider, once this service changed its data. */
  private forget(id: string): void {
    for (const kept of Object.values(this.kept)) kept.delete(id);
  }

  /** Drops what is kept for providers that are gone (another BFF may have removed them). */
  private forgetOthers(records: UpstreamRecord[]): void {
    const ids = new Set(records.map(record => record.id));
    for (const kept of Object.values(this.kept)) for (const id of kept.keys()) if (!ids.has(id)) kept.delete(id);
  }

  private view({ record, snapshot }: LoadedProvider, settings: DashboardSettings, data: Assembled): Upstream {
    const funding = fundingOf(record, snapshot);
    return {
      id: record.id, name: record.name, platform: record.platform, baseUrl: record.baseUrl,
      website: this.website(record), websiteAuto: !record.website,
      icon: record.icon ? { url: record.icon.dataUrl, from: record.icon.from, site: record.icon.site, fetchedAt: record.icon.fetchedAt } : null,
      ...this.routeView(record),
      auth: record.auth.method === 'browser_session' && record.auth.keptIn === 'chrome' ? { ...record.auth, chrome: this.relay.status(record.id) } : record.auth, funding,
      usdPerUnit: usdPerUnit(funding, settings.usdPerCny), usdPerRawUnit: usdPerRawOf(record, snapshot, settings), notes: record.notes,
      balanceRaw: snapshot?.sync.balanceRaw ?? null, syncing: this.syncing.has(record.id), lastSync: record.lastSync.message ? { ...record.lastSync, message: providerErrorText(record.lastSync.message) } : record.lastSync,
      ...(this.background ? { nextSyncAt: isoOrNull(nextSyncDue(record, this.clock())) } : {}),
      counts: {
        groups: data.groups.length,
        models: new Set(data.prices.map(price => price.model)).size,
        fromApi: data.prices.filter(price => price.source === 'pricing_api').length,
        fromLogs: data.prices.filter(price => price.source === 'usage_logs').length,
        // A price the panel said it does not serve is not missing.
        missing: data.prices.filter(price => price.source === 'missing' && !price.notServed).length,
        unmatched: new Set(data.prices.filter(price => !price.catalogModelId).map(price => price.model)).size,
      },
    };
  }

  private async viewOf(provider: LoadedProvider): Promise<Upstream> {
    const settings = await this.store.readSettings();
    return this.view(provider, settings, await this.assembledFor(provider.record, provider.snapshot, settings));
  }

  private website(record: Pick<UpstreamRecord, 'website' | 'baseUrl'>): string | null {
    return record.website || defaultWebsite(record.baseUrl);
  }

  /** The panel address first (it always serves the API too), then the extra routes. Public for the scheduler (scheduler.ts), which works out when each provider's addresses are due. */
  routeUrls(record: Pick<UpstreamRecord, 'baseUrl' | 'routes'>): string[] {
    return [originOf(record.baseUrl), ...record.routes.map(route => route.url)];
  }

  /** Extra routes without duplicates or the panel address itself. */
  private cleanRoutes(baseUrl: string, routes: UpstreamInput['routes']): UpstreamRecord['routes'] {
    const seen = new Set([originOf(baseUrl)]);
    return routes.filter(route => !seen.has(route.url) && Boolean(seen.add(route.url))).map(route => ({ url: route.url, label: route.label }));
  }

  private cleanPreferred(urls: string[], preferred: string | null): string | null {
    if (!preferred) return null;
    const origin = originOf(preferred);
    if (!urls.includes(origin)) throw new UpstreamsError(400, 'ROUTE_UNKNOWN', 'The address to use must be one of this provider’s addresses.');
    return origin;
  }

  private routeView(record: UpstreamRecord): Pick<Upstream, 'routes' | 'route'> {
    const urls = this.routeUrls(record);
    const tests = record.routeTests.filter(test => urls.includes(test.url));
    const fastest = fastestRoute(tests);
    const labels = new Map(record.routes.map(route => [route.url, route.label]));
    return {
      routes: urls.map((url, index) => ({ url, label: index === 0 ? 'Panel address' : labels.get(url) ?? '', panel: index === 0, test: tests.find(test => test.url === url) ?? null })),
      route: {
        fastest, preferred: record.preferredRoute ?? fastest ?? urls[0]!, pinned: Boolean(record.preferredRoute), testedAt: tests[0]?.testedAt ?? null, mode: tests[0]?.mode ?? null,
        ...(this.background ? { nextTestAt: isoOrNull(nextRouteTestDue(record, urls, this.clock())) } : {}),
      },
    };
  }

  /**
   * Times every address of a saved provider with the free quick test. The
   * model speed test needs a temporary key and spends balance, so it is a
   * change (changes.ts `test`, planned by probe-live.ts planSpeedTest).
   */
  async testRoutes(id: string): Promise<Upstream> {
    // Checked before anything is awaited (runRouteTest marks it at once), so two tests can never start together.
    if (this.routeTesting.has(id)) throw new UpstreamsError(409, 'ROUTE_TEST_RUNNING', 'A route test is already running for this provider.');
    await this.runRouteTest(id, false);
    return this.viewOf({ record: await this.require(id), snapshot: await this.store.readSnapshot(id) });
  }

  /**
   * Stage 4: the background quick test of one provider's addresses (the
   * scheduler's, every ROUTES_EVERY_MS). Skipped when a test of it is
   * running, it is gone, or it is not due (schedule.ts `nextRouteTestDue`: a
   * paid model result younger than 7 days is never replaced). Free and
   * unauthenticated: no key, no sign-in, never the paid model test, and no
   * address is switched.
   */
  async testRoutesScheduled(id: string): Promise<'ok' | 'skipped'> {
    if (this.routeTesting.has(id)) return 'skipped';
    try {
      return await this.runRouteTest(id, true) ? 'ok' : 'skipped';
    } catch (error) {
      if (isNotFound(error)) return 'skipped';
      throw error;
    }
  }

  /**
   * Times every address of a saved provider with the free quick test (always
   * 'quick') and keeps the results. `scheduled`: only when it is due, and a
   * paid model result saved while it ran is kept. Returns whether its
   * results were kept.
   */
  private async runRouteTest(id: string, scheduled: boolean): Promise<boolean> {
    // Marked before anything is awaited, so two tests can never start together.
    this.routeTesting.add(id);
    try {
      const record = await this.require(id);
      const urls = this.routeUrls(record);
      const now = scheduled ? this.clock() : Date.now();
      if (scheduled && nextRouteTestDue(record, urls, now) > now) return false;
      const results = await testRoutes(this.prober, urls, 'quick', now);
      let kept = false;
      await this.edit(id, current => {
        // A paid speed test that finished meanwhile wins: its result is kept for 7 days.
        if (scheduled && nextRouteTestDue(current, this.routeUrls(current), this.clock()) > this.clock()) return;
        current.routeTests = results;
        kept = true;
      });
      return kept;
    } finally { this.routeTesting.delete(id); }
  }

  /** Times the addresses typed into the provider form, before it is saved. Free quick test only. */
  async testRouteDraft(input: { baseUrl: string; routes: UpstreamInput['routes'] }) {
    const urls = this.routeUrls({ baseUrl: input.baseUrl, routes: this.cleanRoutes(input.baseUrl, input.routes) });
    const results = await testRoutes(this.prober, urls, 'quick', Date.now());
    return { results, fastest: fastestRoute(results) };
  }

  /** Each provider's own error log, and whether it can be read, for the Errors view. */
  async errorPanels(): Promise<Array<{ upstreamId: string; upstreamName: string; errors: ProviderErrorLog[]; state: 'read' | 'empty' | 'unsupported' | 'unreadable'; note: string }>> {
    return Promise.all((await this.catalog()).map(async ({ record, snapshot }) => {
      const base = { upstreamId: record.id, upstreamName: record.name };
      if (record.platform === 'oneapi') return { ...base, errors: [], state: 'unsupported' as const, note: 'One API keeps no error log for users. Only what your Sub2API saw is shown.' };
      const errors = await this.errorLog(record, snapshot);
      if (record.lastSync.status === 'error') return { ...base, errors, state: 'unreadable' as const, note: errors.length ? 'The sign-in is failing, so its error log cannot be read now. Showing what the last good sync read.' : 'The sign-in is failing, so its error log cannot be read.' };
      if (!record.errorLogRead) return { ...base, errors: [], state: 'unreadable' as const, note: 'Not read yet: it is read with each sync.' };
      if (!errors.length) return { ...base, errors: [], state: 'empty' as const, note: record.platform === 'newapi' ? 'The panel returned no error logs. Its admin may have error logging turned off.' : 'No failures recorded.' };
      return { ...base, errors, state: 'read' as const, note: 'Read with every sync.' };
    }));
  }

  /**
   * The panel's own error log as kept, labelled like its usage logs (an error
   * whose group is a seller channel counts for your account's group): only a
   * sync changes it, so it is read again only after one. Shared: never change what it returns.
   */
  private async errorLog(record: UpstreamRecord, snapshot: ProviderSnapshot | undefined): Promise<ProviderErrorLog[]> {
    return keep(this.kept.errors, record.id, JSON.stringify([record.lastSync.at, record.lastSync.status]), async () => {
      const errors = await this.store.readLogs(record.id, 'error');
      return snapshot ? labelLogs(errors, snapshot.sync.groups.map(group => group.name), snapshot.sync.accountGroup) : errors;
    });
  }

  /** Looks the icon up again; a failure keeps the icon it had. */
  private async refreshIcon(id: string, fetcher: IconFetcher = this.icons, now = Date.now()): Promise<void> {
    const record = await this.require(id);
    const icon = await findIcon(fetcher, this.website(record), record.baseUrl, now);
    await this.edit(id, current => {
      if (icon || !current.icon) current.icon = icon;
      current.iconCheckedAt = new Date(now).toISOString();
    });
  }

  async list(): Promise<Upstream[]> {
    const settings = await this.store.readSettings();
    return (await this.summaries(settings)).map(({ provider, data }) => this.view(provider, settings, data));
  }

  /**
   * Every provider with its groups, prices, logs and keys, for margins,
   * comparison and matching. Shared between calls: never change them. While
   * no record, read, assembled data, settings or running sync changed, it is
   * the very same array as the last call's, so what is worked out from it can
   * be kept by it (own.ts). Its views' next background times are as of when
   * it was worked out: the provider list (`list`) shows those.
   */
  async providers(forReport?: DashboardSettings): Promise<ProviderData[]> {
    const settings = forReport ?? await this.store.readSettings();
    const summaries = await this.summaries(settings);
    const key: unknown[] = [JSON.stringify(settings), ...summaries.flatMap(({ entry, data }) => [entry.record.id, entry.recordVersion, entry.snapshotVersion ?? null, data, this.syncing.has(entry.record.id)])];
    const kept = this.providersKept;
    if (kept && kept.key.length === key.length && kept.key.every((item, index) => item === key[index])) return kept.value;
    const value = summaries.map(({ provider, data }) => ({ upstream: this.view(provider, settings, data), groups: data.groups, prices: data.prices, logs: data.logs, keys: data.keys }));
    this.providersKept = { key, value };
    return value;
  }

  /** Calls `listener` with a provider's id after each sync of it this service runs. Returns how to stop. */
  onSynced(listener: (id: string) => void): () => void {
    this.synced.add(listener);
    return () => this.synced.delete(listener);
  }

  async detail(id: string): Promise<UpstreamDetail> {
    const settings = await this.store.readSettings();
    const record = await this.require(id);
    const provider: LoadedProvider = { record, snapshot: await this.store.readSnapshot(id) };
    const data = await this.assembledFor(record, provider.snapshot, settings);
    return {
      upstream: this.view(provider, settings, data), groups: data.groups, prices: data.prices,
      endpoints: adapters[provider.record.platform].endpoints.map(({ path, note }) => ({ path, note })),
      platformVersion: provider.snapshot?.sync.platformVersion ?? null,
      ...(record.modelTests?.length ? { modelTests: record.modelTests } : {}),
    };
  }

  async logs(id: string, filter: { group?: string; model?: string; derivedOnly?: boolean }): Promise<LogPage> {
    const record = await this.require(id);
    let items = (await this.assembledFor(record, await this.store.readSnapshot(id), await this.store.readSettings())).logs;
    if (filter.group) items = items.filter(log => log.group === filter.group);
    if (filter.model) items = items.filter(log => log.model === filter.model);
    if (filter.derivedOnly) items = items.filter(log => log.usedFor);
    return { items: items.slice(0, 200), total: items.length };
  }

  async create(input: UpstreamInput): Promise<Upstream> {
    checkProviderInput(this, input);
    if ((await this.store.listProviders()).some(record => record.baseUrl === input.baseUrl)) throw new UpstreamsError(409, 'UPSTREAM_EXISTS', 'A provider with this address is already added.');
    const id = `${input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'provider'}-${randomUUID().slice(0, 6)}`;
    // A browser sign-in has nothing to store yet: the provider waits for Connect (connect.ts).
    const browser = input.auth.method === 'browser_session' ? browserSessionForm(undefined, input) : undefined;
    const auth = browser ? undefined : resolveAuth(input.auth, input.platform);
    const routes = this.cleanRoutes(input.baseUrl, input.routes);
    const record: UpstreamRecord = {
      id, name: input.name, platform: input.platform, baseUrl: input.baseUrl, website: input.website, icon: null, iconCheckedAt: null,
      routes, routeTests: [], preferredRoute: this.cleanPreferred(this.routeUrls({ baseUrl: input.baseUrl, routes }), input.preferredRoute),
      errorLogRead: false, auth: browser ? browser.summary : authSummary(auth!), funding: input.funding, notes: input.notes,
      createdAt: new Date().toISOString(), lastSync: { ...NEVER_SYNCED }, credentialsRejected: false,
    };
    this.demo?.register(id, templateFor(input.platform, id));
    await this.store.saveProvider(record, auth ? this.credentials.seal({ providerId: id, origin: originOf(input.baseUrl), auth }) : undefined);
    const settings = await this.store.readSettings();
    if (!browser) void this.syncNow(id).catch(() => { /* Recorded on the provider. */ });
    void this.refreshIcon(id).catch(() => { /* Shown without an icon. */ });
    // A free quick test straight away, so the provider page opens with the fastest address known.
    void this.testRoutes(id).catch(() => { /* Shown as not tested. */ });
    return this.view({ record }, settings, this.assembled({ record }, settings));
  }

  async update(id: string, input: UpstreamInput): Promise<Upstream> {
    checkProviderInput(this, input);
    let siteChanged = false;
    let seal: ((record: UpstreamRecord) => string | null | undefined) | undefined;
    const record = await this.edit(id, async current => {
      if (input.platform !== current.platform) throw new UpstreamsError(400, 'PLATFORM_FIXED', 'The platform cannot change. Add the panel again as a new provider.');
      // A browser sign-in stays while the method and the panel's origin do; otherwise what was stored (a password, a token pair) is dropped.
      const browser = input.auth.method === 'browser_session' ? browserSessionForm(current, input) : undefined;
      const auth = browser ? undefined : resolveAuth(input.auth, current.platform, await reusableAuth(this, current, input));
      siteChanged = input.baseUrl !== current.baseUrl || input.website !== current.website;
      const routes = this.cleanRoutes(input.baseUrl, input.routes);
      const urls = this.routeUrls({ baseUrl: input.baseUrl, routes });
      const preferredRoute = this.cleanPreferred(urls, input.preferredRoute);
      if (secretGiven(input.auth) || browser) current.credentialsRejected = false;
      Object.assign(current, { name: input.name, baseUrl: input.baseUrl, website: input.website, funding: input.funding, notes: input.notes, routes, preferredRoute, auth: browser ? browser.summary : authSummary(auth!) });
      current.routeTests = current.routeTests.filter(test => urls.includes(test.url));
      if (siteChanged) current.icon = null;
      seal = browser
        ? () => browser.credentials === 'keep' ? undefined : null
        : changed => this.credentials.seal({ providerId: id, origin: originOf(changed.baseUrl), auth: auth! });
    }, changed => seal!(changed));
    const view = await this.viewOf({ record, snapshot: await this.store.readSnapshot(id) });
    if (siteChanged) void this.refreshIcon(id).catch(() => { /* Shown without an icon. */ });
    return view;
  }

  async remove(id: string): Promise<void> {
    if (!await this.locks.run(id, () => this.store.deleteProvider(id))) throw notFound();
    this.relay.drop(id);
    this.forget(id);
    this.demo?.forget(id);
  }

  async sync(id: string): Promise<UpstreamDetail> {
    if (this.syncing.has(id)) throw new UpstreamsError(409, 'SYNC_RUNNING', 'A sync is already running for this provider.');
    // A background sync of it is running: this one waits for it (one read of the panel) instead of starting another.
    const running = this.scheduled.get(id);
    if (running) await running;
    else await this.syncNow(id, true);
    return this.detail(id);
  }

  /**
   * Sync all (the owner's ask, 12 Dec 2026): every provider that can be synced
   * now, SYNC_ALL_IN_FLIGHT at a time in the background. Each is shown as
   * syncing from the start, so the page follows them all. Left out, with why:
   * a sign-in the panel refused, a browser sign-in that is not connected, or
   * one kept in a Chrome that is not checking in. One already syncing is not
   * synced twice. Answers at once; each sync's failure is recorded on its
   * provider, as for Sync now.
   */
  async syncAll(): Promise<SyncAllResult> {
    const run = this.syncAllRun;
    if (run && run.ids.some(id => this.syncing.has(id))) throw new UpstreamsError(409, 'SYNC_ALL_RUNNING', 'Sync all is already running. Each provider shows when its sync ends.');
    const queue: string[] = [];
    const skipped: SyncAllResult['skipped'] = [];
    let already = 0;
    for (const record of await this.store.listProviders()) {
      const reason = syncSkipReason(record);
      const why = reason === 'rejected' ? 'the panel refused its sign-in: enter it again first'
        : reason === 'needs_connect' ? 'it is not connected: press Connect first'
        : this.waitsForChrome(record) ? 'its sign-in is kept in Chrome, which is not checking in now' : undefined;
      if (why) { skipped.push({ id: record.id, name: record.name, why }); continue; }
      if (this.syncing.has(record.id) || this.scheduled.has(record.id)) { already++; continue; }
      queue.push(record.id);
    }
    // Shown as syncing at once, also while waiting for their turn; Sync now on one of them answers SYNC_RUNNING meanwhile.
    for (const id of queue) this.syncing.add(id);
    if (queue.length) void this.sendSyncAll(queue);
    return { started: queue.length, already, skipped };
  }

  /** Sync all's syncs, SYNC_ALL_IN_FLIGHT at a time. Each one's `syncNow` stops showing it as syncing when it ends. */
  private async sendSyncAll(queue: string[]): Promise<void> {
    const run = { ids: queue };
    this.syncAllRun = run;
    const waiting = [...queue];
    const worker = async () => {
      for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) {
        try { await this.syncNow(id); } catch { /* Recorded on the provider, or it was removed meanwhile. */ }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(SYNC_ALL_IN_FLIGHT, waiting.length) }, worker));
    } finally {
      for (const id of waiting) this.syncing.delete(id);
      if (this.syncAllRun === run) this.syncAllRun = undefined;
    }
  }

  /** Right after Connect stored a sign-in: a sync in the background, so the provider's page fills in. */
  syncAfterConnect(id: string): void {
    if (this.syncing.has(id) || this.scheduled.has(id)) return;
    void this.syncNow(id).catch(() => { /* Recorded on the provider. */ });
  }

  /**
   * Stage 4: the background sync of one provider (the scheduler's, every
   * SYNC_EVERY_MS). Skipped when it is gone, a sync of it is running, or it
   * is not synced in the background (schedule.ts `syncSkipReason`: a refused
   * sign-in, or a browser sign-in that is not connected), so its `lastSync`
   * stays the last real attempt and `credentialsRejected` is never touched.
   * Otherwise the same sync as Sync now, not shown as syncing. A failure of
   * the panel is recorded on the provider and answered 'failed'; a storage
   * failure throws.
   */
  async syncScheduled(id: string): Promise<'ok' | 'failed' | 'skipped'> {
    if (this.syncing.has(id) || this.scheduled.has(id)) return 'skipped';
    const record = await this.store.getProvider(id);
    if (!record || syncSkipReason(record) !== null) return 'skipped';
    // A sign-in kept in Chrome is read only while Chrome checks in: until then the sync waits, and runs once it does (it is overdue by then).
    if (this.waitsForChrome(record)) return 'skipped';
    // Checked again: a Sync now may have started while the record was read.
    if (this.syncing.has(id) || this.scheduled.has(id)) return 'skipped';
    const running = this.syncNow(id, false, { shown: false });
    this.scheduled.set(id, running);
    try {
      await running;
    } catch (error) {
      if (isNotFound(error)) return 'skipped';
      throw error;
    } finally {
      this.scheduled.delete(id);
    }
    const after = await this.store.getProvider(id);
    if (!after) return 'skipped';
    return after.lastSync.status === 'ok' ? 'ok' : 'failed';
  }

  /**
   * Stage 4: the clean-up of one provider's logs (the scheduler's retention
   * job), under its lock and without saving its record: error logs older
   * than ERROR_LOG_DAYS go, also for providers that no longer sync, and test
   * logs are kept within TEST_LOG_BOUNDS. A provider that is gone is skipped.
   */
  async tidyLogs(id: string, now: number): Promise<void> {
    try {
      await this.locks.run(id, async () => {
        await this.store.mergeLogs(id, 'error', [], { dropBefore: new Date(now - ERROR_LOG_DAYS * 86_400_000).toISOString() });
        await this.store.mergeLogs(id, 'test', [], { keep: TEST_LOG_BOUNDS });
      });
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    } finally {
      // Its error log and prices are read again next time.
      this.forget(id);
    }
  }

  /**
   * Marks the provider as syncing at once (before anything is awaited), then
   * syncs it, and looks its icon up when that is old. `refuseUnconnected`:
   * a provider waiting for Connect answers 409 CONNECT_REQUIRED instead.
   * `shown: false` (a background sync): not marked as syncing, so the page
   * does not show it; the caller keeps it in `scheduled` instead.
   */
  private async syncNow(id: string, refuseUnconnected = false, options: { shown?: boolean } = {}): Promise<void> {
    const shown = options.shown ?? true;
    if (shown) this.syncing.add(id);
    try {
      const record = await this.require(id);
      if (refuseUnconnected && record.auth.method === 'browser_session' && record.auth.state !== 'connected') {
        throw new UpstreamsError(409, 'CONNECT_REQUIRED', record.auth.reason ?? NOT_CONNECTED);
      }
      const kind = this.demo?.kindFor(id, record.platform);
      if (kind && kind.origin === undefined) kind.origin = Date.now();
      const now = Date.now();
      const stale = !record.iconCheckedAt || now - Date.parse(record.iconCheckedAt) > ICON_MAX_AGE_MS;
      await Promise.all([runSync(this, this.transport, id, now), stale ? this.refreshIcon(id, this.icons, now) : undefined]);
    } finally {
      if (shown) this.syncing.delete(id);
      this.forget(id);
    }
    for (const listener of this.synced) {
      try { listener(id); } catch { /* A listener's failure is its own. */ }
    }
  }

  /** Signs in and reads the account, without saving anything (connection.ts). */
  async testConnection(input: UpstreamInput, id?: string): Promise<ConnectionTest> {
    return testConnection(this, this.transport, input, id);
  }

  /** Changes each provider made to multipliers and prices (price-history.ts). */
  async changes(upstreamId?: string): Promise<PriceChange[]> {
    const entries = upstreamId ? [await this.loadedRecord(upstreamId)] : await this.catalog();
    const lists = await Promise.all(entries.map(({ record, snapshot }) => this.changesOf(record, snapshot)));
    // Each list is newest first already; together they are ordered as one list of every provider's would be.
    return lists.flat().sort((left, right) => right.at.localeCompare(left.at));
  }

  /** One provider's changes, worked out again only when its `dataKey` changed. Shared: never change what it returns. */
  private async changesOf(record: UpstreamRecord, snapshot: ProviderSnapshot | undefined): Promise<PriceChange[]> {
    return keep(this.kept.changes, record.id, this.dataKey(record, snapshot),
      async () => providerChanges(this.store, [{ record, snapshot, sync: await currentSync(this.store, record.id, snapshot) }]));
  }

  /** One model's price in one group over time (price-history.ts). */
  async priceHistory(id: string, group: string, model: string): Promise<PriceHistory> {
    return priceHistory(this.store, await this.store.readSettings(), await this.load(id), group, model);
  }

  // ---------------------------------------------------------------- Price tests


  /**
   * How each of a provider's models is tested (test-api.ts testApiOf): by
   * its group as the last sync read it (a Sub2API group's own type) and what
   * the price list and the usage logs say of it there (testFactsOf), or why
   * it is not tested this way. A group of a type the dashboard does not
   * know, or of none (one the last sync does not list, or synced before its
   * type was read), goes by your choice, else the provider's logs, else the
   * model's name (formatHintsOf).
   */
  private testApis(provider: LoadedProvider, data: Assembled): (price: Pick<GroupModelPrice, 'group' | 'model' | 'billing'>) => TestApiChoice {
    const groups = new Map(data.groups.map(group => [group.name, group]));
    const facts = testFactsOf(provider.sync);
    const hints = provider.record.platform === 'sub2api' ? formatHintsOf({ groups: data.groups, logs: data.logs, choices: provider.record.testFormats }) : undefined;
    return price => {
      const known = facts(price.group, price.model);
      return testApiOf({ platform: provider.record.platform, model: price.model, billing: price.billing, group: groups.get(price.group), facts: known, format: hints?.(price.group, { name: price.model, types: known?.apiTypes }) });
    };
  }

  /**
   * Your choice of how test requests are sent to a Sub2API group type the
   * dashboard does not know, or to one group the panel gives no type
   * (TestFormat). `api: null` forgets it, so the logs or the model's name
   * pick again. Kept by the dashboard only: nothing changes on the panel.
   */
  async setTestFormat(id: string, input: TestFormatInput): Promise<ProbePlan> {
    const settings = await this.store.readSettings();
    const provider = await this.load(id);
    if (provider.record.platform !== 'sub2api') throw new UpstreamsError(400, 'TEST_FORMAT_NOT_SUB2API', 'Only Sub2API panels pick a format per group type. Other panels always take chat completions.');
    const groups = this.assembled(provider, settings).groups;
    const type = input.type?.trim(), group = input.group?.trim();
    // A type of a group, or of a model in a mixed group (as the price list gives it).
    const listedTypes = [...provider.sync?.listed ?? [], ...provider.sync?.unpricedModels ?? []].map(item => item.apiType);
    if (type !== undefined && !groups.some(item => item.apiType === type) && !listedTypes.includes(type)) throw new UpstreamsError(400, 'TEST_FORMAT_UNKNOWN', `No group of type “${sub2apiTypeLabel(type)}” is listed on this provider. Sync it, then choose again.`);
    if (group !== undefined && !groups.some(item => item.name === group)) throw new UpstreamsError(400, 'TEST_FORMAT_UNKNOWN', 'This group is not listed on this provider. Sync it, then choose again.');
    const at = new Date(this.clock()).toISOString();
    await this.edit(id, record => {
      const others = (record.testFormats ?? []).filter(choice => type !== undefined ? choice.type !== type : choice.group !== group);
      const next = input.api ? [...others, { ...(type !== undefined ? { type } : { group: group! }), api: input.api, at }] : others;
      if (next.length) record.testFormats = next; else delete record.testFormats;
    });
    this.forget(id);
    return this.probePlan(id);
  }

  /**
   * What can be tested on a provider: every model of every group (the
   * owner's rule, 9 Dec 2026). Each says why: its price is still missing, it
   * is the cheapest listed price of its group not checked yet (one per
   * group checks the group's billing), or its price is known already and it
   * can be tested again. On Sub2API panels, the groups the panel lists no
   * model in, whose models a test can find by asking the panel.
   */
  /** Keeps the result of a daily model discovery on the provider's record (daily-find.ts). */
  async noteDailyFind(id: string, result: DailyFind): Promise<void> {
    await this.edit(id, record => { record.dailyFind = result; });
  }

  async probePlan(id: string): Promise<ProbePlan> {
    return this.planProbe(await this.load(id), await this.store.readSettings());
  }

  private planProbe(provider: LoadedProvider, settings: DashboardSettings): ProbePlan {
    const { record, snapshot } = provider;
    const data = this.assembled(provider, settings);
    const usdPerRaw = usdPerRawOf(record, snapshot, settings);
    const funding = fundingOf(record, snapshot);
    const rawIsYuan = funding.unit === 'CNY' && funding.unitsPerRawUnit === 1;
    const multipliers = new Map(data.groups.map(group => [group.name, group.multiplier]));
    const estimate = (price: GroupModelPrice, requests: number): number => {
      let perMillion: PriceComponents | null = price.real;
      if (!perMillion) {
        // No price yet: guess from the official price, priced high on purpose so the estimate is a ceiling.
        const official = price.catalogModelId ? catalogModel(price.catalogModelId)?.official : undefined;
        const factor = (multipliers.get(price.group) ?? 1) * usdPerRaw * (rawIsYuan ? settings.usdPerCny : 1);
        perMillion = { input: (official?.input ?? 10) * factor, output: (official?.output ?? 40) * factor };
      }
      if (perMillion.perRequest !== undefined) return perMillion.perRequest * requests;
      return TEST_SHAPES.slice(0, requests).reduce((sum, [input, output]) => sum + (input * (perMillion!.input ?? 0) + output * (perMillion!.output ?? 0)) / 1e6, 0);
    };
    const candidates: ProbeCandidate[] = [];
    const testApi = this.testApis(provider, data);
    // Missing, or listed but charged in a way its logs cannot price yet (a part the list shows as free).
    // Not served there (not-served.ts), or not testable this way (test-api.ts): listed so the dialog says why, never offered.
    const skipOf = (price: GroupModelPrice) => {
      if (price.notServed) return { skip: notServedText(price.notServed), notServed: price.notServed };
      const choice = testApi(price);
      // A group of a type the dashboard does not know: how its format was picked, so the dialog can show it and let you choose.
      return { ...(choice.api ? {} : { skip: choice.why ?? 'Not tested this way yet.' }), ...(choice.format ? { format: choice.format } : {}) };
    };
    const pairKey = (item: { group: string; model: string }) => `${item.group}\u0000${item.model}`;
    const offered = new Set<string>();
    const factors = logsShowFactors(data.logs);
    // Its cache price is not known, and the panel's rows would show what a cache read cost (Sub2API: each part's cost; New API: exact factors).
    const cacheable = (price: GroupModelPrice) => price.billing === 'token' && !price.notServed && price.real?.cacheRead === undefined
      && (record.platform === 'sub2api' || factors) && Boolean(testApi(price).api);
    // Measure speed and cache: its quick test's requests, for a model priced by tokens that a test can reach.
    const testPrice = this.testPrices(provider, settings, data);
    const quickCount = quickTestRequestsOf(settings);
    const measureOf = (price: GroupModelPrice): ProbeCandidate['measure'] => {
      if (price.billing !== 'token' || price.notServed || !testApi(price).api) return undefined;
      const shapes = quickShapesOf(testPrice(price), quickCount);
      return shapes ? { requests: shapes.length, estimateUsd: Number(shapes.reduce((sum, shape) => sum + shape.estimateUsd, 0).toPrecision(3)) } : undefined;
    };
    const offer = (price: GroupModelPrice, reason: ProbeCandidate['reason'], requests: number) => {
      if (offered.has(pairKey(price))) return;
      offered.add(pairKey(price));
      const measure = measureOf(price);
      candidates.push({ group: price.group, model: price.model, reason, requests, estimateUsd: Number(estimate(price, requests).toPrecision(3)), ...skipOf(price), ...(cacheable(price) ? {
        cacheable: true as const,
        cacheEstimateUsd: cachePairOf(testPrice(price)).reduce((sum, shape) => sum + shape.estimateUsd, 0),
      } : {}), ...(measure ? { measure } : {}) });
    };
    for (const price of data.prices.filter(item => item.source === 'missing' || (item.charged && !item.real))) {
      offer(price, 'missing', autoTestRequests(price, record.platform, factors));
    }
    for (const group of data.groups) {
      // Listed prices nothing has checked: no request since each was listed, so one whose listing changed after its last check too (`listedChangedAt`).
      const listed = data.prices.filter(price => price.group === group.name && price.source === 'pricing_api' && price.billing === 'token' && !price.logCheck && !price.charged);
      // The cheapest one that can be tested; when none can (the group's type is not tested), the cheapest, shown with why.
      const served = listed.filter(price => !price.notServed).sort((left, right) => (left.real?.input ?? 0) - (right.real?.input ?? 0));
      const first = served.find(price => testApi(price).api) ?? served[0];
      if (first) offer(first, 'spot_check', 1);
      for (const price of listed.filter(item => item.notServed)) offer(price, 'spot_check', 1);
    }
    // Every other model the provider offers: its price is known; one request tests it again.
    for (const price of data.prices) offer(price, 'known', 1);
    const findable = findableGroups({ platform: record.platform, groups: data.groups.map(group => group.name), sync: provider.sync, known: data.prices, found: record.foundModels });
    const balanceRaw = snapshot?.sync.balanceRaw ?? null;
    // The daily model discovery (daily-find.ts): its last result, and when the next is due if it runs.
    const daily = findable ? { ...(record.dailyFind ? { last: record.dailyFind } : {}), nextAt: isoOrNull(nextDailyFindDue(record, this.clock())) } : undefined;
    return { upstreamId: record.id, platform: record.platform, candidates, ...(findable ? { findable } : {}), ...(daily ? { daily } : {}), balanceUsd: balanceRaw === null ? null : Number((balanceRaw * usdPerRaw).toFixed(2)) };
  }

  // ---------------------------------------------------------------- Stage 3: changes on panels

  /**
   * One provider's panel as a change's step uses it (ops.ts PanelWire): live,
   * through the HttpTransport with the stored sign-in (opened on the first
   * request, renewals sealed and kept, as a sync does); demo, a sample panel
   * (FakePanels). One attempt per request. It takes no lock: the change
   * service holds the provider for the whole run, whether apply, a test,
   * retry, undo, clean-up or Check again (HttpTransport.hold).
   */
  panelWire(upstreamId: string): PanelWire {
    const access = this.panelAccess;
    let inner: Promise<PanelWire> | undefined;
    const open = () => inner ??= (async () => {
      if (!access) throw new UpstreamsError(503, 'PANELS_UNAVAILABLE', 'Changes on providers’ panels are not available on this server.');
      const record = await this.require(upstreamId);
      this.platforms.set(upstreamId, record.platform);
      return access.wire({ id: upstreamId, name: record.name, platform: record.platform }, () => this.panelTarget(upstreamId));
    })().catch((error: unknown) => { inner = undefined; throw error; });
    const platforms = this.platforms;
    return {
      upstreamId,
      // Handlers go by each op's own platform; this one is known once the provider was read.
      get platform(): Platform { return platforms.get(upstreamId) ?? 'sub2api'; },
      request: async (method, path, body, headers) => (await open()).request(method, path, body, headers),
      withKey: async input => (await open()).withKey(input),
    };
  }

  /** A provider's stored sign-in, opened for a change's wire: renewed sessions are sealed and kept, as a sync keeps them. */
  private async panelTarget(id: string): Promise<TransportTarget> {
    const record = await this.require(id);
    if (record.auth.method === 'browser_session' && record.auth.state !== 'connected') throw new UpstreamsError(409, 'CONNECT_REQUIRED', record.auth.reason ?? NOT_CONNECTED);
    const opened = await openStored(this, record);
    return {
      record, auth: opened.auth,
      saveAuth: async renewed => {
        const sealed = await sealAgain(this, id, opened, renewed);
        if (sealed) Object.assign(opened, { sealed, auth: renewed, reseal: false });
      },
      ...this.signInOf(record),
    };
  }

  /** Whether a provider's sign-in is kept in a Chrome that is not checking in now: background work on its panel waits. */
  waitsForChrome(record: UpstreamRecord): boolean {
    return record.auth.method === 'browser_session' && record.auth.keptIn === 'chrome' && !this.relay.online(record.id);
  }

  /** How a read of a provider reaches its panel's sign-in: the server's own pair (Connect), or the one kept in Chrome (relay.ts). */
  signInOf(record: UpstreamRecord): Pick<TransportTarget, 'session' | 'relay'> {
    if (record.auth.method !== 'browser_session') return {};
    return record.auth.keptIn === 'chrome' ? { relay: this.relay.panel(this, record) } : { session: this.sessions.handle(record) };
  }

  /** Read the current pairings together. Never cache decrypted hashes between checks.
   * A store failure must reach the caller so the extension retries instead of unpairing. */
  private async relayPairings(ids: readonly string[]): Promise<Map<string, string>> {
    const hashes = new Map<string, string>();
    for (const { id, baseUrl, credentials } of await this.store.readRelayCredentials(ids)) {
      try {
        const auth = this.credentials.open(credentials, { providerId: id, origin: originOf(baseUrl) });
        if (auth.method === 'browser_relay') hashes.set(id, auth.secretHash);
      } catch { /* An unreadable or mismatched credential never authenticates. */ }
    }
    return hashes;
  }

  /** Where a provider's keys may go: its listed API addresses (the preferred one first) and your Sub2API's origin. */
  private async originsOf(id: string, own: string | null): Promise<{ provider: string[]; own: string | null }> {
    const record = await this.require(id);
    const urls = this.routeUrls(record);
    const preferred = this.routeView(record).route.preferred;
    return { provider: [preferred, ...urls.filter(url => url !== preferred)], own };
  }

  /**
   * The provider.* handlers of Stage 3, for the executor's registry: keys
   * (panel-keys.ts), test requests and log reads (probe-live.ts), sharing
   * this service's test runs. `ownOrigin`: your Sub2API's origin, sealed with
   * every key so an account create may send it there (left out: the
   * service's own, UpstreamServiceOptions.ownOrigin). `wait`, `now`, `clock`:
   * tests only.
   */
  providerHandlers(options: { ownOrigin?: string | null; wait?: (ms: number) => Promise<void>; now?: () => number; clock?: () => number } = {}): ProviderHandlers {
    const own = options.ownOrigin ?? this.ownOrigin ?? null;
    const originsOf = (id: string) => this.originsOf(id, own);
    return {
      ...createPanelKeyHandlers({ originsOf, tests: this.testRuns }),
      ...createTestHandlers({
        runs: this.testRuns, originsOf, saveRows: (id, rows) => this.saveTestRows(id, rows),
        ...(options.wait ? { wait: options.wait } : {}), ...(options.now ? { now: options.now } : {}),
        ...(options.clock ?? this.demoClock ? { clock: (options.clock ?? this.demoClock)! } : {}),
      }),
    };
  }

  /** The rows a test found, kept as the provider's test logs; its pages are worked out again. */
  private async saveTestRows(id: string, rows: UsageLog[]): Promise<void> {
    await this.edit(id, async () => { await this.store.mergeLogs(id, 'test', rows); });
    this.forget(id);
  }

  /** Each model's price per 1M tokens in real USD, as a test is estimated with: its price, else a ceiling from the official price. */
  private testPrices(provider: LoadedProvider, settings: DashboardSettings, data: Assembled): (price: GroupModelPrice) => PriceComponents {
    const { record, snapshot } = provider;
    const usdPerRaw = usdPerRawOf(record, snapshot, settings);
    const funding = fundingOf(record, snapshot);
    const rawIsYuan = funding.unit === 'CNY' && funding.unitsPerRawUnit === 1;
    const multipliers = new Map(data.groups.map(group => [group.name, group.multiplier]));
    return price => {
      if (price.real) return price.real;
      // No price yet: guessed from the official price, high on purpose, so the estimate is a ceiling.
      const official = price.catalogModelId ? catalogModel(price.catalogModelId)?.official : undefined;
      const factor = (multipliers.get(price.group) ?? 1) * usdPerRaw * (rawIsYuan ? settings.usdPerCny : 1);
      return { input: (official?.input ?? 10) * factor, output: (official?.output ?? 40) * factor };
    };
  }

  /** What is left of today's test budgets (UTC day) for one provider, and the limits in force. */
  async spendBudget(id: string, now = Date.now()): Promise<SpendBudget> {
    const limits = spendLimitsOf(await this.store.readSettings());
    const { globalUsd, byProvider } = await this.store.spendToday(utcDay(now));
    return {
      providerLeftUsd: Math.max(0, Number((limits.perProviderDayUsd - (byProvider[id] ?? 0)).toFixed(6))),
      globalLeftUsd: Math.max(0, Number((limits.globalDayUsd - globalUsd).toFixed(6))),
      limits,
    };
  }

  /** What planning a price or speed test needs about one provider (probe-live.ts TestRunContext), from what is stored: no panel is asked. */
  async testContext(id: string, now = Date.now()): Promise<TestRunContext> {
    const settings = await this.store.readSettings();
    const provider = await this.load(id);
    const { record, snapshot } = provider;
    const data = this.assembled(provider, settings);
    const prices = this.testPrices(provider, settings, data);
    const plan = this.planProbe(provider, settings);
    const shapeCost = (price: GroupModelPrice, [input, output]: [number, number]) => {
      const perMillion = prices(price);
      return perMillion.perRequest !== undefined ? perMillion.perRequest : (input * (perMillion.input ?? 0) + output * (perMillion.output ?? 0)) / 1e6;
    };
    // Each model's API by its provider group's type (test-api.ts), the same as the list's `skip` says.
    const testApi = this.testApis(provider, data);
    const candidates: TestCandidate[] = plan.candidates.map(candidate => {
      const price = data.prices.find(item => item.group === candidate.group && item.model === candidate.model);
      // Every size, costed: the first `requests` are sent on Automatic, the first `requestsPerModel` when the owner chose a count.
      const sized = TEST_SHAPES.map(shape => ({ inputTokens: shape[0], outputTokens: shape[1], estimateUsd: price ? shapeCost(price, shape) : candidate.estimateUsd / Math.max(1, candidate.requests) }));
      // Its cache pair (one write, one read of the same long prompt), where a test can find its cache price.
      const cacheShapes: TestShape[] | undefined = candidate.cacheable && price ? cachePairOf(prices(price)) : undefined;
      // Measure speed and cache: its quick test's requests (the list offers them as `measure`).
      const quickShapes: TestShape[] | undefined = candidate.measure && price ? quickShapesOf(prices(price), quickTestRequestsOf(settings)) : undefined;
      return {
        ...candidate, ...(candidate.notServed ? { api: null, why: candidate.skip } : testApi({ group: candidate.group, model: candidate.model, billing: price?.billing ?? 'token' })),
        shapes: sized.slice(0, candidate.requests), allShapes: sized, ...(cacheShapes ? { cacheShapes } : {}), ...(quickShapes ? { quickShapes } : {}),
      };
    });
    const models: TestModel[] = data.prices.map(price => {
      const perMillion = prices(price);
      return {
        group: price.group, model: price.model, ...(price.notServed ? { api: null, why: notServedText(price.notServed) } : testApi(price)),
        perMillionUsd: perMillion.input !== undefined || perMillion.output !== undefined ? { input: perMillion.input ?? 0, output: perMillion.output ?? 0 } : null,
        perRequestUsd: perMillion.perRequest ?? null,
      };
    });
    const preferred = this.routeView(record).route.preferred;
    const urls = this.routeUrls(record);
    const failing = record.credentialsRejected || record.lastSync.status === 'error' || (record.auth.method === 'browser_session' && record.auth.state !== 'connected');
    return {
      upstream: { id: record.id, name: record.name, platform: record.platform, apiAddresses: [preferred, ...urls.filter(url => url !== preferred)], marketplace: isMarketplace(data.logs) },
      candidates, models, findable: plan.findable ?? [], budget: await this.spendBudget(id, now), now,
      blocked: !snapshot ? 'Sync this provider before testing.' : failing ? 'The last sync could not sign in. Fix the sign-in before sending test requests.' : null,
      balanceUsd: plan.balanceUsd, quickRequests: quickTestRequestsOf(settings), atOnce: atOnceFor(settings, record, now),
    };
  }

  /** POST …/:id/probe/plan and POST …/:id/routes/test/plan: the run worked out, with its hash. Nothing is sent and nothing reserved. */
  async planTests(id: string, kind: 'price_test' | 'speed_test', input: TestPlanInputs, now = Date.now()): Promise<BuiltTestRun> {
    return planTestRun(kind, await this.testContext(id, now), input);
  }

  /**
   * What the change service needs to run price and speed tests as changes
   * (changes.ts TestHooks): the context and plan (rebuilt at apply time and
   * compared by hash), `begin` right before the run is sent (the cap held
   * for it, which each test key's spending cap comes from), and `finish`
   * after it: what the panel shows it charged (its log rows, else the keys'
   * own counters; else not known yet, never the caps) and the reply. The
   * change service holds and settles today's budget itself.
   */
  testHooks(): ServiceTestHooks {
    return {
      context: (upstreamId, now) => this.testContext(upstreamId, now),
      plan: (kind, context, input) => planTestRun(kind, context, input),
      begin: input => this.beginTests(input),
      timeUp: (changeId, now) => this.testRuns.timeUp(changeId, now),
      sentSoFar: (changeId, keyStep) => this.testRuns.sentSoFar(changeId, keyStep),
      finish: input => this.finishTests(input),
    };
  }

  /** A run about to be sent: registered for the handlers, with what was reserved. */
  async beginTests(input: { kind: 'price_test' | 'speed_test'; upstreamId: string; changeId: string; built: BuiltTestRun; capUsd: number }): Promise<void> {
    const record = await this.require(input.upstreamId);
    const [settings, snapshot] = await Promise.all([this.store.readSettings(), this.store.readSnapshot(input.upstreamId)]);
    const data = snapshot ? await this.assembledFor(record, snapshot, settings) : undefined;
    this.testRuns.begin({
      changeId: input.changeId, kind: input.kind, upstreamId: record.id, upstreamName: record.name, platform: record.platform, capUsd: input.capUsd,
      usdPerRaw: usdPerRawOf(record, snapshot, settings), marketplace: data ? isMarketplace(data.logs) : false,
      groups: snapshot?.sync.groups.map(group => group.name) ?? [], accountGroup: snapshot?.sync.accountGroup ?? null, built: input.built,
    });
  }

  /**
   * After the executor sent a run: what the panel shows it charged
   * (probe-live.ts measuredSpend: its rows, else its keys' counters; a
   * charge neither shows is not known yet, and what to look for later is
   * handed back as `pending`), the balance read once (the full sync runs at
   * the next normal sync: a sync inside the request could hold it for
   * minutes), and the reply worked out from the stored rows. A run this
   * process did not begin (a restart in between) knows nothing of what it
   * sent: its charge is not known yet, and is booked as the panel's logs
   * show it (test-spend.ts).
   */
  async finishTests(input: { kind: 'price_test' | 'speed_test'; upstreamId: string; change: { id: string; steps: StepRecord[]; message?: string | null }; capUsd: number }): Promise<TestFinish> {
    const run = this.testRuns.end(input.change.id);
    const leftover = leftoverKeys(input.change.steps, input.change.id);
    if (!run) {
      const name = (await this.store.getProvider(input.upstreamId))?.name ?? 'the provider';
      const unknown: TestSpend = { state: 'pending', usd: 0, raw: 0, from: [], why: pendingWhy(name, 'restart') };
      return { spentUsd: 0, spend: unknown, result: { leftover, spentUsd: 0, spentRaw: 0, spend: unknown } };
    }
    const measured = measuredSpend(run);
    const spend = spendView(measured, run.upstreamName);
    const pending = pendingOf(measured, run.upstreamName, run.usdPerRaw);
    const balanceRaw = await this.readBalance(run);
    const at = new Date().toISOString();
    await this.edit(run.upstreamId, async record => {
      const current = await this.store.readSnapshot(run.upstreamId);
      // A model the panel said it does not serve in a group is remembered; one a request was answered for is cleared (not-served.ts).
      const notServed = marksAfterRun(record.notServed, run, current?.sync, this.clock());
      if (notServed.length || record.notServed) record.notServed = notServed;
      // Models the panel named for a group (found-models.ts): the newest answer per group is kept.
      if (run.found.size) record.foundModels = mergeFound(record.foundModels, run.found, at);
      // The panel refused requests for too many at once: its next tests start at the number it took (atOnceFor).
      if (run.gate?.narrowed) record.testAtOnce = { value: run.gate.limit, at: new Date(this.clock()).toISOString() };
      // Rows the panel had not listed yet: the background syncs it again soon to find them (schedule.ts TEST_ROWS_*), so the price and charge show then.
      if (pending && this.background) record.testRowsDue = { at: new Date(this.clock() + TEST_ROWS_FIRST_LOOK_MS).toISOString(), left: TEST_ROWS_LOOKS };
      if (!current) return;
      // `testedAt` tells every BFF that the provider's prices are to be worked out again.
      await this.store.saveSnapshot(run.upstreamId, { ...current, sync: { ...current.sync, ...(balanceRaw === null ? {} : { balanceRaw }) }, testedAt: at });
    });
    this.forget(run.upstreamId);
    const stopped = stopReasonOf(input.change.steps, run.upstreamId, run.upstreamName, input.change.message);
    const result = run.test === 'model' ? await this.modelTestResult(run, input.change.id, spend, leftover, stopped)
      : run.kind === 'speed_test' ? await this.speedResult(run, input.change.id, spend, leftover, stopped)
      : await this.probeResult(run, input.change.id, spend, leftover, stopped);
    return { spentUsd: spend.usd, spend, ...(pending ? { pending } : {}), result: result as unknown as Record<string, unknown> };
  }

  /** The panel's balance in its raw unit, read once after a test (the identity read a sync starts with); null when it cannot be read. */
  private async readBalance(run: TestRun): Promise<number | null> {
    try {
      const wire = this.panelWire(run.upstreamId);
      if (run.platform === 'sub2api') return finite(recordOf(await wire.request('GET', '/api/v1/user/profile')).balance) ?? null;
      const self = await wire.request('GET', '/api/user/self');
      if (run.platform === 'newapi') return newApiBalance(self, await quotaPerUnitOf(wire));
      const quota = finite(recordOf(recordOf(self).data).quota);
      return quota === undefined ? null : quota / QUOTA_PER_UNIT;
    } catch {
      return null;
    }
  }

  /** A price test's reply, worked out as before Stage 3 from the stored rows (the provider's prices assembled again). */
  private async probeResult(run: TestRun, changeId: string, spend: TestSpend, leftover: Array<{ name: string; keyId: string | null }>, stopped: string | null): Promise<ProbeResult> {
    await this.keepMeasured(run, changeId);
    const settings = await this.store.readSettings();
    const provider = await this.load(run.upstreamId);
    const prices = this.assembled(provider, settings).prices;
    const sent = [...run.keys.values()].flatMap(key => key.sent);
    // The test dialog has no Retry: its "Test the rest again" ticks what was not done (the change log keeps Retry).
    const runStop = stopped ? stopped.replace(/\s*Press Retry[^.]*\./g, '').trim() || null : null;
    // The balance the panel showed after the run (read straight after it), in USD.
    const balanceRaw = provider.snapshot?.sync.balanceRaw ?? null;
    const balanceUsd = balanceRaw === null ? null : balanceRaw * usdPerRawOf(provider.record, provider.snapshot, settings);
    const items: ProbeResult['items'] = run.items.map(item => {
      const mine = sent.filter(request => request.group === item.group && request.model === item.model);
      const reached = mine.filter(request => request.reached).length;
      const rows = run.rows.filter(row => row.group === item.group && row.model === item.model);
      if (!rows.length) {
        // Refused by the panel (its words), no reply or a reply cut off (how long it waited), or not sent at all (why its group's key stopped, else why the run did).
        const refused = mine.find(request => request.reached && billedOf(request) === 'no' && request.message);
        const silent = mine.find(request => request.reached && billedOf(request) === 'maybe');
        const keyStop = [...run.keys.values()].find(key => key.group === item.group && key.stopped)?.stopped;
        const message = !reached ? (mine.find(request => request.message)?.message ?? (keyStop ? `Not sent: ${keyStop}.` : notSentText(runStop, 'the run stopped before it')))
          : refused && isNotServedReply(refused.status, refused.message, refused.code) ? `Not served in this group: ${shortMessage(refused.message!).replace(/[.!]+$/, '')}. Skipped in tests until a sync shows it served, ${NOT_SERVED_DAYS} days at most.`
          : refused ? `The panel answered: ${refused.message}${balanceNote(refused.message!, balanceUsd, run.upstreamName)}`
          : silent ? `${(silent.message ?? 'No reply.').replace(/\.?$/, '.')} Its price is not known yet.`
          : 'No log row arrived in time, so its price is not known yet. It shows after the next sync.';
        return { ...item, ok: false, message: message.slice(0, 400), requests: reached };
      }
      const result: ProbeResult['items'][number] = { ...item, ok: true, message: 'Price found', requests: reached };
      const price = prices.find(entry => entry.group === item.group && entry.model === item.model);
      // The price list, what the logs charge when they disagree with it, and the price now used in USD.
      if (price?.listed) Object.assign(result, { listed: price.listed, ...(price.charged ? { charged: price.charged.prices } : {}), real: price.real ?? undefined });
      if (price?.source === 'pricing_api' && price.charged && !price.real) { result.ok = false; result.message = 'Charged, but these requests cannot show the price yet. More test requests will.'; }
      else if (price?.source === 'pricing_api') result.message = !price.charged ? 'Charged as listed'
        : price.charged.listedSince ? 'Charged as listed. The price changed in the last 4 hours, so costs use their average for now'
        : price.charged.diffPct === null ? 'Charged although listed as free, so costs now use what it charges'
        : `Charged ${price.charged.diffPct > 0 ? '+' : '−'}${Math.abs(price.charged.diffPct)}% against the listed price, so costs now use what it charges`;
      else if (price?.source === 'missing') { result.ok = false; result.message = missingPriceText(price.derivation, run.upstreamName); }
      // Far more tokens billed than these requests had: what the panel's own rows say.
      const billed = billedTokens(run, item);
      if (billed) result.billed = billed;
      const cache = cacheNote(mine, rows, price?.real ?? null);
      if (cache) result.cache = cache;
      return result;
    });
    const notes = marketplaceNotes(run);
    const found: NonNullable<ProbeResult['found']> = [...run.found].map(([group, answer]) => 'models' in answer
      ? { group, ok: answer.models.length > 0, models: answer.models, message: answer.models.length ? `Found ${answer.models.length} model${answer.models.length === 1 ? '' : 's'}` : 'The panel named no model for this group.' }
      : { group, ok: false, models: [], message: answer.error });
    // A group the run was to ask but never did (it stopped first).
    for (const group of run.find) if (!run.found.has(group)) found.push({ group, ok: false, models: [], message: notSentText(runStop, 'the run stopped before it') });
    return {
      items, requests: sent.filter(request => request.reached).length,
      // What the panel showed it charged: the same amount today's budget books.
      spentRaw: spend.raw, spentUsd: spend.usd, spend,
      keys: { created: [...run.keys.values()].filter(key => key.keyId !== null).map(key => key.name), deleted: leftover.length === 0 },
      changeId, leftover, ...(notes.length ? { marketplace: notes } : {}), ...(found.length ? { found } : {}),
    };
  }

  /**
   * Measure speed and cache (a price test's `quick` requests): each model's
   * figures from those requests alone (probe-live.ts modelTestOf), kept as its
   * newest quick test, which the price table shows. A model none of whose
   * requests was answered keeps the one it had.
   */
  private async keepMeasured(run: TestRun, changeId: string): Promise<void> {
    const sent = [...run.keys.values()].flatMap(key => key.sent);
    const at = new Date(this.clock()).toISOString();
    const measured = run.items.flatMap(item => {
      if (!sent.some(request => request.quick && request.group === item.group && request.model === item.model)) return [];
      const test = modelTestOf({ keys: run.keys, rows: run.rows, items: [item] }, changeId, at, undefined, request => request.quick === true);
      return test && test.answered > 0 ? [test] : [];
    });
    if (!measured.length) return;
    const fresh = new Set(measured.map(test => `${test.group}\u0000${test.model}`));
    await this.edit(run.upstreamId, record => {
      record.modelTests = [...measured, ...(record.modelTests ?? []).filter(entry => !fresh.has(`${entry.group}\u0000${entry.model}`))].slice(0, MODEL_TESTS_KEPT);
    });
  }

  /** A speed test's reply: each address timed to its first byte (latency.ts statuses), kept as the provider's route tests. */
  private async speedResult(run: TestRun, changeId: string, spend: TestSpend, leftover: Array<{ name: string; keyId: string | null }>, stopped: string | null): Promise<SpeedTestResult> {
    const pings = pingsOf(run);
    const replay: RouteProber = { ping: async (url, _mode, attempt) => pings.get(url)?.[attempt] ?? { ok: false, ms: null, error: notSentText(stopped, 'the test stopped before it') } };
    const results = await testRoutes(replay, run.urls, 'model', Date.now());
    const record = await this.edit(run.upstreamId, current => { current.routeTests = results; });
    const view = await this.viewOf({ record, snapshot: await this.store.readSnapshot(run.upstreamId) });
    const billed = run.items[0] ? billedTokens(run, run.items[0]) : undefined;
    return { ...view, changeId, spentUsd: spend.usd, spend, leftover, ...(billed ? { billed } : {}) };
  }

  /**
   * The Test button's reply (14 Dec 2026: Test prices for its one model):
   * what that price test found (`price`, probeResult: its price from the log
   * rows, the charge, the keys), and the model's figures (probe-live.ts
   * modelTestOf) from its speed-and-cache requests, kept as its newest quick
   * test on the provider (one per group and model, the newest
   * MODEL_TESTS_KEPT in all), which the price table shows. A model charged
   * per call has no such requests: its price requests are timed instead, and
   * the cache is not tested.
   */
  private async modelTestResult(run: TestRun, changeId: string, spend: TestSpend, leftover: Array<{ name: string; keyId: string | null }>, stopped: string | null): Promise<ModelTestResult> {
    const price = await this.probeResult(run, changeId, spend, leftover, stopped);
    const at = new Date(this.clock()).toISOString();
    const quick = [...run.keys.values()].some(key => key.sent.some(request => request.quick));
    const timed = modelTestOf(run, changeId, at, spend.state === 'known' ? spend.usd : undefined, quick ? request => request.quick === true : undefined);
    const found = timed && !quick ? { ...timed, cache: { state: 'not_tested' as const, hitPct: null, readTokens: 0, writeTokens: 0 } } : timed;
    const item = run.items[0] ?? { group: '', model: '' };
    // A run that stopped before its model was named (it never had one) still answers, with why.
    const test: ModelTest = found ?? {
      ...item, at, changeId, api: 'chat_completions', requests: 0, answered: 0, ttftMs: null, latencyMs: null, tokensPerSec: null, outputTokens: null,
      cache: { state: 'not_tested', hitPct: null, readTokens: 0, writeTokens: 0 }, message: stopped ?? 'No request was sent.',
    };
    if (!test.answered && stopped && !test.message) test.message = stopped;
    await this.edit(run.upstreamId, record => {
      const others = (record.modelTests ?? []).filter(entry => entry.group !== test.group || entry.model !== test.model);
      record.modelTests = [test, ...others].slice(0, MODEL_TESTS_KEPT);
    });
    const billed = run.items[0] ? billedTokens(run, run.items[0]) : undefined;
    return { test, changeId, spentUsd: spend.usd, spend, leftover, ...(billed ? { billed } : {}), price };
  }
}

/** "$0.30" per 1M tokens, to a sensible precision. */
const perMillionText = (usd: number) => `$${usd >= 1 ? usd.toFixed(2) : usd >= 0.01 ? usd.toFixed(3) : usd.toPrecision(2)}`;

/**
 * What a price test's cache pair found for one model, in plain words;
 * undefined when it sent none. The price now known, else whether the panel
 * read the prompt from its cache at all (the reply's usage, else its log row).
 */
function cacheNote(mine: SentTest[], rows: UsageLog[], real: PriceComponents | null): string | undefined {
  // The cache pair only: speed and cache requests share a prompt of their own.
  const pair = mine.filter(request => request.cached && !request.quick);
  if (!pair.length) return undefined;
  if (real?.cacheRead !== undefined) {
    return `Cache read ${perMillionText(real.cacheRead)}${real.cacheWrite !== undefined ? `, cache write ${perMillionText(real.cacheWrite)}` : ''} per 1M tokens`;
  }
  const answered = pair.filter(request => request.ok);
  if (answered.length < 2) return 'The cache was not tested: its two requests were not both answered.';
  const read = Math.max(...answered.map(request => request.cacheReadTokens ?? 0), ...rows.map(row => row.cacheReadTokens));
  return read > 0 ? 'The cache was read, but its price could not be worked out from these rows yet.'
    : 'No cache read: the provider did not serve the repeated prompt from a cache, so no cache price was found.';
}

/** Quick tests kept per provider: the newest of each group and model, this many in all. */
const MODEL_TESTS_KEPT = 300;

/** How long a panel's own limit on test requests at once (UpstreamRecord.testAtOnce) is kept before Settings' number is tried again. */
export const TEST_LIMIT_KEPT_MS = 24 * 60 * 60_000;

/** How many test requests at once for a provider: Settings' number, or fewer when the panel refused more within TEST_LIMIT_KEPT_MS. */
export function atOnceFor(settings: Parameters<typeof testRequestsAtOnceOf>[0], record: Pick<UpstreamRecord, 'testAtOnce'>, now: number): number {
  const chosen = testRequestsAtOnceOf(settings);
  const learned = record.testAtOnce;
  return learned && now - Date.parse(learned.at) < TEST_LIMIT_KEPT_MS ? Math.max(1, Math.min(chosen, learned.value)) : chosen;
}

/**
 * Why a test run stopped before all its requests went out: the first step
 * that failed with a reason (a trial-mode refusal, the panel refusing the
 * key, …), else the run's own stop message (`stopMessage`: its time was up,
 * the server was restarting, …), with the provider named instead of its bare
 * id. Clean-up steps (`always`: the log read, the key deletes) run after a
 * stop, so their failure is never the reason. Null when nothing says. An id
 * in brackets ("(provider:…)") stays, so it can be copied.
 */
export function stopReasonOf(steps: StepRecord[], upstreamId: string, upstreamName: string, stopMessage?: string | null): string | null {
  const cleanUp = (step: StepRecord) => step.op?.always === true;
  const failed = steps.filter(step => step.state === 'failed' && !cleanUp(step) && step.message?.trim()).sort((left, right) => left.position - right.position)[0];
  // The change's message falls back to the first problem, which can be a clean-up step's: that one is not a reason either.
  const own = stopMessage?.trim() && !steps.some(step => cleanUp(step) && step.message?.trim() === stopMessage.trim()) ? stopMessage.trim() : null;
  const message = failed?.message?.trim() || own;
  if (!message) return null;
  if (!upstreamName || upstreamName === upstreamId) return message;
  // The id on its own (not after "provider:", not inside a longer word) becomes the name.
  const escaped = upstreamId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return message.replace(new RegExp(`(?<![\\w:-])${escaped}(?![\\w-])`, 'g'), upstreamName);
}

/**
 * A price test's reply for a model whose price is still not known: why, from
 * its derivation. When cached text kept the requests alike, the provider is
 * named: "maticai reused cached text from an earlier test, …".
 */
export function missingPriceText(derivation: Derivation | undefined, upstreamName: string): string {
  // Named only when a test request itself used the cache (derive.ts cachedNote); otherwise the note says what will fix it.
  if (derivation?.method === 'insufficient' && derivation.cause === 'cache' && derivation.note === TEST_CACHE_NOTE) {
    return `${upstreamName} reused cached text from an earlier test, so these requests cannot separate its prices. The next test sends fresh text.`;
  }
  return derivation?.note ?? 'Not enough to work out the price yet.';
}

/** "Not sent: <why the run stopped>." or, when no step says why, "Not sent: <fallback>." */
export const notSentText = (stopped: string | null, fallback: string) => `Not sent: ${stopped ? stopped.replace(/[.!]*$/, '.') : `${fallback}.`}`;

/**
 * Said after a panel's "insufficient balance" refusal when the balance it
 * showed straight after the run was well above a test's cost: the refusal is
 * the panel's own for that model, not the balance running out (strova
 * refused gemini-3.6-flash this way with 13.21 left, 9 Dec 2026).
 */
export function balanceNote(said: string, balanceUsd: number | null, upstreamName: string): string {
  if (balanceUsd === null || !(balanceUsd >= 1) || !/insufficient|balance|quota|top.?up|余额|额度/i.test(said)) return '';
  return ` Your balance on ${upstreamName} still showed about $${balanceUsd.toFixed(2)} after this test, so this is ${upstreamName}’s own refusal for this model, not your balance running out.`;
}

/**
 * Request sizes a price test sends, in order (input tokens, output tokens):
 * one input-heavy and one output-heavy first, so the two prices separate;
 * then other sizes, for a price that is fitted to what each request was
 * charged (autoTestRequests) and for the owner's own count (at most
 * MAX_REQUESTS_PER_MODEL). None of these hits a cache: every test prompt
 * starts with text of its own (probe-live.ts testTag). Cache prices have
 * their own pair (cachePairOf), sent only when the owner ticks “Also find
 * cache prices”: whether a provider caches is not promised, so it never
 * takes a model's place unasked.
 */
export const TEST_SHAPES: ReadonlyArray<[number, number]> = [[1200, 60], [80, 600], [600, 300], [2000, 150], [2400, 40], [300, 200]];

/**
 * A price test's cache pair for a model: the same prompt of about
 * CACHE_PROMPT_TOKENS tokens twice, the first writing the cache and the
 * second reading it. Estimated as ceilings: the write at the cache write
 * price, else CACHE_WRITE_FACTOR × the input price; the read at the full
 * input price, as if the cache missed.
 */
function cachePairOf(perMillion: PriceComponents): TestShape[] {
  const input = perMillion.input ?? 0, output = perMillion.output ?? 0;
  const write = perMillion.cacheWrite ?? input * CACHE_WRITE_FACTOR;
  const cost = (promptPrice: number) => perMillion.perRequest !== undefined ? perMillion.perRequest : (CACHE_PROMPT_TOKENS * promptPrice + CACHE_PAIR_OUTPUT * output) / 1e6;
  return [
    { inputTokens: CACHE_PROMPT_TOKENS, outputTokens: CACHE_PAIR_OUTPUT, estimateUsd: cost(Math.max(write, input)), cached: true },
    { inputTokens: CACHE_PROMPT_TOKENS, outputTokens: CACHE_PAIR_OUTPUT, estimateUsd: cost(input), cached: true },
  ];
}

/**
 * A model's quick-test requests in a price test (Measure speed and cache):
 * `count` of one long prompt asking for QUICK_OUTPUT_TOKENS back, the first
 * writing the cache. Estimated as ceilings: the first at the cache-write
 * price, each other at the full input price (a read that misses costs that).
 * None for a model charged per call.
 */
export function quickShapesOf(perMillion: PriceComponents, count: number): TestShape[] | undefined {
  if (perMillion.perRequest !== undefined || count < 1) return undefined;
  const input = perMillion.input ?? 0, output = perMillion.output ?? 0;
  const write = perMillion.cacheWrite ?? input * CACHE_WRITE_FACTOR;
  // Asking for about QUICK_OUTPUT_TOKENS (estimated at that), with room up to QUICK_MAX_TOKENS for a thinking model's thinking.
  return Array.from({ length: count }, (_, index) => ({
    inputTokens: CACHE_PROMPT_TOKENS, outputTokens: QUICK_OUTPUT_TOKENS, maxTokens: QUICK_MAX_TOKENS,
    estimateUsd: (CACHE_PROMPT_TOKENS * (index === 0 ? Math.max(write, input) : input) + QUICK_OUTPUT_TOKENS * output) / 1e6,
    cached: true as const, quick: true as const,
  }));
}

/** Whether a provider's logs show how each request was priced: New API's exact pricing factors, or Sub2API's cost of each part. */
export const logsShowFactors = (logs: readonly UsageLog[]): boolean => logs.some(log => Boolean(log.componentCosts) || (log.ratios?.group !== undefined && !log.ratiosRounded));

/**
 * How many requests a test sends a model with no price yet when "Requests per
 * model" is on Automatic: one for a price per request; two where the logs
 * show how each request was priced (Sub2API, or a New API panel whose logs
 * carry its factors), since one input-heavy and one output-heavy request give
 * both prices; four on One API, whose factors are rounded. Elsewhere (a New
 * API panel whose logs show no factors, or none read yet) the price is fitted
 * to what each request was charged, which needs two requests more than it has
 * prices, as a check (derive.ts leastSquares): what is still missing after
 * the billed requests it already has, four when it has none. Two requests
 * left every model on strova "Needs 2 more billed requests" (9 Dec 2026).
 */
export function autoTestRequests(price: Pick<GroupModelPrice, 'billing' | 'derivation'>, platform: Platform, factorsShown: boolean): number {
  if (price.billing === 'per_request') return 1;
  if (platform === 'oneapi') return 4;
  if (platform === 'sub2api' || factorsShown) return 2;
  const derivation = price.derivation;
  const more = derivation?.method === 'insufficient' && derivation.samples > 0 ? derivation.needed - derivation.samples : 4;
  return Math.min(MAX_REQUESTS_PER_MODEL, Math.max(2, more));
}

/** A price test's or speed test's plan from its context (probe-live.ts). */
function planTestRun(kind: 'price_test' | 'speed_test', context: TestRunContext, input: TestPlanInputs): BuiltTestRun {
  if (kind === 'price_test') return planProbeRun(context, input as ProbePlanInput);
  // A quick test of one model is a speed test marked `test: 'model'` (routes.ts).
  return (input as { test?: unknown }).test === 'model' ? planModelTest(context, input as ModelTestRunInput) : planSpeedTest(context, input as SpeedTestPlanInput);
}

/**
 * Temporary keys a run made whose delete is not done (design 5.4): the
 * result, the change log and Needs attention list them, with a Clean up that
 * only deletes them. A create whose outcome is not known counts too.
 */
export function leftoverKeys(steps: StepRecord[], changeId?: string): Array<{ name: string; keyId: string | null }> {
  const leftover: Array<{ name: string; keyId: string | null }> = [];
  for (const step of steps) {
    if (step.op.kind !== 'provider.createKey' || !['done', 'unknown', 'interrupted', 'sent'].includes(step.state)) continue;
    const keyId = step.result?.id ?? step.foundId ?? null;
    const removed = steps.some(other => other.op.kind === 'provider.deleteKey' && isRef(other.op.keyId) && other.op.keyId.step === step.position && other.state === 'done');
    if (!removed) leftover.push({ name: step.result?.name ?? (changeId ? resolveSymbols(step.op.name, { changeId }) : step.op.name), keyId });
  }
  return leftover;
}
