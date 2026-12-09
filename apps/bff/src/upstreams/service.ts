import { randomUUID } from 'node:crypto';
import { NOT_SERVED_DAYS, spendLimitsOf, type BilledTokens, type ConnectionTest, type DashboardSettings, type Derivation, type GroupModelPrice, type LogPage, type PriceChange, type PriceComponents, type PriceHistory, type ProviderErrorLog, type ProviderKey, type ProbeCandidate, type ProbePlan, type ProbePlanInput, type ProbeResult, type Platform, type SpeedTestPlanInput, type SpendBudget, type TestSpend, type Upstream, type UpstreamDetail, type UpstreamGroup, type UpstreamInput, type UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { assemble, catalogModel, finite, guessVendor, isMarketplace, labelLogs, newApiBalance, providerKeys, QUOTA_PER_UNIT, record as recordOf, TEST_CACHE_NOTE, usdPerUnit, originOf } from '@kineticrouter/upstream-client';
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
import { nextRouteTestDue, nextSyncDue, syncSkipReason } from './schedule.js';
import { openStored, runSync, sealAgain } from './sync.js';
import { FixtureTransport, type PanelAccess, type TransportTarget, type UpstreamTransport } from './transport.js';
import { HttpTransport } from './http-transport.js';
import { isRef, resolveSymbols, type PanelWire, type StepRecord } from './ops.js';
import { createPanelKeyHandlers, quotaPerUnitOf, type PanelKeyHandlers } from './panel-keys.js';
import { billedOf, billedTokens, createTestHandlers, marketplaceNotes, measuredSpend, pingsOf, planProbeRun, planSpeedTest, TestRuns, type BuiltTestRun, type TestApi, type TestCandidate, type TestHandlers, type TestModel, type TestRun, type TestRunContext } from './probe-live.js';
import { pendingOf, pendingWhy, spendView } from './test-spend.js';
import { activeNotServed, isNotServedReply, marksAfterRun, notServedText, shortMessage, withNotServed } from './not-served.js';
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
  finish(input: { kind: 'price_test' | 'speed_test'; upstreamId: string; change: { id: string; steps: StepRecord[] }; built: BuiltTestRun; capUsd: number }): Promise<TestFinish>;
};

/** A model speed test's outcome: the provider with its addresses' new times, and what the panel charged for it. */
export type SpeedTestResult = Upstream & { changeId: string; spentUsd: number; spend: TestSpend; leftover: Array<{ name: string; keyId: string | null }>; billed?: BilledTokens };

