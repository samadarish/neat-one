import { createHmac, randomUUID } from 'node:crypto';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { routePath } from 'hono/route';
import { bodyLimit } from 'hono/body-limit';
import { PROVIDER_CONNECT_CAPTURE_PREFIX, PROVIDER_RELAY_PREFIX } from '@kineticrouter/portal-contract/upstreams';
import { secureHeaders } from 'hono/secure-headers';
import {
  ADMIN_SUPPORT_NOTIFICATION_EVENTS,
  createApiKeySchema,
  loginInputSchema,
  passwordUpdateSchema,
  profileUpdateSchema,
  redeemInputSchema,
  totpInputSchema,
  updateApiKeySchema,
  usageSummaryQuerySchema,
  analyticsQuerySchema,
  publicWebsiteSettingsSchema,
  websiteSettingsSchema,
  playgroundIntroductionVisitSchema,
  playgroundKeyIdSchema,
  type CapabilityMap,
  type PortalUser,
  type RedeemResult,
} from '@kineticrouter/portal-contract';
import {
  Sub2ApiClient,
  Sub2ApiOnboardingClient,
  Sub2ApiError,
  PlaygroundClient,
  PlaygroundGatewayError,
  arrayValue,
  asRecord,
  mapAnnouncement,
  mapApiKey,
  mapChannel,
  mapDashboardStats,
  mapGroup,
  mapPaginated,
  mapRedeemResult,
  mapRedemption,
  mapSubscription,
  mapUsageEndpoints,
  mapUsageError,
  mapUsageEvent,
  mapUsageGroups,
  mapUsageModels,
  mapUsageRangeStats,
  mapUsageTrend,
  mapUser,
  mapAuthUser,
  invalidAuthResponse,
  readCapabilities,
  type LoginResult,
  type PlaygroundGateway,
} from '@kineticrouter/sub2api-client';
import { config } from './config.js';
import { createAuthFlowStore, type AuthFlowStore } from './auth-flow-store.js';
import { installOnboardingRoutes, type OnboardingClient, type AuthGates } from './auth-onboarding.js';
import { PRODUCT } from '@kineticrouter/platform-config/brand';
import { toCreateKeyBody, toUpdateKeyBody } from './api-key-payload.js';
import { OPENAI_API_BASE_URL } from '@kineticrouter/platform-config/origins';
import { DEFAULT_THEME } from '@kineticrouter/platform-config/theme';
import { constantTimeEqual } from './crypto.js';
import { clientAddress, forwardClientAddress, rememberClientAddress } from './client-ip.js';
import { logger } from './logger.js';
import { toPublicErrorCode, toPublicUpstreamMessage } from './public-errors.js';
import {
  publicAnnouncement, publicApiKey, publicCapabilities, publicChannel, publicDashboardStats,
  publicGroup, publicRedeemResult, publicRedemption, publicSubscription, publicUsageEndpoint,
  publicUsageError, publicUsageEvent, publicUsageGroup, publicUsageModel, publicUsageRangeStats,
  publicUsageTrendPoint, publicUser,
} from './public-serializers.js';
import { createSession, createSessionStore, type PortalSession, type SessionStore } from './session-store.js';
import { AnalyticsService } from './analytics/service.js';
import { MetricsService, MetricsError } from './metrics/service.js';
import { VisionService } from './catalog/vision.js';
import { installCatalogRoutes, visionEvents } from './catalog/routes.js';
import { CatalogError, createCatalogStore, type CatalogStore } from './catalog/store.js';
import { visibleCatalog } from './catalog/views.js';
import { groupModelCatalog } from './group-model-catalog.js';
import { LIVE_TRAFFIC_READS_PER_MINUTE, LiveTrafficService, liveError, liveKey, liveRequest } from './live-traffic.js';
import { MetricsSourceError } from '@kineticrouter/sub2api-client';
import { analyticsDay, type AnalyticsStore, type ReportKind } from './analytics/model.js';
import { installPlaygroundRoutes } from './playground.js';
import { createConversationStore } from './conversations-postgres.js';
import { ConversationError, type ConversationStore } from './conversations.js';
import { createPlaygroundSettingsStore, publicPlaygroundEnabled, PlaygroundSettingsError, type PlaygroundSettingsStore } from './playground-settings.js';
import { createWebsiteSettingsStore, WebsiteSettingsError, type WebsiteSettingsStore } from './website-settings.js';
import { createPlaygroundIntroductionStore, PlaygroundIntroductionError, type PlaygroundIntroductionStore } from './playground-introduction.js';
import { SupportError, type SupportStore } from './support-store.js';
import { createSupportStore } from './support-postgres.js';
import { SupportRealtimeService, type SupportRealtime } from './support-realtime.js';
import { installSupportRoutes } from './support.js';
import { createUpstreams, groupCheckBody, GROUP_CHECK_MAX_BYTES, GROUP_CHECK_PATH, GROUP_CHECK_TIMEOUT_MS, OwnSessionExpired, upstreamsConfig, UpstreamsError, type UpstreamsOptions } from './upstreams/index.js';

type Variables = {
  requestId: string;
  sessionId?: string;
  session?: PortalSession;
};

type AccountServiceClient = Pick<Sub2ApiClient, 'login' | 'login2fa' | 'logout' | 'publicSettings' | 'refresh' | 'request'>;
type WriteGates = {
  keys: boolean;
  profile: boolean;
  redeem: boolean;
  announcements: boolean;
};
type SettingsCache = {
  value?: Record<string, unknown>;
  expiresAt: number;
  pending?: Promise<Record<string, unknown>>;
};

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Signed-in devices one account may hold; the oldest is signed out beyond this. */
const MAX_SESSIONS_PER_ACCOUNT = 10;
/** A profile read rewrites an unchanged session only this often, to keep its expiry sliding. */
const SESSION_REFRESH_MS = 60 * 60 * 1000;
// When enabled, account-service calls carry the address of the customer they are for.
const upstreamFetch = config.forwardClientIp ? forwardClientAddress() : undefined;
const defaultUpstream = new Sub2ApiClient(config.sub2apiBaseUrl, upstreamFetch);
const configuredWriteGates: WriteGates = {
  keys: config.enableKeyWrites,
  profile: config.enableProfileWrites,
  redeem: config.enableRedeemWrites,
  announcements: config.enableAnnouncementWrites,
};

