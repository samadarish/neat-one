import type { Context, Hono } from 'hono';
import type { UpstreamsMeta } from '@kineticrouter/portal-contract/upstreams';
import { originOf } from '@kineticrouter/upstream-client';
import { config } from '../config.js';
import { createBackgroundReader } from './background-reader.js';
import { createChangeService, type ChangeService, type TestHooks } from './changes.js';
import { checkUpstreamsSettings, kindAllowed, platformAllowed, writeKindsOf, writePlatformsOf, writeTrialOf, type UpstreamsSettings } from './config.js';
import { dailyFindScope, findModelsDaily } from './daily-find.js';
import { CaptureLimiter, ConnectService } from './connect.js';
import { UpstreamsError } from './errors.js';
import { createExecutor, type Executor, type RunWires } from './executor.js';
import { FakeSub2Api } from './fixtures/fake-sub2api.js';
import { DemoPanels } from './fixtures/panels.js';
import { FixtureRouteProber } from './fixtures/routes.js';
import { FixtureIconFetcher } from './fixtures/sites.js';
import { HttpTransport } from './http-transport.js';
import { LiveIconFetcher } from './icons-live.js';
import type { IconFetcher } from './icons.js';
import type { RouteProber } from './latency.js';
import { LiveRouteProber } from './latency-live.js';
import type { HandlerRegistry, KeyBox, OwnWire, PanelWire } from './ops.js';
import { OwnService } from './own.js';
import { DemoOwnGateway, LiveOwnGateway, type AdminGroupCheck, type AdminRead, type OwnGateway } from './own-gateway.js';
import { createOwnHandlers } from './own-writer.js';
import { offlineSessionClient, sub2apiSessionClient, type PanelSessionClient } from './panel-session.js';
import { installUpstreamRoutes, type UpstreamRateLimit } from './routes.js';
import { createSafeFetch } from './safe-fetch.js';
import { createScheduler, type Scheduler } from './scheduler.js';
import { createCredentialBox, createKeyBox, type CredentialBox } from './secrets.js';
import { UpstreamService } from './service.js';
import { createUpstreamStore, type ChangeRecord, type UpstreamStore } from './store.js';
import { FixtureTransport, type PanelAccess, type UpstreamTransport } from './transport.js';

export { UpstreamsError } from './errors.js';
export { OwnSessionExpired } from './errors.js';
export { upstreamsConfig, type UpstreamsSettings } from './config.js';
export type { AdminGroupCheck, AdminRead } from './own-gateway.js';
export { groupCheckBody, GROUP_CHECK_MAX_BYTES, GROUP_CHECK_PATH, GROUP_CHECK_TIMEOUT_MS } from './own-gateway.js';
export type { OwnWire } from './ops.js';

/** What the provider dashboard needs from app.ts, built there from its private helpers. */
export type UpstreamHooks = {
  /** Per administrator (or for all of them together when `shared`): true when `name` was called `limit` times within the window. */
  rateLimit: UpstreamRateLimit;
  /** Reads your Sub2API as the administrator making this request (authRequest with their own session). */
  adminRead(c: Context): AdminRead;
  /**
   * Your Sub2API's group check as the administrator making this request
   * (own-gateway.ts `AdminGroupCheck`): the one fixed POST of a read, sent
   * with their session like every read (authRequest), never retried
   * otherwise. Live mode only; left out, no account is checked.
   */
  adminGroupCheck?(c: Context): AdminGroupCheck;
  /**
   * Live mode: your Sub2API as a change's steps use it, with the requesting
   * administrator's session (authWrite: never retried, never refreshed after
   * a 401, which comes back as OwnSessionExpired). GETs go through it too.
   */
  adminWrite?(c: Context): OwnWire;
};

/** The parts the dashboard is made of. Demo mode and live mode differ only here. */
export type UpstreamParts = {
  store: UpstreamStore;
  transport: UpstreamTransport;
  icons: IconFetcher;
  prober: RouteProber;
  credentials: CredentialBox;
  /** Your Sub2API, read with the reader of the request that needs it and its group check (both undefined outside a request). */
  gateway: (read?: AdminRead, check?: AdminGroupCheck) => OwnGateway;
  /** Sub2API panels' session calls for sign-ins handed over from the browser (auth/me, auth/refresh). */
  sessions: PanelSessionClient;
  /** Stage 3: your Sub2API as changes write it, for one request. Demo: the sample FakeSub2Api; live: app.ts `adminWrite`. */
  ownWire?: (c: Context) => OwnWire;
  /** Stage 3: one provider's panel as changes use it. Left out: service.ts `panelWire` (demo: its sample FakePanels; live: the HTTP transport with the stored sign-in). */
  panelWire?: (upstreamId: string) => PanelWire;
  /** Tests only: the providers' panels the service reaches (their locks and wires), for example sample panels with faults injected. Left out: the service's own. */
  panels?: PanelAccess;
  /** Stage 3: the handler of every op kind (own-writer.ts, panel-keys.ts, probe-live.ts). Called once, on the first change. */
  handlers?: () => HandlerRegistry;
  /** Stage 3: seals the keys changes make (secrets.ts createKeyBox). */
  keys?: () => KeyBox;
  /** Stage 3: the provider locks a run takes (HttpTransport.hold). */
  holdProviders?: (upstreamIds: string[]) => Promise<() => void>;
  /** Stage 3: price and speed tests. Left out: service.ts `testHooks` (probe-live.ts with the service's test runs). */
  tests?: TestHooks;
};