/** The UTC day a spend counts for (yyyy-mm-dd). */
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/** The API a test request for `model` goes to on this platform (design 4.5), or why it is not tested this way. */
function testApiOf(platform: Platform, model: string, billing: GroupModelPrice['billing']): { api: TestApi | null; why?: string } {
  if (billing === 'per_request') return { api: null, why: 'Per-call models (images and the like) are not tested this way yet.' };
  if (platform !== 'sub2api') return { api: 'chat_completions' };
  const vendor = guessVendor(model);
  if (vendor === 'anthropic') return { api: 'messages' };
  if (vendor === 'openai') return { api: 'chat_completions' };
  return { api: null, why: 'On Sub2API panels only Claude and OpenAI models are tested this way yet.' };
}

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
  readonly demo?: DemoPanels;
  /** Syncs and speed tests running now. Process-local and never stored, so a crash cannot leave one stuck. */
  private readonly syncing = new Set<string>();
  /**
   * Stage 4: background syncs running now (syncScheduled). Kept apart from
   * `syncing`, so the page does not show them as syncing (and its quick
   * polling stays off); a manual Sync meanwhile joins the one running.
   */
  private readonly scheduled = new Map<string, Promise<void>>();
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
      await change(record);
      await this.store.saveProvider(record, seal?.(record));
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
    const result = assemble({ upstreamId: record.id, sync, usdPerRawUnit: usdPerRawOf(record, snapshot, settings), mappings: settings.mappings, observedAt: snapshot.observedAt, ...(listings ? { listings } : {}) });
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
    return JSON.stringify([record.lastSync.at, record.lastSync.status, snapshot?.observedAt ?? null, snapshot?.testedAt ?? null, fundingOf(record, snapshot), record.name, settings?.revision ?? null, notServed]);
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
      auth: record.auth, funding,
      usdPerUnit: usdPerUnit(funding, settings.usdPerCny), usdPerRawUnit: usdPerRawOf(record, snapshot, settings), notes: record.notes,
      balanceRaw: snapshot?.sync.balanceRaw ?? null, syncing: this.syncing.has(record.id), lastSync: record.lastSync,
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
  async providers(): Promise<ProviderData[]> {
    const settings = await this.store.readSettings();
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
   * Request sizes a price test sends: one input-heavy and one output-heavy, so the two prices separate.
   * No third shape for cache prices: every test prompt starts with text of its own (probe-live.ts
   * testTag), so a test is not billed at a cache price and its two shapes separate input and output
   * on their own. Rows already billed partly from the cache (earlier tests, real traffic) are a
   * third shape beside them, so the next run separates all three. A request meant to hit the cache
   * would depend on the provider caching it (not promised), and take a model's place in the run.
   */
  private probeShapes(platform: Platform): Array<[number, number]> {
    // One API logs only show rounded factors, so it needs enough requests to fit the exact price.
    return platform === 'oneapi' ? [[1200, 60], [80, 600], [600, 300], [2000, 150]] : [[1200, 60], [80, 600]];
  }

  /** What can be tested on a provider: every price still missing, plus one listed price per group to check its billing. */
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
      return this.probeShapes(record.platform).slice(0, requests).reduce((sum, [input, output]) => sum + (input * (perMillion!.input ?? 0) + output * (perMillion!.output ?? 0)) / 1e6, 0);
    };
    const candidates: ProbeCandidate[] = [];
    // Missing, or listed but charged in a way its logs cannot price yet (a part the list shows as free).
    // Not served there (not-served.ts): listed so the dialog says why, never offered.
    const notServed = (price: GroupModelPrice) => price.notServed ? { skip: notServedText(price.notServed), notServed: price.notServed } : {};
    for (const price of data.prices.filter(item => item.source === 'missing' || (item.charged && !item.real))) {
      const requests = price.billing === 'per_request' ? 1 : this.probeShapes(record.platform).length;
      candidates.push({ group: price.group, model: price.model, reason: 'missing', requests, estimateUsd: Number(estimate(price, requests).toPrecision(3)), ...notServed(price) });
    }
    for (const group of data.groups) {
      // Listed prices nothing has checked: no request since each was listed, so one whose listing changed after its last check too (`listedChangedAt`).
      const listed = data.prices.filter(price => price.group === group.name && price.source === 'pricing_api' && price.billing === 'token' && !price.logCheck && !price.charged);
      const first = listed.filter(price => !price.notServed).sort((left, right) => (left.real?.input ?? 0) - (right.real?.input ?? 0))[0];
      if (first) candidates.push({ group: first.group, model: first.model, reason: 'spot_check', requests: 1, estimateUsd: Number(estimate(first, 1).toPrecision(3)) });
      for (const price of listed.filter(item => item.notServed)) candidates.push({ group: price.group, model: price.model, reason: 'spot_check', requests: 1, estimateUsd: Number(estimate(price, 1).toPrecision(3)), ...notServed(price) });
    }
    const balanceRaw = snapshot?.sync.balanceRaw ?? null;
    return { upstreamId: record.id, platform: record.platform, candidates, balanceUsd: balanceRaw === null ? null : Number((balanceRaw * usdPerRaw).toFixed(2)) };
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
      ...(record.auth.method === 'browser_session' ? { session: this.sessions.handle(record) } : {}),
    };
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
    const shapes = this.probeShapes(record.platform);
    const plan = this.planProbe(provider, settings);
    const shapeCost = (price: GroupModelPrice, [input, output]: [number, number]) => {
      const perMillion = prices(price);
      return perMillion.perRequest !== undefined ? perMillion.perRequest : (input * (perMillion.input ?? 0) + output * (perMillion.output ?? 0)) / 1e6;
    };
    const candidates: TestCandidate[] = plan.candidates.map(candidate => {
      const price = data.prices.find(item => item.group === candidate.group && item.model === candidate.model);
      const used = shapes.slice(0, candidate.requests);
      return {
        ...candidate, ...(candidate.notServed ? { api: null, why: candidate.skip } : testApiOf(record.platform, candidate.model, price?.billing ?? 'token')),
        shapes: used.map(shape => ({ inputTokens: shape[0], outputTokens: shape[1], estimateUsd: price ? shapeCost(price, shape) : candidate.estimateUsd / Math.max(1, used.length) })),
      };
    });
    const models: TestModel[] = data.prices.map(price => {
      const perMillion = prices(price);
      return {
        group: price.group, model: price.model, ...(price.notServed ? { api: null, why: notServedText(price.notServed) } : testApiOf(record.platform, price.model, price.billing)),
        perMillionUsd: perMillion.input !== undefined || perMillion.output !== undefined ? { input: perMillion.input ?? 0, output: perMillion.output ?? 0 } : null,
        perRequestUsd: perMillion.perRequest ?? null,
      };
    });
    const preferred = this.routeView(record).route.preferred;
    const urls = this.routeUrls(record);
    const failing = record.credentialsRejected || record.lastSync.status === 'error' || (record.auth.method === 'browser_session' && record.auth.state !== 'connected');
    return {
      upstream: { id: record.id, name: record.name, platform: record.platform, apiAddresses: [preferred, ...urls.filter(url => url !== preferred)], marketplace: isMarketplace(data.logs) },
      candidates, models, budget: await this.spendBudget(id, now), now,
      blocked: !snapshot ? 'Sync this provider before testing.' : failing ? 'The last sync could not sign in. Fix the sign-in before sending test requests.' : null,
      balanceUsd: plan.balanceUsd,
    };
  }

  /** POST …/:id/probe/plan and POST …/:id/routes/test/plan: the run worked out, with its hash. Nothing is sent and nothing reserved. */
  async planTests(id: string, kind: 'price_test' | 'speed_test', input: ProbePlanInput | SpeedTestPlanInput, now = Date.now()): Promise<BuiltTestRun> {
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
      if (!current) return;
      // `testedAt` tells every BFF that the provider's prices are to be worked out again.
      await this.store.saveSnapshot(run.upstreamId, { ...current, sync: { ...current.sync, ...(balanceRaw === null ? {} : { balanceRaw }) }, testedAt: at });
    });
    this.forget(run.upstreamId);
    const stopped = stopReasonOf(input.change.steps, run.upstreamId, run.upstreamName, input.change.message);
    const result = run.kind === 'speed_test'
      ? await this.speedResult(run, input.change.id, spend, leftover, stopped)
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
    const settings = await this.store.readSettings();
    const prices = this.assembled(await this.load(run.upstreamId), settings).prices;
    const sent = [...run.keys.values()].flatMap(key => key.sent);
    const items: ProbeResult['items'] = run.items.map(item => {
      const mine = sent.filter(request => request.group === item.group && request.model === item.model);
      const reached = mine.filter(request => request.reached).length;
      const rows = run.rows.filter(row => row.group === item.group && row.model === item.model);
      if (!rows.length) {
        // Refused by the panel (its words), no reply or a reply cut off (how long it waited), or not sent at all (why the run stopped, when a step says).
        const refused = mine.find(request => request.reached && billedOf(request) === 'no' && request.message);
        const silent = mine.find(request => request.reached && billedOf(request) === 'maybe');
        const message = !reached ? (mine.find(request => request.message)?.message ?? notSentText(stopped, 'the run stopped before it'))
          : refused && isNotServedReply(refused.status, refused.message, refused.code) ? `Not served in this group: ${shortMessage(refused.message!).replace(/[.!]+$/, '')}. Skipped in tests until a sync shows it served, ${NOT_SERVED_DAYS} days at most.`
          : refused ? `The panel answered: ${refused.message}`
          : silent ? `${(silent.message ?? 'No reply.').replace(/\.?$/, '.')} Its price is not known yet.`
          : 'No log row arrived in time, so its price is not known yet. It shows after the next sync.';
        return { ...item, ok: false, message: message.slice(0, 200), requests: reached };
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
      return result;
    });
    const notes = marketplaceNotes(run);
    return {
      items, requests: sent.filter(request => request.reached).length,
      // What the panel showed it charged: the same amount today's budget books.
      spentRaw: spend.raw, spentUsd: spend.usd, spend,
      keys: { created: [...run.keys.values()].filter(key => key.keyId !== null).map(key => key.name), deleted: leftover.length === 0 },
      changeId, leftover, ...(notes.length ? { marketplace: notes } : {}),
    };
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

/** A price test's or speed test's plan from its context (probe-live.ts). */
function planTestRun(kind: 'price_test' | 'speed_test', context: TestRunContext, input: ProbePlanInput | SpeedTestPlanInput): BuiltTestRun {
  return kind === 'price_test' ? planProbeRun(context, input as ProbePlanInput) : planSpeedTest(context, input as SpeedTestPlanInput);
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