export function createApp(
  store: SessionStore = createSessionStore(),
  options: { catalogStore?: CatalogStore; client?: AccountServiceClient; onboardingClient?: OnboardingClient; authFlowStore?: AuthFlowStore; authGates?: AuthGates; playgroundClient?: PlaygroundGateway; playgroundSettingsStore?: PlaygroundSettingsStore; websiteSettingsStore?: WebsiteSettingsStore; playgroundIntroductionStore?: PlaygroundIntroductionStore; conversationStore?: ConversationStore; supportStore?: SupportStore; supportRealtime?: SupportRealtime; supportValidationIntervalMs?: number; writeGates?: Partial<WriteGates>; analyticsStore?: AnalyticsStore; analyticsEnabled?: boolean; analyticsNow?: () => number; liveTraffic?: LiveTrafficService; upstreams?: UpstreamsOptions } = {},
) {
  const client = options.client ?? defaultUpstream;
  const { parts: upstreamParts, ...upstreamSettings } = options.upstreams ?? {};
  const upstreams = createUpstreams({ ...upstreamsConfig, ...upstreamSettings }, { parts: upstreamParts, sub2apiBaseUrl: config.sub2apiBaseUrl });
  const authFlows = options.authFlowStore ?? createAuthFlowStore();
  const conversations = options.conversationStore ?? createConversationStore();
  const playgroundSettings = options.playgroundSettingsStore ?? createPlaygroundSettingsStore();
  const catalogStore = options.catalogStore ?? createCatalogStore();
  const playgroundGateway = options.playgroundClient ?? new PlaygroundClient(config.sub2apiInferenceBaseUrl);
  const vision = new VisionService(catalogStore, playgroundGateway);
  const websiteSettings = options.websiteSettingsStore ?? createWebsiteSettingsStore();
  const playgroundIntroduction = options.playgroundIntroductionStore ?? createPlaygroundIntroductionStore();
  const supportStore = options.supportStore ?? createSupportStore();
  const supportRealtime = options.supportRealtime ?? new SupportRealtimeService();
  const writeGates = { ...configuredWriteGates, ...options.writeGates };
  const defaultCapabilities = readCapabilities({}, writeGates);
  const settingsCache: SettingsCache = { expiresAt: 0 };
  const app = new Hono<{ Variables: Variables }>();
  const analytics = new AnalyticsService({ store: options.analyticsStore, enabled: options.analyticsEnabled, now: options.analyticsNow, identify: async cookie => (await store.get(cookie))?.user });
  // Only explicit, idempotent reads can join work that is already in flight.
  // Every request still loads its session and handles refresh or failure independently.
  const pending = new Map<string, { userId: string; value: Promise<unknown> }>();
  function readAccount(c: Context<{ Variables: Variables }>, path: string, purpose: 'account' | 'admin' = 'account') {
    const session = requireSession(c);
    return authRequest(c, store, client, token => {
      const load = () => client.request(path, {}, authOptions(token));
      if (c.req.method !== 'GET' || token !== session.tokens.accessToken) return load();
      const address = config.forwardClientIp ? clientAddress(c) : undefined;
      const key = JSON.stringify([purpose, session.id, session.user.id, session.revision, address, path]);
      const earlier = pending.get(key);
      if (earlier) return earlier.value;
      if (pending.size >= 256) return load();
      const value = load().finally(() => {
        if (pending.get(key)?.value === value) pending.delete(key);
      });
      pending.set(key, { userId: session.user.id, value });
      return value;
    });
  }
  function invalidateAccount(userId: string) {
    for (const [key, read] of pending) if (read.userId === userId) pending.delete(key);
  }
  const metrics = new MetricsService(analytics, config.serverTimezone, options.analyticsNow);
  const liveTraffic = options.liveTraffic ?? new LiveTrafficService({
    pollMs: config.liveTraffic.pollSeconds * 1000,
    errorsEvery: config.liveTraffic.errorsEvery,
    backoffMs: config.liveTraffic.backoffSeconds * 1000,
    idleMs: 5 * 60_000,
    maxAccounts: 5000,
  });
  const endSession = async (id: string) => {
    const revoked = await store.revoke(id);
    analytics.revokeSession(id);
    void supportRealtime.revoke(id);
    if (revoked) invalidateAccount(revoked.user.id);
    if (revoked?.tokens.refreshToken) void revokeRefreshToken(client, id, revoked.tokens.refreshToken);
  };
  // Signs out an account's other sessions, oldest first, keeping the newest `keep`.
  // Failures are logged: neither a sign-in nor a password change may fail because of them.
  const endOtherSessions = async (userId: string, currentId: string, keep: number) => {
    try {
      const others = (await store.userSessionIds(userId)).filter(id => id !== currentId);
      for (const id of others.slice(0, Math.max(0, others.length - keep))) await endSession(id);
    } catch (error) {
      logger.warn({ err: error, sessionId: currentId.slice(0, 8) }, 'Could not sign out other sessions of the account');
    }
  };
  const enforceSessionLimit = (session: PortalSession) => endOtherSessions(session.user.id, session.id, MAX_SESSIONS_PER_ACCOUNT - 1);

  if (config.forwardClientIp) app.use('*', rememberClientAddress);
  app.use('*', secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'self'"],
    },
    strictTransportSecurity: config.production ? 'max-age=31536000; includeSubDomains' : false,
    referrerPolicy: 'no-referrer',
  }));
  // Set response policy before size checks so early rejections get it too.
  app.use('*', async (c, next) => {
    const supplied = c.req.header('x-request-id');
    const requestId = supplied && /^[a-zA-Z0-9_.:-]{1,128}$/.test(supplied) ? supplied : randomUUID();
    c.set('requestId', requestId);
    c.header('X-Request-Id', requestId);
    c.header('Cache-Control', 'no-store, max-age=0');
    c.header('Pragma', 'no-cache');
    await next();
  });
  const standardBodyLimit = bodyLimit({
    maxSize: 128 * 1024,
    onError: c => failure(c, 413, 'PAYLOAD_TOO_LARGE', 'The request is too large. Shorten it and try again.'),
  });
  const importBodyLimit = bodyLimit({ maxSize: 2 * 1024 * 1024, onError: c => failure(c, 413, 'IMPORT_TOO_LARGE', 'This chat is too large to import. Your local copy is unchanged.') });
  const supportImageBodyLimit = bodyLimit({ maxSize: 11 * 1024 * 1024, onError: c => failure(c, 413, 'SUPPORT_IMAGE_TOO_LARGE', 'The image request is too large. Choose an image no larger than 10 MiB.') });
  app.use('*', (c, next) => {
    if (c.req.path === '/portal/v1/playground/conversations/import') return importBodyLimit(c, next);
    const supportImageUpload = c.req.method === 'POST'
      && (/^\/portal\/v1\/support\/tickets(?:\/[a-f0-9-]{36}\/messages)?$/i.test(c.req.path)
        || /^\/portal\/v1\/admin\/support\/tickets\/[a-f0-9-]{36}\/messages$/i.test(c.req.path))
      && c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() === 'multipart/form-data';
    // A body without a length is buffered to measure it. For uploads that would be
    // megabytes before sign-in is checked, so their limit is applied in the route,
    // after the session, Origin, CSRF and rate-limit checks.
    // Extension routes enforce their own streaming limits after checking the origin.
    // The default middleware would buffer chunked requests before those checks.
    if (c.req.method === 'POST' && isProviderExtensionPath(c.req.path)) return next();
    return supportImageUpload ? next() : standardBodyLimit(c, next);
  });

  app.get('/healthz', (c) => c.json({ status: 'ok' }));
  app.route('/portal/v1/analytics', analytics.publicApp);
  app.get('/readyz', async (c) => {
    try {
      await Promise.all([getPublicSettings(client, settingsCache), store.ping()]);
      return c.json({ status: 'ready', upstream: 'reachable', sessions: 'ready' });
    } catch {
      return c.json({ status: 'degraded', upstream: 'unreachable' }, 503);
    }
  });

  app.options('/portal/v1/public-session', (c) => publicCorsPreflight(c));
  for (const path of ['/portal/v1/public/model-catalog', '/portal/v1/model-catalog', '/portal/v1/public/vision-events']) {
    app.options(path, c => publicCorsPreflight(c, true));
    app.use(path, async (c, next) => {
      const denied = applyCredentialedPublicCors(c, true);
      if (denied) return denied;
      await next();
    });
  }
  app.get('/portal/v1/public/vision-events', c => visionEvents(c, vision));
  app.get('/portal/v1/public/model-catalog', async c => {
    const [snapshot, results] = await Promise.all([catalogStore.read(), vision.results()]);
    return success(c, visibleCatalog(snapshot, undefined, results, c.req.query('display')));
  });
  app.options('/portal/v1/website', c => publicCorsPreflight(c, true));
  app.use('/portal/v1/website', async (c, next) => {
    const denied = applyCredentialedPublicCors(c, true);
    if (denied) return denied;
    await next();
  });
  app.get('/portal/v1/public-session', async (c) => {
    const denied = applyCredentialedPublicCors(c);
    if (denied) return denied;
    const loaded = await loadSession(c, store);
    const playgroundEnabled = await publicPlaygroundEnabled(playgroundSettings);
    return success(c, loaded ? {
      authenticated: true,
      playgroundEnabled,
      supportNotifications: supportStore.configured ? publicSupportNotifications(loaded) : null,
      user: { id: loaded.user.id, username: loaded.user.username, avatarUrl: loaded.user.avatarUrl },
    } : { authenticated: false, playgroundEnabled, supportNotifications: null });
  });

  app.get('/portal/v1/config', async (c) => {
    const capabilities = await getCapabilities(client, settingsCache, writeGates);
    return success(c, {
      brand: PRODUCT.name,
      apiBaseUrl: OPENAI_API_BASE_URL,
      defaultTheme: DEFAULT_THEME,
      capabilities: publicCapabilities(capabilities),
      serverTimezone: config.serverTimezone,
    });
  });
  app.get('/portal/v1/capabilities', async (c) => success(c, publicCapabilities(await getCapabilities(client, settingsCache, writeGates))));

  app.get('/portal/v1/auth/session', async (c) => {
    const loaded = await loadSession(c, store);
    const playgroundEnabled = await publicPlaygroundEnabled(playgroundSettings);
    if (!loaded) return success(c, { authenticated: false, playgroundEnabled, supportAvailable: supportStore.configured, capabilities: publicCapabilities(cachedCapabilities(settingsCache, writeGates) ?? defaultCapabilities) });
    const capabilities = applyWriteGates(cachedCapabilities(settingsCache, writeGates) ?? loaded.capabilities, writeGates);
    if (settingsCache.expiresAt <= Date.now()) refreshSessionCapabilities(store, client, settingsCache, writeGates, loaded.id, capabilities);
    return success(c, {
      authenticated: true,
      playgroundEnabled,
      ...upstreamsFlag(loaded.user, upstreams.settings.enabled),
      supportAvailable: supportStore.configured,
      csrfToken: loaded.csrfToken,
      user: publicUser(loaded.user),
      capabilities: publicCapabilities(capabilities),
    });
  });

  const authRateLimit = loginRateLimit(store);
  installOnboardingRoutes(app, {
    client: options.onboardingClient ?? new Sub2ApiOnboardingClient(config.sub2apiBaseUrl, upstreamFetch, config.sub2apiOauthBaseUrl),
    flows: authFlows, sessions: store,
    gates: options.authGates ?? { emailSignup: config.enableEmailSignup, googleSignin: config.enableGoogleSignin },
    settings: () => getPublicSettings(client, settingsCache),
    requireOrigin, rateLimit: authRateLimit,
    finish: async (c, result) => {
      const response = await establishSession(c, store, client, settingsCache, writeGates, defaultCapabilities, result, await publicPlaygroundEnabled(playgroundSettings), upstreams.settings.enabled, enforceSessionLimit);
      analytics.recordAction(c, result.user, 'sign_in', '/sign-in');
      return response;
    },
  });

  app.post('/portal/v1/auth/password/login', requireOrigin, authRateLimit, async (c) => {
    const input = loginInputSchema.parse(await c.req.json());
    const result = await client.login(input);
    if (result.requires2fa) return success(c, { requires2fa: true, tempToken: result.tempToken, maskedEmail: result.maskedEmail });

    const response = await establishSession(c, store, client, settingsCache, writeGates, defaultCapabilities, result, await publicPlaygroundEnabled(playgroundSettings), upstreams.settings.enabled, enforceSessionLimit);
    analytics.recordAction(c, result.user, 'sign_in', '/sign-in');
    return response;
  });

  app.post('/portal/v1/auth/totp', requireOrigin, authRateLimit, async (c) => {
    const input = totpInputSchema.parse(await c.req.json());
    const result = await client.login2fa({ tempToken: input.tempToken, code: input.code });
    if (result.requires2fa) throw new Sub2ApiError({ status: 400, code: 'TOTP_REQUIRED', message: 'A valid authenticator code is required.' });
    const response = await establishSession(c, store, client, settingsCache, writeGates, defaultCapabilities, result, await publicPlaygroundEnabled(playgroundSettings), upstreams.settings.enabled, enforceSessionLimit);
    analytics.recordAction(c, result.user, 'sign_in', '/sign-in');
    return response;
  });

  app.options('/portal/v1/auth/logout', (c) => logoutCorsPreflight(c));
  app.post('/portal/v1/auth/logout', requireLogoutOrigin, async (c) => {
    const sessionId = getCookie(c, config.sessionCookieName);
    if (sessionId) {
      try {
        await endSession(sessionId);
      } catch (error) {
        logger.warn({ err: error, sessionId: sessionId.slice(0, 8) }, 'Session cleanup failed during sign out');
        applyLogoutCorsHeaders(c);
        return failure(c, 503, 'SIGN_OUT_UNAVAILABLE', 'Sign out could not be completed safely. Please try again.');
      }
    }
    clearSessionCookie(c);
    applyLogoutCorsHeaders(c);
    return success(c, { loggedOut: true });
  });

  for (const path of ['/portal/v1/support/events', ADMIN_SUPPORT_NOTIFICATION_EVENTS, '/portal/v1/support/welcome', '/portal/v1/support/notification-preferences', '/portal/v1/support/notification-claims']) {
    app.options(path, c => supportNotificationPreflight(c));
    app.use(path, async (c, next) => {
      if (isSupportNotificationRequest(c.req.path, c.req.method)) {
        const denied = applySupportNotificationCors(c);
        if (denied) return denied;
      }
      await next();
    });
  }

  app.use('/portal/v1/*', async (c, next) => {
    if (isPublicPortalPath(c.req.path, c.req.method)) {
      await next();
      return;
    }
    const loaded = await loadSession(c, store);
    if (!loaded) return failure(c, 401, 'AUTH_REQUIRED', 'Sign in to continue.');
    if (!SAFE_METHODS.has(c.req.method)) {
      const originResponse = isSupportNotificationRequest(c.req.path, c.req.method)
        ? await requireLogoutOrigin(c, async () => {})
        : await requireOrigin(c, async () => {});
      if (originResponse) return originResponse;
      const supplied = c.req.header('x-csrf-token') ?? '';
      const publicAdminClaim = c.req.path === '/portal/v1/support/notification-claims' && c.req.method === 'POST'
        && isPublicSiteOrigin(c.req.header('origin')) && loaded.user.role === 'admin' && loaded.user.status === 'active';
      const expected = publicAdminClaim ? adminSoundClaimToken(loaded) : loaded.csrfToken;
      if (!supplied || !constantTimeEqual(supplied, expected)) {
        return failure(c, 403, 'CSRF_INVALID', 'The security token is missing or invalid.');
      }
    }
    c.set('sessionId', loaded.id);
    c.set('session', loaded);
    if (SAFE_METHODS.has(c.req.method)) return next();
    try { await next(); } finally { invalidateAccount(loaded.user.id); }
  });

  app.get('/portal/v1/website', async c => {
    const { socialLinks } = await websiteSettings.read();
    return success(c, publicWebsiteSettingsSchema.parse({ socialLinks }));
  });

  app.get('/portal/v1/me/playground-introduction', async c => success(c, { visited: await playgroundIntroduction.visited(requireSession(c).user.id) }));
  app.post('/portal/v1/me/playground-introduction/visited', async c => {
    playgroundIntroductionVisitSchema.parse(await c.req.json().catch(() => undefined));
    await playgroundIntroduction.markVisited(requireSession(c).user.id);
    return success(c, { visited: true });
  });

  app.use('/portal/v1/admin/*', async (c, next) => {
    const session = requireSession(c);
    if (session.user.role !== 'admin' || session.user.status !== 'active') return failure(c, 403, 'ADMIN_REQUIRED', 'Administrator access is required.');
    try {
      // Recheck the role for each request. Only concurrent reads share the lookup.
      const profile = asRecord(await readAccount(c, 'user/profile', 'admin'));
      if (String(profile.id) !== session.user.id) return failure(c, 403, 'ADMIN_REQUIRED', 'Administrator access is required.');
      const user = mapUser(profile);
      if (profileNeedsSaving(session, user)) void settleSessionUpdate(updateSessionUser(store, session.id, user, session.revision), session.id, 'profile');
      if (profile.role !== 'admin' || profile.status !== 'active') return failure(c, 403, 'ADMIN_REQUIRED', 'Administrator access is required.');
    } catch { return failure(c, 503, 'ADMIN_VERIFICATION_UNAVAILABLE', 'Administrator access could not be verified. Try again shortly.'); }
    await next();
  });
  installCatalogRoutes(app, {
    vision,
    background: c => {
      const { id, user } = requireSession(c);
      return async () => {
        const session = await store.get(id);
        if (!session || session.user.id !== user.id || session.user.status !== 'active' ||
            session.user.role !== 'admin' || session.tokens.expiresAt <= Date.now()) return null;
        const read = (path: string) => client.request(path, {}, authOptions(session.tokens.accessToken));
        const profile = asRecord(await read('user/profile'));
        if (String(profile.id) !== user.id || profile.role !== 'admin' || profile.status !== 'active') return null;
        return read;
      };
    },
    store: catalogStore, gateway: playgroundGateway, userId: c => requireSession(c).user.id,
    limited: c => store.hitRateLimit('catalog:test:' + requireSession(c).user.id, 5, 60),
    read: c => path => path.startsWith('admin/')
      ? authRequest(c, store, client, token => client.request(path, { headers: { 'X-Admin-UI-Request': '1' } }, { ...authOptions(token), userUiRequest: false, maxResponseBytes: 16 * 1024 * 1024 }))
      : readAccount(c, path),
  });
  app.get('/portal/v1/admin/website/settings', async c => success(c, await websiteSettings.read()));
  for (const kind of ['overview', 'users', 'activity', 'averages', 'peaks'] as const) {
    app.get(`/portal/v1/admin/metrics/${kind}`, async c => {
      try {
        const data = await metrics.report(kind, c.req.query(), requireSession(c).id, path => authRequest(c, store, client, token => client.request(path, { headers: { 'X-Admin-UI-Request': '1' } }, { ...authOptions(token), userUiRequest: false, maxResponseBytes: 16 * 1024 * 1024 })));
        return success(c, data);
      } catch (error) {
        if (error && typeof error === 'object' && 'issues' in error) return failure(c, 400, 'METRICS_RANGE_INVALID', 'Choose a valid date range of up to thirteen months.');
        if (error instanceof MetricsError) return failure(c, error.code === 'METRICS_RANGE_INVALID' ? 400 : 503, error.code, error.message);
        if (error instanceof MetricsSourceError) return failure(c, 502, 'METRICS_VERSION_MISMATCH', error.message);
        if (error instanceof Sub2ApiError && error.code === 'UPSTREAM_RESPONSE_TOO_LARGE') return failure(c, 503, 'METRICS_CAPACITY', 'The complete report is too large to load. Choose a shorter reporting period.');
        throw error;
      }
    });
  }
  app.put('/portal/v1/admin/website/settings', async c => {
    const input = websiteSettingsSchema.parse(await c.req.json());
    return success(c, await websiteSettings.save(input));
  });
  app.get('/portal/v1/admin/analytics/live', c => {
    if (!analytics.enabled) return failure(c, 503, 'ANALYTICS_DISABLED', 'Analytics collection is disabled or its database is not configured.');
    const today = analyticsDay(Date.now(), config.serverTimezone);
    const query = analyticsQuerySchema.parse({ startDate: today, endDate: today, ...c.req.query() });
    return success(c, analytics.live(query.surface, query.page, query.pageSize));
  });
  for (const kind of ['overview', 'pages', 'acquisition', 'actions', 'performance'] as ReportKind[]) {
    app.get(`/portal/v1/admin/analytics/${kind}`, async c => {
      try { return success(c, await analytics.report(kind, c.req.query())); }
      catch (error) {
        if (error instanceof RangeError || (error && typeof error === 'object' && 'issues' in error)) return failure(c, 400, 'ANALYTICS_RANGE_INVALID', 'Choose a valid date range within the last thirteen months.');
        return failure(c, 503, 'ANALYTICS_UNAVAILABLE', 'Analytics reports are temporarily unavailable.');
      }
    });
  }

  app.get('/portal/v1/dashboard', async (c) => {
    const session = requireSession(c);
    const [profileRaw, statsRaw] = await Promise.all([
      readAccount(c, 'user/profile'),
      readAccount(c, 'usage/dashboard/stats'),
    ]);
    const user = sessionProfile(profileRaw, session);
    if (profileNeedsSaving(session, user)) void settleSessionUpdate(updateSessionUser(store, session.id, user, session.revision), session.id, 'profile');
    return success(c, {
      user: publicUser(user),
      stats: publicDashboardStats(mapDashboardStats(statsRaw)),
    });
  });

  app.get('/portal/v1/me', async (c) => {
    const session = requireSession(c);
    const raw = await readAccount(c, 'user/profile');
    const user = sessionProfile(raw, session);
    if (profileNeedsSaving(session, user)) void settleSessionUpdate(updateSessionUser(store, session.id, user, session.revision), session.id, 'profile');
    return success(c, publicUser(user));
  });

  app.patch('/portal/v1/me', requireFeature(writeGates, 'profile'), async (c) => {
    const session = requireSession(c);
    const input = profileUpdateSchema.parse(await c.req.json());
    const body = {
      ...(input.username !== undefined ? { username: input.username } : {}),
      ...(input.avatarUrl !== undefined ? { avatar_url: input.avatarUrl } : {}),
      ...(input.balanceNotifyEnabled !== undefined ? { balance_notify_enabled: input.balanceNotifyEnabled } : {}),
      ...(input.balanceNotifyThreshold !== undefined ? { balance_notify_threshold: input.balanceNotifyThreshold } : {}),
    };
    const raw = await authWrite(c, store, client, (token) => client.request('user', {
      method: 'PUT', body: JSON.stringify(body),
    }, authOptions(token)));
    const user = sessionProfile(raw, session);
    await settleSessionUpdate(updateSessionUser(store, session.id, user), session.id, 'profile');
    return success(c, publicUser(user));
  });

  app.put('/portal/v1/me/password', requireFeature(writeGates, 'profile'), async (c) => {
    const session = requireSession(c);
    const input = passwordUpdateSchema.parse(await c.req.json());
    await authWrite(c, store, client, (token) => client.request('user/password', {
      method: 'PUT',
      body: JSON.stringify({ old_password: input.oldPassword, new_password: input.newPassword }),
    }, authOptions(token)));
    // Whoever knew the old password is signed out everywhere except this browser.
    await endOtherSessions(session.user.id, session.id, 0);
    return success(c, { updated: true });
  });

  app.get('/portal/v1/groups', async (c) => {
    const raw = await readAccount(c, 'groups/available');
    return success(c, arrayValue(raw).map((value) => publicGroup(mapGroup(value))));
  });

  app.get('/portal/v1/groups/model-catalog', async (c) => {
    const [raw, settings] = await Promise.all([
      readAccount(c, 'groups/available'),
      catalogStore.read(),
    ]);
    return success(c, groupModelCatalog(arrayValue(raw).map(value => publicGroup(mapGroup(value))), settings));
  });

  app.get('/portal/v1/api-keys', async (c) => {
    const query = toUpstreamQuery(c, {
      page: 'page', pageSize: 'page_size', search: 'search', status: 'status', groupId: 'group_id',
      sortBy: 'sort_by', sortOrder: 'sort_order',
    }, { page: '1', page_size: '20', sort_by: 'created_at', sort_order: 'desc' });
    const raw = await authRequest(c, store, client, (token) => client.request(`keys?${query}`, {}, authOptions(token)));
    return success(c, mapPaginated(raw, (value) => publicApiKey(mapApiKey(value))));
  });

  app.get('/portal/v1/api-keys/:id', async (c) => {
    const raw = await authRequest(c, store, client, (token) => client.request(`keys/${encodeURIComponent(c.req.param('id'))}`, {}, authOptions(token)));
    return success(c, publicApiKey(mapApiKey(raw)));
  });

  // Lists carry only the masked form; the secret is sent for one key, on request.
  // A non-safe method keeps it behind the Origin and CSRF checks.
  app.post('/portal/v1/api-keys/:id/reveal', async (c) => {
    const session = requireSession(c);
    if (await store.hitRateLimit(`key-reveal:${session.user.id}`, 30, 60)) return failure(c, 429, 'RATE_LIMITED', 'Too many requests. Try again shortly.');
    const keyId = playgroundKeyIdSchema.parse(c.req.param('id'));
    const raw = asRecord(await authRequest(c, store, client, (token) => client.request(`keys/${keyId}`, {}, authOptions(token))));
    if (!matchesUpstreamId(raw.id, keyId) || !matchesUpstreamId(raw.user_id, session.user.id)
      || typeof raw.key !== 'string' || !raw.key.trim()) {
      return failure(c, 404, 'KEY_NOT_FOUND', 'The selected API key was not found.');
    }
    return success(c, { key: raw.key });
  });

  app.post('/portal/v1/api-keys', requireFeature(writeGates, 'keys'), async (c) => {
    const input = createApiKeySchema.parse(await c.req.json());
    const raw = await authWrite(c, store, client, (token) => client.request('keys', {
      method: 'POST', body: JSON.stringify(toCreateKeyBody(input)),
    }, authOptions(token)));
    analytics.recordAction(c, requireSession(c).user, 'api_key_created', '/api-keys');
    return success(c, isObjectWithKey(raw) ? publicApiKey(mapApiKey(raw), true) : { created: true }, 201);
  });

  app.patch('/portal/v1/api-keys/:id', requireFeature(writeGates, 'keys'), async (c) => {
    const input = updateApiKeySchema.parse(await c.req.json());
    const raw = await authWrite(c, store, client, (token) => client.request(`keys/${encodeURIComponent(c.req.param('id'))}`, {
      method: 'PUT', body: JSON.stringify(toUpdateKeyBody(input)),
    }, authOptions(token)));
    return success(c, isObjectWithKey(raw) ? publicApiKey(mapApiKey(raw)) : { updated: true });
  });

  app.delete('/portal/v1/api-keys/:id', requireFeature(writeGates, 'keys'), async (c) => {
    await authWrite(c, store, client, (token) => client.request(`keys/${encodeURIComponent(c.req.param('id'))}`, {
      method: 'DELETE',
    }, authOptions(token)));
    return success(c, { deleted: true });
  });

  app.get('/portal/v1/usage/summary', async (c) => {
    const fallback = defaultUsageDateRange();
    const range = usageSummaryQuerySchema.parse({
      startDate: c.req.query('startDate') || fallback.startDate,
      endDate: c.req.query('endDate') || fallback.endDate,
    });
    if (range.endDate > fallback.endDate) {
      throw new Sub2ApiError({ status: 400, code: 'INVALID_DATE_RANGE', message: 'Usage dates cannot be in the future.' });
    }
    const granularity = usageGranularity(range.startDate, range.endDate);
    const baseQuery = { start_date: range.startDate, end_date: range.endDate };
    const statsQuery = new URLSearchParams(baseQuery).toString();
    const modelsQuery = new URLSearchParams({ ...baseQuery, model_source: 'requested' }).toString();
    const snapshotQuery = new URLSearchParams({
      ...baseQuery,
      granularity,
      include_trend: 'true',
      include_model_stats: 'false',
      include_group_stats: 'true',
    }).toString();
    const [stats, models, snapshot] = await Promise.all([
      readAccount(c, `usage/stats?${statsQuery}`),
      readAccount(c, `usage/dashboard/models?${modelsQuery}`),
      readAccount(c, `usage/dashboard/snapshot-v2?${snapshotQuery}`),
    ]);
    return success(c, {
      range: { ...range, granularity, timezone: config.serverTimezone },
      stats: publicUsageRangeStats(mapUsageRangeStats(stats)),
      trend: mapUsageTrend(snapshot).map(publicUsageTrendPoint),
      models: mapUsageModels(models).map(publicUsageModel),
      groups: mapUsageGroups(snapshot).map(publicUsageGroup),
      endpoints: mapUsageEndpoints(stats).map(publicUsageEndpoint),
    });
  });

  app.get('/portal/v1/usage/events', async (c) => {
    const query = toUpstreamQuery(c, {
      page: 'page', pageSize: 'page_size', startDate: 'start_date', endDate: 'end_date', apiKeyId: 'api_key_id',
      model: 'model', groupId: 'group_id', requestType: 'request_type', stream: 'stream', billingType: 'billing_type',
      billingMode: 'billing_mode', sortBy: 'sort_by', sortOrder: 'sort_order',
    }, { page: '1', page_size: '20', sort_by: 'created_at', sort_order: 'desc' });
    const raw = await authRequest(c, store, client, (token) => client.request(`usage?${query}`, {}, authOptions(token)));
    return success(c, mapPaginated(raw, (value) => publicUsageEvent(mapUsageEvent(value))));
  });

  app.get('/portal/v1/usage/errors', async (c) => {
    const query = toUpstreamQuery(c, {
      page: 'page', pageSize: 'page_size', startDate: 'start_date', endDate: 'end_date', model: 'model',
      category: 'category', apiKeyId: 'api_key_id', statusCode: 'status_code', sortBy: 'sort_by', sortOrder: 'sort_order',
    }, { page: '1', page_size: '20', sort_by: 'created_at', sort_order: 'desc' });
    const raw = await authRequest(c, store, client, (token) => client.request(`usage/errors?${query}`, {}, authOptions(token)));
    return success(c, mapPaginated(raw, (value) => publicUsageError(mapUsageError(value))));
  });

  app.get('/portal/v1/usage/errors/:id', async (c) => {
    const raw = await authRequest(c, store, client, (token) => client.request(`usage/errors/${encodeURIComponent(c.req.param('id'))}`, {}, authOptions(token)));
    return success(c, publicUsageError(mapUsageError(raw)));
  });

  // The dashboard's Live traffic card. Every tab, dialog and pop-out of an account shares one
  // sub2api read per poll interval (config.liveTraffic), and a 429 from sub2api holds the last
  // figures instead of asking again.
  app.get('/portal/v1/live-traffic', async (c) => {
    if (!config.liveTraffic.enabled) return failure(c, 403, 'FEATURE_DISABLED', 'This action is not enabled yet.');
    const session = requireSession(c);
    if (await store.hitRateLimit(`live-traffic:${session.id}`, LIVE_TRAFFIC_READS_PER_MINUTE, 60)) return failure(c, 429, 'RATE_LIMITED', 'Too many requests. Try again shortly.');
    const page = (size: number, extra: Record<string, string> = {}) => new URLSearchParams({ page: '1', page_size: String(size), ...extra }).toString();
    const newestFirst = { sort_by: 'created_at', sort_order: 'desc' };
    const snapshot = await liveTraffic.read(session.user.id, {
      keys: async () => mapPaginated(await authRequest(c, store, client, token => client.request(`keys?${page(100, { status: 'active' })}`, {}, authOptions(token))), mapApiKey)
        .items.filter(key => key.currentConcurrency > 0).map(liveKey),
      requests: async () => mapPaginated(await authRequest(c, store, client, token => client.request(`usage?${page(config.liveTraffic.pageSize, newestFirst)}`, {}, authOptions(token))), mapUsageEvent)
        .items.map(liveRequest),
      errors: async () => {
        if (!(await getCapabilities(client, settingsCache, writeGates)).usageErrors) return null;
        try {
          return mapPaginated(await authRequest(c, store, client, token => client.request(`usage/errors?${page(config.liveTraffic.pageSize, newestFirst)}`, {}, authOptions(token))), mapUsageError)
            .items.map(liveError);
        } catch (error) {
          if (error instanceof Sub2ApiError && (error.status === 403 || error.status === 404)) return null;
          throw error;
        }
      },
    });
    return success(c, snapshot);
  });

  app.get('/portal/v1/channels/status', async (c) => {
    const raw = await readAccount(c, 'channel-monitors');
    const record = asRecord(raw);
    return success(c, arrayValue(record.items ?? raw).map((value) => publicChannel(mapChannel(value))));
  });

  app.get('/portal/v1/subscriptions', async (c) => {
    const capabilities = await getCapabilities(client, settingsCache, writeGates);
    if (!capabilities.subscriptions) return failure(c, 403, 'FEATURE_DISABLED', 'Subscriptions are not available.');
    const raw = await readAccount(c, 'subscriptions');
    const record = asRecord(raw);
    return success(c, arrayValue(record.items ?? raw).map((value) => publicSubscription(mapSubscription(value))));
  });

  app.get('/portal/v1/redemptions', async (c) => {
    const raw = await authRequest(c, store, client, (token) => client.request('redeem/history', {}, authOptions(token)));
    const record = asRecord(raw);
    return success(c, arrayValue(record.items ?? raw).map((value) => publicRedemption(mapRedemption(value))));
  });

  app.post('/portal/v1/redemptions', requireFeature(writeGates, 'redeem'), async (c) => {
    const session = requireSession(c);
    const input = redeemInputSchema.parse(await c.req.json());
    const raw = await authWrite(c, store, client, (token) => client.request('redeem', {
      method: 'POST', body: JSON.stringify({ code: input.code }),
    }, authOptions(token)));
    const result = mapRedeemResult(raw);
    await settleSessionUpdate(updateSessionAfterRedemption(store, session.id, result), session.id, 'redemption');
    analytics.recordAction(c, session.user, 'redemption', '/redeem');
    return success(c, publicRedeemResult(result));
  });

  app.get('/portal/v1/announcements', async (c) => {
    const unread = c.req.query('unreadOnly') === 'true' ? '?unread_only=1' : '';
    const raw = await readAccount(c, `announcements${unread}`);
    const record = asRecord(raw);
    return success(c, arrayValue(record.items ?? raw).map((item) => publicAnnouncement(mapAnnouncement(item))));
  });

  app.post('/portal/v1/announcements/:id/read', requireFeature(writeGates, 'announcements'), async (c) => {
    await authWrite(c, store, client, (token) => client.request(`announcements/${encodeURIComponent(c.req.param('id'))}/read`, {
      method: 'POST', body: JSON.stringify({}),
    }, authOptions(token)));
    return success(c, { read: true });
  });

  // The provider dashboard, behind the admin middleware above. Not installed when it is off.
  upstreams.install(app, {
    // `shared`: one count for every administrator (a limit per provider); otherwise each administrator has their own.
    rateLimit: (c, name, limit, windowSeconds, shared) => {
      const admin = requireSession(c).user.id;
      return store.hitRateLimit(shared ? `upstreams:${name}` : `upstreams:${name}:${admin}`, limit, windowSeconds);
    },
    adminRead: c => path => authRequest(c, store, client, token => client.request(path, { headers: { 'X-Admin-UI-Request': '1' } }, { ...authOptions(token), userUiRequest: false, maxResponseBytes: 16 * 1024 * 1024 })),
    // Your Sub2API's group check: one fixed POST that only reads (Sub2API asks the account's provider with its stored key and
    // stores nothing), so it needs no write switch. The body is built here from an integer id alone; a 401 is handled as every
    // read's (authRequest refreshes the session and sends it once more, the first never reached Sub2API's handler); no other retry.
    adminGroupCheck: c => async (accountId, options) => {
      const body = groupCheckBody(accountId);
      const timeoutMs = Math.min(GROUP_CHECK_TIMEOUT_MS, options?.timeoutMs ?? GROUP_CHECK_TIMEOUT_MS);
      return authRequest(c, store, client, token => client.request(GROUP_CHECK_PATH, {
        method: 'POST', body, headers: { 'X-Admin-UI-Request': '1' },
      }, { ...authOptions(token), userUiRequest: false, timeoutMs, maxResponseBytes: GROUP_CHECK_MAX_BYTES }));
    },
    // Stage 3: a change's requests to your Sub2API, reads included, with this administrator's session. Never retried, and
    // never refreshed after a 401: that comes back as OwnSessionExpired, which the change records before passing the 401 on.
    adminWrite: c => ({
      request: async (method, path, body, headers) => {
        try {
          return await authWrite(c, store, client, token => client.request(path, {
            method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { 'X-Admin-UI-Request': '1', ...headers },
          }, { ...authOptions(token), userUiRequest: false, timeoutMs: method === 'GET' ? 6_000 : 8_000, maxResponseBytes: 4 * 1024 * 1024 }));
        } catch (error) {
          if (error instanceof Sub2ApiError && error.status === 401) throw new OwnSessionExpired(error);
          throw error;
        }
      },
    }),
  });

  installSupportRoutes(app, {
    store: supportStore, realtime: supportRealtime,
    actor: c => { const user = requireSession(c).user; return { id: user.id, label: user.username || user.email, email: user.email, admin: user.role === 'admin' }; },
    sessionId: c => requireSession(c).id,
    rateLimit: c => store.hitRateLimit(`support:write:${requireSession(c).user.id}`, 30, 60),
    imageRateLimit: async c => {
      const id = requireSession(c).user.id;
      return await store.hitRateLimit(`support:image-minute:${id}`, 10, 60) || await store.hitRateLimit(`support:image-hour:${id}`, 60, 3600);
    },
    ticketLimit: {
      reached: async c => {
        const id = requireSession(c).user.id;
        return await store.peekRateLimit(`support:ticket-recent:${id}`, 15) || await store.peekRateLimit(`support:ticket-day:${id}`, 30);
      },
      spend: async c => {
        const id = requireSession(c).user.id;
        await store.hitRateLimit(`support:ticket-recent:${id}`, 15, 600);
        await store.hitRateLimit(`support:ticket-day:${id}`, 30, 86_400);
      },
    },
    imageBodyLimit: async c => await supportImageBodyLimit(c, async () => {}) || undefined,
    notificationRateLimit: c => store.hitRateLimit(`support:notifications:${requireSession(c).id}`, 120, 60),
    reactionRateLimit: c => store.hitRateLimit(`support:reaction:${requireSession(c).user.id}`, 60, 60),
    customer: userId => { const user = analytics.supportCustomer(userId); return user ? { id: user.id, label: user.username || user.email, email: user.email, admin: false } : undefined; },
    validationIntervalMs: options.supportValidationIntervalMs,
    validate: async (c, admin) => {
      const original = requireSession(c);
      const current = await store.get(original.id);
      if (!current || current.user.id !== original.user.id || current.user.status !== 'active') return false;
      if (!admin) return true;
      if (current.user.role !== 'admin') return false;
      c.set('session', current);
      try {
        const profile = asRecord(await readAccount(c, 'user/profile', 'admin'));
        return String(profile.id) === current.user.id && profile.role === 'admin' && profile.status === 'active';
      } catch { return false; }
    },
  });

  const playground = installPlaygroundRoutes(app, {
    chatRateLimit: c => store.hitRateLimit(`playground:chat:${requireSession(c).user.id}`, 20, 60),
    conversationLimits: {
      create: c => store.hitRateLimit(`playground:chat-create:${requireSession(c).user.id}`, 30, 60),
      import: c => store.hitRateLimit(`playground:chat-import:${requireSession(c).user.id}`, 10, 600),
    },
    accountRequest: (c, path) => authRequest(c, store, client, token => client.request(path, {}, authOptions(token))),
    getUserId: c => requireSession(c).user.id,
    getOwner: c => { const user = requireSession(c).user; return { id: user.id, label: user.email || user.username }; },
    history: conversations,
    client: playgroundGateway,
    catalogStore,
    settings: playgroundSettings,
    modelPricesEnabled: async () => (await getCapabilities(client, settingsCache, writeGates)).modelPlaza,
  });

  app.notFound((c) => failure(c, 404, 'NOT_FOUND', 'The requested portal endpoint does not exist.'));

  app.onError((error, c) => {
    const requestId = c.get('requestId') || randomUUID();
    if (error instanceof CatalogError) return failure(c, error.status, 'CATALOG_ERROR', error.message);
    if (error instanceof SupportError) return failure(c, normalizeStatus(error.status), error.code, error.message);
    if (error instanceof ConversationError) return failure(c, error.status, error.code, error.message);
    if (error instanceof PlaygroundSettingsError) return failure(c, error.status, error.code, error.message);
    if (error instanceof WebsiteSettingsError) return failure(c, error.status, error.code, error.message);
    if (error instanceof PlaygroundIntroductionError) return failure(c, 503, 'PLAYGROUND_INTRODUCTION_UNAVAILABLE', error.message);
    if (error instanceof PlaygroundGatewayError) {
      if (error.status >= 500) logger.error({ requestId, upstreamStatus: error.upstreamStatus, failure: error.failure, path: routePath(c) }, 'Playground model request failed');
      return failure(c, normalizeStatus(error.status), error.code, error.message);
    }
    // The provider dashboard's own errors, with their plain-data details (who holds the lock, what Undo would overwrite, …).
    if (error instanceof UpstreamsError) return failure(c, error.status, error.code, error.message, error.details);
    // A change's 401 from your own Sub2API, recorded by the change first: answered as any session end is.
    if (error instanceof OwnSessionExpired && error.original instanceof Sub2ApiError) {
      return failure(c, 401, toPublicErrorCode(error.original.code, 401), toPublicUpstreamMessage(error.original.message, 401));
    }
    if (error instanceof Sub2ApiError) {
      const status = normalizeStatus(error.status);
      if (status >= 500) logger.error({ err: error, requestId, upstreamStatus: error.status }, 'Upstream request failed');
      return failure(c, status, toPublicErrorCode(error.code, status), toPublicUpstreamMessage(error.message, status));
    }
    if (error && typeof error === 'object' && 'issues' in error) {
      return failure(c, 400, 'VALIDATION_ERROR', 'Check the highlighted fields and try again.');
    }
    // A body that is not valid JSON is the caller's mistake, not a portal failure.
    if (error instanceof SyntaxError && !SAFE_METHODS.has(c.req.method)) {
      logger.debug({ requestId, path: routePath(c) }, 'Rejected an unreadable request body');
      return failure(c, 400, 'VALIDATION_ERROR', 'Check the highlighted fields and try again.');
    }
    logger.error({ err: error, requestId }, 'Unhandled portal error');
    return failure(c, 500, 'INTERNAL_ERROR', 'The portal could not complete the request.');
  });

  return { app, store, analytics, catalogStore, vision, playground, playgroundSettings, websiteSettings, playgroundIntroduction, conversations, authFlows, supportStore, supportRealtime, upstreams };
}