/** createApp's `upstreams` option: settings over the environment's, and (tests only) parts over the mode's. */
export type UpstreamsOptions = Partial<UpstreamsSettings> & {
  /** Tests only: replaces parts of the composition, for example to run live mode on fakes. */
  parts?: Partial<UpstreamParts>;
};

/** The dashboard as app.ts holds it. */
export type Upstreams = {
  settings: UpstreamsSettings;
  meta(): UpstreamsMeta;
  /** Adds the routes behind the admin middleware. With the dashboard off there are none, so its paths answer 404. */
  install(app: Hono<any>, hooks: UpstreamHooks): void;
  /** Starts no new step of a running change and waits (briefly) for its in-flight step to be recorded. Called first at shutdown. */
  drain(): Promise<void>;
  /**
   * Stage 4: starts the background work (live mode with UPSTREAMS_BACKGROUND
   * on), once: provider syncs, quick address tests, clean-up, and the read of
   * your Sub2API with SUB2API_ADMIN_API_KEY. Called by index.ts only, never
   * by createApp or a test. Otherwise it does nothing.
   */
  startBackground(): void;
  /** Stops it: no new job starts, reads in flight are aborted, and it waits at most STOP_WAIT_MS (scheduler.ts). Never throws. */
  stopBackground(): Promise<void>;
  /** Stops the background work, then releases the store's connections. */
  close(): Promise<void>;
};

/** Demo mode: the sample providers and the sample Sub2API, nothing contacted. `instant`: no realistic delays. */
function demoParts(settings: UpstreamsSettings): UpstreamParts {
  const panels = new DemoPanels();
  // The sample Sub2API changes are written to (Stage 3), and the sample reads show what it holds. Both are made on first use.
  // The sample panels changes reach are the service's own (service.ts builds FakePanels over the same DemoPanels).
  let fake: FakeSub2Api | undefined;
  let gateway: DemoOwnGateway | undefined;
  const sub2api = () => fake ??= new FakeSub2Api();
  return {
    store: createUpstreamStore(settings),
    transport: settings.instant ? new FixtureTransport(() => 0, panels) : new FixtureTransport(undefined, panels),
    icons: settings.instant ? new FixtureIconFetcher(() => 0) : new FixtureIconFetcher(),
    prober: settings.instant ? new FixtureRouteProber(0) : new FixtureRouteProber(),
    credentials: createCredentialBox(settings),
    gateway: () => gateway ??= new DemoOwnGateway(sub2api()),
    // Connect is live only: demo mode asks no panel.
    sessions: offlineSessionClient,
    ownWire: () => sub2api(),
  };
}

/** Live mode: the real panels through the guarded fetch, and your Sub2API through the signed-in administrator. */
function liveParts(settings: UpstreamsSettings, parts: Partial<UpstreamParts>): UpstreamParts {
  // Built only for the parts a test did not replace, so a fake composition never reaches for a key or a network.
  const fetch = parts.transport && parts.icons && parts.prober && parts.sessions ? undefined : createSafeFetch();
  return {
    ...parts,
    store: parts.store ?? createUpstreamStore(settings),
    transport: parts.transport ?? new HttpTransport(fetch!),
    icons: parts.icons ?? new LiveIconFetcher(fetch!),
    prober: parts.prober ?? new LiveRouteProber(fetch!),
    credentials: parts.credentials ?? createCredentialBox(settings),
    gateway: parts.gateway ?? ((read, check) => new LiveOwnGateway(read, check)),
    sessions: parts.sessions ?? sub2apiSessionClient(fetch!),
  };
}

/** A part this composition lacks (live mode without app.ts's adminWrite): 503, and nothing is sent. */
const notReady = (what: string) => new UpstreamsError(503, 'CHANGES_NOT_READY', `${what} is not available on this server, so nothing was sent.`);