function isProviderExtensionPath(path: string) {
  if (path === `${PROVIDER_RELAY_PREFIX}poll` || path === `${PROVIDER_RELAY_PREFIX}result`) return true;
  return path.startsWith(PROVIDER_CONNECT_CAPTURE_PREFIX) && /^[^/]+$/.test(path.slice(PROVIDER_CONNECT_CAPTURE_PREFIX.length));
}

function isPublicPortalPath(path: string, method: string) {
  // Only the three extension endpoints use a ticket or pairing instead of a portal session.
  if ((method === 'POST' || method === 'OPTIONS') && isProviderExtensionPath(path)) return true;
  return path.startsWith('/portal/v1/auth/')
    || path === '/portal/v1/config'
    || path === '/portal/v1/capabilities'
    || path === '/portal/v1/public-session';
}

function isPublicSiteOrigin(origin: string | undefined) {
  return Boolean(origin && config.publicSiteOrigins.includes(origin));
}

// The public site only needs to claim a sound, never the admin console's general CSRF token.
function adminSoundClaimToken(session: PortalSession) {
  return createHmac('sha256', session.csrfToken).update('support:notification-claims').digest('base64url');
}

function publicSupportNotifications(session: PortalSession) {
  if (session.user.status !== 'active') return null;
  if (session.user.role === 'admin') return { admin: true, csrfToken: adminSoundClaimToken(session) };
  return session.user.role === 'user' ? { csrfToken: session.csrfToken } : null;
}

function isSupportNotificationRequest(path: string, method: string) {
  return ((path === '/portal/v1/support/events' || path === ADMIN_SUPPORT_NOTIFICATION_EVENTS) && method === 'GET')
    || (path === '/portal/v1/support/welcome' && method === 'POST')
    || (path === '/portal/v1/support/notification-preferences' && (method === 'GET' || method === 'PATCH'))
    || (path === '/portal/v1/support/notification-claims' && method === 'POST');
}

function applySupportNotificationCors(c: Context<{ Variables: Variables }>): Response | undefined {
  const origin = c.req.header('origin');
  if (origin && origin !== config.portalOrigin && !isPublicSiteOrigin(origin)) return failure(c, 403, 'ORIGIN_INVALID', 'The request origin is not allowed.');
  if (isPublicSiteOrigin(origin)) {
    c.header('Access-Control-Allow-Origin', origin!);
    c.header('Access-Control-Allow-Credentials', 'true');
    c.header('Vary', 'Origin');
  }
  return undefined;
}

function supportNotificationPreflight(c: Context<{ Variables: Variables }>) {
  const denied = applySupportNotificationCors(c);
  if (denied) return denied;
  const methods = c.req.path.endsWith('/notification-preferences') ? 'GET, PATCH, OPTIONS'
    : c.req.path.endsWith('/events') ? 'GET, OPTIONS' : 'POST, OPTIONS';
  c.header('Access-Control-Allow-Methods', methods);
  c.header('Access-Control-Allow-Headers', methods === 'GET, OPTIONS' ? 'Accept' : 'Accept, Content-Type, X-CSRF-Token');
  c.header('Access-Control-Max-Age', '600');
  return c.body(null, 204);
}