/**
 * The provider dashboard, put together for one BFF.
 * - demo: the demo's own composition: sample providers, a sample Sub2API,
 *   every change kept in memory, and nothing contacted. Changes run through
 *   the same executor and handlers as live, on the sample fakes (design 12).
 * - live: the store (PostgreSQL), the HTTP transport, live icons and speed
 *   tests, and your Sub2API read and written with each request's
 *   administrator session. Nothing from the fixtures is loaded.
 *
 * Nothing is loaded here: demo data is made on the first request, so a BFF
 * (or a test) that never opens the dashboard never pays for it. No timer
 * starts here either: startBackground (index.ts) starts them.
 *
 * `sub2apiBaseUrl` (SUB2API_BASE_URL): your Sub2API's address, shown on its
 * page in live mode. Demo mode shows the sample's. `portalOrigin`: the
 * console's origin for Connect's capture URLs; left out, PORTAL_ORIGIN.
 */
export function createUpstreams(settings: UpstreamsSettings, options: { parts?: Partial<UpstreamParts>; sub2apiBaseUrl?: string; portalOrigin?: string } = {}): Upstreams {
  checkUpstreamsSettings(settings);
  const live = settings.mode === 'live';
  // Stage 4: the dashboard runs by itself. Live mode with the dashboard on only; demo mode and the dashboard off ignore the switch.
  const background = settings.enabled && live && settings.background === true;
  // The daily model discovery (daily-find.ts) makes temporary keys on provider panels: only with background work and changes on,
  // UPSTREAMS_FIND_MODELS_DAILY not off, and price tests and Sub2API panels not left out of the write lists.
  const dailyFinds = background && settings.writes && settings.findModelsDaily !== false && kindAllowed(settings, 'price_test') && platformAllowed(settings, 'sub2api');
  const meta = (): UpstreamsMeta => ({
    enabled: settings.enabled,
    mode: settings.mode,
    // Whether changes reach real systems. Demo mode always simulates them.
    writes: live && settings.writes,
    background,
    // Whether the background work also reads your Sub2API (an admin key is set). Said only while background work is on.
    ...(background ? { backgroundOwn: Boolean(settings.adminApiKey), findModelsDaily: dailyFinds } : {}),
  });
  /** GET …/meta (administrators only): also what this server sends (all when unset), and trial mode (UPSTREAMS_WRITE_ALLOW). */
  const fullMeta = (): UpstreamsMeta => ({ ...meta(), writeKinds: writeKindsOf(settings), writePlatforms: writePlatformsOf(settings), trial: writeTrialOf(settings) });
  // Off: nothing is built (no store, no key, no fetch), so a BFF with the dashboard off starts whatever its mode and key.
  if (!settings.enabled) {
    return {
      settings, meta, install() { /* No routes: every path answers 404. */ },
      startBackground() { /* Nothing runs. */ }, stopBackground: async () => undefined, drain: async () => undefined, close: async () => undefined,
    };
  }

  const overrides = options.parts ?? {};
  const parts: UpstreamParts = live ? liveParts(settings, overrides) : { ...demoParts(settings), ...overrides };
  const demoPanels = parts.transport instanceof FixtureTransport ? parts.transport.panels : undefined;
  // Your Sub2API's origin is sealed with every key a change makes, so a set-up's account create may send the key there (secrets.ts KeyBox).
  const ownOrigin = options.sub2apiBaseUrl ? originOf(options.sub2apiBaseUrl) : undefined;
  const service = new UpstreamService(parts.store, parts.transport, parts.icons, parts.prober, {
    credentials: parts.credentials, sessions: parts.sessions, ...(demoPanels ? { demo: demoPanels } : {}), ...(ownOrigin ? { ownOrigin } : {}), ...(parts.panels ? { panels: parts.panels } : {}),
    ...(background ? { background: true } : {}),
  });
  // Capture URLs start with the console's origin (PORTAL_ORIGIN), the page that hands each ticket to the extension.
  const connect = new ConnectService(service, { live, portalOrigin: options.portalOrigin ?? config.portalOrigin });
  const captureLimit = new CaptureLimiter();
  const liveOptions = {
    gateway: parts.gateway, demo: false, ...(ownOrigin ? { baseUrl: ownOrigin } : {}),
    // Stage 4: your Sub2API's page says how background reading goes.
    ...(background ? { background: { own: Boolean(settings.adminApiKey) } } : {}),
  };
  const own = new OwnService(service, live || settings.instant ? () => 0 : undefined, live ? liveOptions : { gateway: parts.gateway, demo: true });

  // Stage 3: the handlers of every op kind, made on the first change: your Sub2API's (own-writer.ts) and the panels' (keys and
  // test requests, sharing the service's test runs). The same handlers run in demo mode, on the sample fakes.
  const handlers = parts.handlers ?? ((): HandlerRegistry => ({ ...createOwnHandlers(ownOrigin ? { ownOrigin } : {}), ...service.providerHandlers(ownOrigin ? { ownOrigin } : {}) }));
  const executor: Executor = createExecutor({
    store: parts.store, handlers, keys: parts.keys ?? (() => createKeyBox(settings)),
    setKeyChoice: (accountId, value) => own.setMadeKeyChoice(accountId, value),
  });
  const transport = parts.transport as UpstreamTransport & { hold?: (providers: Array<{ id: string; name: string }>) => Promise<{ release(): void }> };
  const holdProviders = parts.holdProviders ?? (typeof transport.hold === 'function'
    ? async (upstreamIds: string[]) => {
      const records = await Promise.all(upstreamIds.map(id => service.store.getProvider(id)));
      const hold = await transport.hold!(records.filter((record): record is NonNullable<typeof record> => Boolean(record)).map(record => ({ id: record.id, name: record.name })));
      return () => hold.release();
    }
    : undefined);
  const panelWire = parts.panelWire ?? ((upstreamId: string) => service.panelWire(upstreamId));
  const tests: TestHooks = parts.tests ?? service.testHooks();
  const changes: ChangeService = createChangeService({
    store: parts.store, executor, settings, providers: () => service.store.listProviders(), tests,
    ...(holdProviders ? { holdProviders } : {}),
  });

  // The demo's start-up, once: the sample providers with a fortnight of syncs, your sample Sub2API, and one logged change.
  let seeding: Promise<void> | undefined;
  const ready = live ? () => Promise.resolve() : () => seeding ??= (async () => {
    await service.seed();
    await own.refresh(Date.now(), true);
    await own.seedLog();
  })().catch((error: unknown) => {
    seeding = undefined;
    throw error;
  });

  // Stage 4: made on the first startBackground, never here, so createApp and tests start no timer.
  let scheduler: Scheduler | undefined;
  let closed = false;
  const { adminApiKey } = settings;
  const sub2apiBaseUrl = options.sub2apiBaseUrl;
  const stopBackground = () => scheduler?.stop() ?? Promise.resolve();

  return {
    settings,
    meta,
    startBackground() {
      if (!background || closed) return;
      // The trial list (UPSTREAMS_WRITE_ALLOW), when set, also limits which providers the daily discovery reaches.
      const trial = writeTrialOf(settings);
      const dailyScope = dailyFindScope(own, panelWire);
      scheduler ??= createScheduler({
        service, store: parts.store, now: Date.now,
        ...(dailyFinds ? {
          findModels: {
            // A sign-in kept in Chrome: only while Chrome checks in (relay.ts).
            allowed: record => (!trial || trial.providers.includes(record.id)) && !service.waitsForChrome(record),
            run: id => findModelsDaily({ service, changes, scope: dailyScope, now: Date.now }, id),
          },
        } : {}),
        // The key stays in the reader's closure: only its three GETs carry it.
        ...(adminApiKey && sub2apiBaseUrl
          ? { reader: (signal: AbortSignal) => createBackgroundReader({ baseUrl: sub2apiBaseUrl, key: adminApiKey, signal, store: parts.store }) }
          : {}),
      });
      scheduler.start();
    },
    stopBackground,
    install(app, hooks) {
      const ownWire = (c: Context): OwnWire => {
        if (parts.ownWire) return parts.ownWire(c);
        if (!hooks.adminWrite) throw notReady('Writing to your Sub2API is');
        return hooks.adminWrite(c);
      };
      installUpstreamRoutes(app, {
        service, own, ready, meta: fullMeta, rateLimit: hooks.rateLimit, adminRead: hooks.adminRead, connect, captureLimit, changes,
        // Live mode only: demo mode's sample Sub2API answers the group check itself (DemoOwnGateway).
        ...(live && hooks.adminGroupCheck ? { groupCheck: hooks.adminGroupCheck } : {}),
        wires: (c): RunWires => ({ own: ownWire(c), panel: panelWire }),
      });
    },
    drain: () => executor.drain(),
    async close() {
      // Stopped first, so the pool never ends under a running job.
      closed = true;
      // Chrome's waiting check-ins answer at once, and calls queued for it fail as not sent.
      service.relay.close();
      await stopBackground();
      await parts.store.close();
    },
  };
}

/** A Stage 3 change as kept, for tests that look at the store. */
export type { ChangeRecord };