function applyCredentialedPublicCors(c: Context<{ Variables: Variables }>, allowConsoleOrigin = false): Response | undefined {
  const origin = c.req.header('origin');
  if (origin && !isPublicSiteOrigin(origin) && !(allowConsoleOrigin && origin === config.portalOrigin)) return failure(c, 403, 'ORIGIN_INVALID', 'The request origin is not allowed.');
  if (origin) {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Access-Control-Allow-Credentials', 'true');
    c.header('Vary', 'Origin');
  }
  return undefined;
}

function publicCorsPreflight(c: Context<{ Variables: Variables }>, allowConsoleOrigin = false) {
  const denied = applyCredentialedPublicCors(c, allowConsoleOrigin);
  if (denied) return denied;
  c.header('Access-Control-Allow-Methods', 'GET, OPTIONS');
  c.header('Access-Control-Allow-Headers', 'Accept');
  c.header('Access-Control-Max-Age', '600');
  return c.body(null, 204);
}

function applyLogoutCorsHeaders(c: Context) {
  const origin = c.req.header('origin');
  if (isPublicSiteOrigin(origin)) {
    c.header('Access-Control-Allow-Origin', origin!);
    c.header('Access-Control-Allow-Credentials', 'true');
    c.header('Vary', 'Origin');
  }
}

function logoutCorsPreflight(c: Context<{ Variables: Variables }>) {
  const origin = c.req.header('origin');
  if (!origin || (origin !== config.portalOrigin && !isPublicSiteOrigin(origin))) {
    return failure(c, 403, 'ORIGIN_INVALID', 'The request origin is not allowed.');
  }
  applyLogoutCorsHeaders(c);
  c.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
  c.header('Access-Control-Allow-Headers', 'Accept, Content-Type');
  c.header('Access-Control-Max-Age', '600');
  return c.body(null, 204);
}

async function getPublicSettings(client: AccountServiceClient, settingsCache: SettingsCache): Promise<Record<string, unknown>> {
  if (settingsCache.value && settingsCache.expiresAt > Date.now()) return settingsCache.value;
  if (settingsCache.pending) return settingsCache.pending;
  const pending = client.publicSettings().then((settings) => {
    settingsCache.value = settings;
    settingsCache.expiresAt = Date.now() + 60_000;
    return settings;
  });
  settingsCache.pending = pending;
  try {
    return await pending;
  } finally {
    if (settingsCache.pending === pending) settingsCache.pending = undefined;
  }
}

async function getCapabilities(
  client: AccountServiceClient,
  settingsCache: SettingsCache,
  writeGates: WriteGates,
): Promise<CapabilityMap> {
  try {
    return readCapabilities(await getPublicSettings(client, settingsCache), writeGates);
  } catch (error) {
    const cached = cachedCapabilities(settingsCache, writeGates);
    if (cached) {
      logger.warn({ err: error }, 'Using cached capabilities while public settings are unavailable');
      return cached;
    }
    throw error;
  }
}

function cachedCapabilities(settingsCache: SettingsCache, writeGates: WriteGates) {
  return settingsCache.value ? readCapabilities(settingsCache.value, writeGates) : undefined;
}

// Only an active administrator learns whether the provider dashboard is on.
function upstreamsFlag(user: Pick<PortalUser, 'role' | 'status'>, enabled: boolean): { upstreamsEnabled?: boolean } {
  return user.role === 'admin' && user.status === 'active' ? { upstreamsEnabled: enabled } : {};
}

async function establishSession(
  c: Context<{ Variables: Variables }>,
  store: SessionStore,
  client: AccountServiceClient,
  settingsCache: SettingsCache,
  writeGates: WriteGates,
  defaultCapabilities: CapabilityMap,
  result: Extract<LoginResult, { requires2fa: false }>,
  playgroundEnabled: boolean,
  upstreamsEnabled: boolean,
  afterSave?: (session: PortalSession) => Promise<void>,
) {
  const capabilities = cachedCapabilities(settingsCache, writeGates) ?? defaultCapabilities;
  const session = createSession({ user: result.user, capabilities, tokens: result.tokens });
  await store.set(session);
  await afterSave?.(session);
  setSessionCookie(c, session.id);
  refreshSessionCapabilities(store, client, settingsCache, writeGates, session.id, capabilities);
  return success(c, {
    requires2fa: false as const,
    playgroundEnabled,
    ...upstreamsFlag(session.user, upstreamsEnabled),
    user: publicUser(session.user),
    csrfToken: session.csrfToken,
    capabilities: publicCapabilities(session.capabilities),
  });
}

async function loadSession(c: Context<{ Variables: Variables }>, store: SessionStore): Promise<PortalSession | null> {
  const id = getCookie(c, config.sessionCookieName);
  if (!id) return null;
  const session = await store.get(id);
  if (!session) clearSessionCookie(c);
  return session;
}

function requireSession(c: Context<{ Variables: Variables }>): PortalSession {
  const session = c.get('session');
  if (!session) throw new Sub2ApiError({ status: 401, code: 'AUTH_REQUIRED', message: 'Sign in to continue.' });
  return session;
}

async function authRequest<T>(
  c: Context<{ Variables: Variables }>,
  store: SessionStore,
  client: AccountServiceClient,
  request: (accessToken: string) => Promise<T>,
): Promise<T> {
  const current = requireSession(c);
  let active = current.tokens.expiresAt <= Date.now() + 30_000
    ? await refreshSession(c, store, client, current.id)
    : current;
  try {
    return await request(active.tokens.accessToken);
  } catch (error) {
    if (!(error instanceof Sub2ApiError) || error.status !== 401) throw error;
    active = await refreshSession(c, store, client, current.id, active.tokens.accessToken);
    return request(active.tokens.accessToken);
  }
}

async function authWrite<T>(
  c: Context<{ Variables: Variables }>,
  store: SessionStore,
  client: AccountServiceClient,
  request: (accessToken: string) => Promise<T>,
): Promise<T> {
  const current = requireSession(c);
  const active = current.tokens.expiresAt <= Date.now() + 30_000
    ? await refreshSession(c, store, client, current.id)
    : current;
  return request(active.tokens.accessToken);
}

async function refreshSession(
  c: Context,
  store: SessionStore,
  client: AccountServiceClient,
  id: string,
  rejectedAccessToken?: string,
): Promise<PortalSession> {
  return store.withLock(id, async () => {
    const latest = await store.get(id);
    if (!latest) {
      clearSessionCookie(c);
      throw sessionExpiredError();
    }
    if (rejectedAccessToken && latest.tokens.accessToken !== rejectedAccessToken) return latest;
    if (!rejectedAccessToken && latest.tokens.expiresAt > Date.now() + 30_000) return latest;
    try {
      latest.tokens = await client.refresh(latest.tokens.refreshToken);
      touchSession(latest);
      await store.set(latest);
      if (!await store.get(id)) {
        await revokeRefreshToken(client, id, latest.tokens.refreshToken);
        clearSessionCookie(c);
        throw sessionExpiredError();
      }
      return latest;
    } catch (error) {
      if (isDefinitiveAuthFailure(error)) {
        try {
          await store.delete(id);
        } catch (deleteError) {
          logger.warn({ err: deleteError, sessionId: id.slice(0, 8) }, 'Could not remove an invalid session after refresh failure');
        }
        clearSessionCookie(c);
        throw sessionExpiredError();
      }
      throw error;
    }
  });
}

function sessionProfile(raw: unknown, session: PortalSession): PortalUser {
  const user = mapAuthUser(asRecord(raw));
  if (user.id !== session.user.id) throw invalidAuthResponse();
  return user;
}

/** Reading an unchanged profile does not need a locked rewrite of the whole session. */
function profileNeedsSaving(session: PortalSession, user: PortalUser): boolean {
  return Date.now() - session.updatedAt >= SESSION_REFRESH_MS || JSON.stringify(session.user) !== JSON.stringify(user);
}

async function updateSessionUser(store: SessionStore, id: string, user: PortalUser, expectedRevision?: number): Promise<void> {
  await store.withLock(id, async () => {
    const current = await store.get(id);
    if (!current) return;
    if (expectedRevision !== undefined && current.revision !== expectedRevision) return;
    if (!user.id || user.id !== current.user.id) throw invalidAuthResponse();
    current.user = user;
    touchSession(current);
    await store.set(current);
  });
}

async function updateSessionCapabilities(store: SessionStore, id: string, capabilities: CapabilityMap): Promise<void> {
  await store.withLock(id, async () => {
    const current = await store.get(id);
    if (!current) return;
    current.capabilities = capabilities;
    touchSession(current);
    await store.set(current);
  });
}

async function updateSessionAfterRedemption(store: SessionStore, id: string, result: RedeemResult): Promise<void> {
  if (result.newBalance === undefined && result.newConcurrency === undefined) return;
  await store.withLock(id, async () => {
    const current = await store.get(id);
    if (!current) return;
    if (result.newBalance !== undefined && result.newBalance !== null) current.user.balance = result.newBalance;
    if (result.newConcurrency !== undefined) current.user.concurrency = result.newConcurrency;
    touchSession(current);
    await store.set(current);
  });
}

async function revokeRefreshToken(client: AccountServiceClient, id: string, refreshToken: string): Promise<void> {
  try {
    await client.logout(refreshToken);
  } catch (error) {
    logger.warn({ err: error, sessionId: id.slice(0, 8) }, 'Account token revocation failed during sign out');
  }
}

async function settleSessionUpdate(update: Promise<void>, id: string, kind: string): Promise<void> {
  try {
    await update;
  } catch (error) {
    logger.warn({ err: error, sessionId: id.slice(0, 8), update: kind }, 'Session cache update failed');
  }
}

function capabilityMapsEqual(left: CapabilityMap, right: CapabilityMap): boolean {
  return (Object.keys(left) as Array<keyof CapabilityMap>).every((key) => left[key] === right[key]);
}

function touchSession(session: PortalSession): void {
  session.revision += 1;
  session.updatedAt = Date.now();
}

function applyWriteGates(capabilities: CapabilityMap, writeGates: WriteGates): CapabilityMap {
  return {
    ...capabilities,
    keyWrites: writeGates.keys,
    profileWrites: writeGates.profile,
    redeemWrites: writeGates.redeem,
    announcementWrites: writeGates.announcements,
  };
}

function isDefinitiveAuthFailure(error: unknown): boolean {
  return error instanceof Sub2ApiError && [400, 401, 403].includes(error.status);
}

function sessionExpiredError(): Sub2ApiError {
  return new Sub2ApiError({ status: 401, code: 'SESSION_EXPIRED', message: 'Your session has expired. Sign in again.' });
}

function refreshSessionCapabilities(
  store: SessionStore,
  client: AccountServiceClient,
  settingsCache: SettingsCache,
  writeGates: WriteGates,
  id: string,
  current: CapabilityMap,
): void {
  void getCapabilities(client, settingsCache, writeGates)
    .then((capabilities) => {
      if (!capabilityMapsEqual(capabilities, current)) {
        void settleSessionUpdate(updateSessionCapabilities(store, id, capabilities), id, 'capabilities');
      }
    })
    .catch((error) => {
      logger.warn({ err: error, sessionId: id.slice(0, 8) }, 'Could not refresh account capabilities');
    });
}

const requireOrigin: MiddlewareHandler<{ Variables: Variables }> = async (c, next) => {
  const origin = c.req.header('origin');
  if (!origin || origin !== config.portalOrigin) {
    return failure(c, 403, 'ORIGIN_INVALID', 'The request origin is not allowed.');
  }
  await next();
};

const requireLogoutOrigin: MiddlewareHandler<{ Variables: Variables }> = async (c, next) => {
  const origin = c.req.header('origin');
  if (!origin || (origin !== config.portalOrigin && !isPublicSiteOrigin(origin))) {
    return failure(c, 403, 'ORIGIN_INVALID', 'The request origin is not allowed.');
  }
  await next();
};

function requireFeature(writeGates: WriteGates, feature: keyof WriteGates): MiddlewareHandler<{ Variables: Variables }> {
  return async (c, next) => {
    const enabled = writeGates[feature];
    if (!enabled) return failure(c, 403, 'FEATURE_DISABLED', 'This action is not enabled yet.');
    await next();
  };
}

function loginRateLimit(store: SessionStore): MiddlewareHandler<{ Variables: Variables }> {
  return async (c, next) => {
    const key = clientAddress(c) || 'local';
    if (await store.hitRateLimit(key, 10, 60)) return failure(c, 429, 'RATE_LIMITED', 'Too many sign-in attempts. Try again shortly.');
    await next();
  };
}

function setSessionCookie(c: Context, id: string) {
  setCookie(c, config.sessionCookieName, id, {
    httpOnly: true,
    secure: config.production,
    sameSite: 'Lax',
    path: '/',
    maxAge: config.sessionTtlSeconds,
  });
}

function clearSessionCookie(c: Context) {
  deleteCookie(c, config.sessionCookieName, {
    secure: config.production,
    sameSite: 'Lax',
    path: '/',
  });
}

function authOptions(accessToken: string) {
  return {
    accessToken,
    timezone: config.serverTimezone,
    language: 'en',
    userUiRequest: true,
  };
}

function toUpstreamQuery(
  c: Context,
  fields: Record<string, string>,
  defaults: Record<string, string> = {},
): string {
  const params = new URLSearchParams(defaults);
  for (const [portalName, upstreamName] of Object.entries(fields)) {
    const value = c.req.query(portalName);
    if (value !== undefined && value !== '') params.set(upstreamName, value);
  }
  return params.toString();
}

function defaultUsageDateRange() {
  const endDate = analyticsDay(Date.now(), config.serverTimezone);
  const [year = 0, month = 0, day = 0] = endDate.split('-').map(Number);
  const previous = new Date(Date.UTC(year, month - 1, day - 1));
  return {
    startDate: previous.toISOString().slice(0, 10),
    endDate,
  };
}

function usageGranularity(startDate: string, endDate: string): 'hour' | 'day' {
  const difference = Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`);
  return difference <= 86_400_000 ? 'hour' : 'day';
}

function isObjectWithKey(value: unknown): boolean {
  return Boolean(asRecord(value).key);
}

// Only compare exact string IDs or losslessly represented numeric IDs.
function matchesUpstreamId(value: unknown, expected: string): boolean {
  if (typeof value === 'string') return value.length > 0 && value === expected;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && String(value) === expected;
}

function success<T>(c: Context<{ Variables: Variables }>, data: T, status = 200) {
  return c.json({ ok: true as const, data, requestId: c.get('requestId') }, status as 200);
}

function failure(
  c: Context<{ Variables: Variables }>,
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
) {
  return c.json({
    ok: false as const,
    error: { code, message, ...(details ? { details } : {}) },
    requestId: c.get('requestId') || randomUUID(),
  }, status as 400);
}

function normalizeStatus(status: number): 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 502 | 503 | 504 {
  if ([400, 401, 403, 404, 409, 422, 429, 500, 502, 503, 504].includes(status)) {
    return status as ReturnType<typeof normalizeStatus>;
  }
  return status >= 500 ? 502 : 400;
}
