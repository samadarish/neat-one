import type { Context, Hono } from 'hono';
import {
  PROVIDER_CONNECT_CAPTURE_PREFIX, PROVIDER_CONNECT_EXTENSION_ID, PROVIDER_CONNECT_MAX_BODY_BYTES,
  PROVIDER_RELAY_MAX_REPLY_BYTES, PROVIDER_RELAY_PAIRING_HEADERS, PROVIDER_RELAY_PREFIX, relayPollInputSchema, relayResultInputSchema,
  accountGroupInputSchema, accountKeyInputSchema, applyChangeInputSchema, changeRequestSchema, checkChangeInputSchema, connectCaptureInputSchema,
  modelTestApplyInputSchema, modelTestPlanInputSchema, probeApplyInputSchema, probePlanInputSchema, retryChangeInputSchema, routeDraftInputSchema, routeTestInputSchema, routingInputSchema,
  settingsInputSchema, speedTestPlanInputSchema, testFormatInputSchema, undoChangeInputSchema, upstreamInputSchema, type UpstreamsMeta,
} from '@kineticrouter/portal-contract/upstreams';
import { catalogModels, originOf } from '@kineticrouter/upstream-client';
import { clientAddress } from '../client-ip.js';
import { CaptureLimiter, type ConnectService } from './connect.js';
import { UpstreamsError, changeErrors, toUpstreamsError } from './errors.js';
import type { ChangeScope, ChangeService } from './changes.js';
import type { RunWires } from './executor.js';
import type { OwnService } from './own.js';
import type { AdminGroupCheck, AdminRead } from './own-gateway.js';
import type { UpstreamService } from './service.js';
import { overviewErrors, overviewHealth, overviewMargins, overviewOwn, overviewVerdicts, upstreamsSummary } from './summary.js';

/**
 * True when this administrator has used up `limit` calls of `name` within the
 * window. `shared`: counted for every administrator together (a limit per
 * provider, whoever calls), not for this one alone.
 */
export type UpstreamRateLimit = (c: Context, name: string, limit: number, windowSeconds: number, shared?: boolean) => Promise<boolean>;

export type UpstreamRoutesOptions = {
  service: UpstreamService;
  own: OwnService;
  /** Loads the sample data on first use. Every route waits for it before it answers. */
  ready(): Promise<void>;
  meta(): UpstreamsMeta;
  rateLimit: UpstreamRateLimit;
  /** Reads your Sub2API as the administrator making this request (own-gateway.ts `AdminRead`). */
  adminRead(c: Context): AdminRead;
  /**
   * Your Sub2API's group check as the administrator making this request
   * (own-gateway.ts `AdminGroupCheck`). A read, not a change: it needs no
   * write switch. Left out: no account is checked.
   */
  groupCheck?(c: Context): AdminGroupCheck;
  /** Connect: tickets and the public capture route (connect.ts). */
  connect: ConnectService;
  /** The capture route's own limit per caller address. */
  captureLimit: CaptureLimiter;
  /** The relay routes' own limit per caller address (polls and results together). Left out: 3,000 in 10 minutes. */
  relayLimit?: CaptureLimiter;
  /** Changes: preview, apply, the log, check, retry, undo, price and speed tests (changes.ts). */
  changes: ChangeService;
  /** The wires of one request: your Sub2API with this administrator's session, and the panels. */
  wires(c: Context): RunWires;
};

/** Calls per administrator and window (seconds). The chooser plans again on every click, so planning is generous. */
const LIMITS = {
  'create': [20, 60],
  'test-connection': [5, 60],
  // The same, per provider (or panel address, before it is saved), whoever tests it.
  'test-connection-provider': [5, 60],
  // Speed tests of a provider's addresses (free, one at a time per provider or panel address): a count as well.
  'route-test': [20, 60],
  // Saves that change only the dashboard's own data. Generous: a form is saved a few times a minute at most.
  'edit': [30, 60],
  'settings': [30, 60],
  'routing': [60, 60],
  'sync': [30, 60],
  'sync-all': [3, 60],
  'plan': [240, 60],
  'own-refresh': [6, 60],
  'connect': [12, 600],
  // Which key an account uses: the dashboard's own data only, so allowed in live mode with changes off.
  'account-key': [60, 60],
  // Changes (design 11) are made one at a time, so a few a minute is plenty.
  'change-apply': [10, 60],
  'change-check': [20, 60],
  'change-retry': [10, 60],
  'change-undo': [10, 60],
  'test-run': [5, 60],
  'delete': [10, 60],
  'made-check': [20, 60],
} as const satisfies Record<string, readonly [number, number]>;

/** The extension's own origin: the only one the capture route answers across origins. */
const EXTENSION_ORIGIN = `chrome-extension://${PROVIDER_CONNECT_EXTENSION_ID}`;

// The extension sends credential-free JSON POSTs. Origin checks supplement, never replace,
// the single-use ticket or the pairing check. CORS response headers alone don't gate POSTs.
function checkExtensionRequest(c: Context) {
  if (c.req.header('origin') !== EXTENSION_ORIGIN) throw new UpstreamsError(403, 'ORIGIN_INVALID', 'Use the kineticRouter Connect extension.');
  if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new UpstreamsError(400, 'VALIDATION_ERROR', 'Expected a JSON request.');
  }
}

// Measure the actual UTF-8 bytes, including when the HTTP adapter has buffered the request.
// Large relay results also require a declared size and are read only after verifying the pairing.
const invalidExtension = () => new UpstreamsError(400, 'VALIDATION_ERROR', 'Invalid extension request.');
const extensionTooLarge = () => new UpstreamsError(413, 'PAYLOAD_TOO_LARGE', 'The extension request is too large.');
function extensionLength(c: Context, maxBytes: number): number | undefined {
  const length = c.req.header('content-length');
  if (length === undefined) return undefined;
  if (!/^\d+$/.test(length)) throw invalidExtension();
  if (Number(length) > maxBytes) throw extensionTooLarge();
  return Number(length);
}

async function extensionJson(c: Context, maxBytes: number, length = extensionLength(c, maxBytes)): Promise<unknown> {
  const deadline = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(20_000)]);
  if (deadline.aborted) throw invalidExtension();
  const reader = c.req.raw.body?.getReader();
  if (!reader) throw invalidExtension();
  let size = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  const cancel = () => { void reader.cancel().catch(() => {}); };
  deadline.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      const chunk = await reader.read();
      if (deadline.aborted) throw invalidExtension();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw extensionTooLarge();
      if (length !== undefined && size > length) throw invalidExtension();
      text += decoder.decode(chunk.value, { stream: true });
    }
    if (length !== undefined && size !== length) throw invalidExtension();
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch (error) {
    cancel();
    throw error instanceof UpstreamsError ? error : invalidExtension();
  } finally {
    deadline.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Why live mode refuses a change (403 UPSTREAM_WRITES_OFF). The console shows the same reason beside each control it switches off. */
export const WRITES_OFF_MESSAGE = 'Changes are switched off on this server: the dashboard only reads for now. Make this change on your Sub2API or the provider’s panel.';

/**
 * The provider dashboard's API: `{ ok, data, requestId }` envelopes under
 * /portal/v1/admin/upstreams. Installed after the BFF's `/portal/v1/admin/*`
 * middleware, so every route has a verified administrator, and every write a
 * checked Origin and CSRF token.
 */
export function installUpstreamRoutes(app: Hono<any>, options: UpstreamRoutesOptions) {
  const { service } = options;
  const base = '/portal/v1/admin/upstreams';
  /** Speed tests of addresses typed into the provider form, by panel address: one at a time each. */
  const draftTests = new Set<string>();
  /** Your Sub2API, read (and its group checks made) with this request's administrator session when it needs reading. */
  const own = (c: Context) => options.own.withReader(options.adminRead(c), options.groupCheck?.(c));

  const success = (c: Context, data: unknown, status: 200 | 201 = 200) => c.json({ ok: true as const, data, requestId: c.get('requestId') }, status);
  const handle = (handler: (c: Context) => Response | Promise<Response>) => async (c: Context) => {
    try {
      await options.ready();
      return await handler(c);
    } catch (error) {
      throw toUpstreamsError(error, !SAFE_METHODS.has(c.req.method));
    } finally {
      if (!SAFE_METHODS.has(c.req.method)) options.own.invalidateReportRead();
    }
  };
  const limit = async (c: Context, name: keyof typeof LIMITS) => {
    const [count, windowSeconds] = LIMITS[name];
    if (await options.rateLimit(c, name, count, windowSeconds)) throw new UpstreamsError(429, 'RATE_LIMITED', 'Too many requests. Try again shortly.');
  };
  /** A limit on one provider (by id, or by panel address before it is saved) for every administrator together. */
  const limitProvider = async (c: Context, name: keyof typeof LIMITS, provider: string) => {
    const [count, windowSeconds] = LIMITS[name];
    if (await options.rateLimit(c, `${name}:${provider}`, count, windowSeconds, true)) throw new UpstreamsError(429, 'RATE_LIMITED', 'This provider was tested many times just now. Try again shortly.');
  };
  /**
   * Live mode refuses everything that would change your Sub2API or spend on a
   * provider unless ENABLE_UPSTREAM_WRITES is on. It is checked before the
   * body is read, so nothing else runs. Demo mode simulates it all. Previews
   * (plans), Check again and the log are reads and stay allowed.
   */
  const writesOff = () => {
    const meta = options.meta();
    if (meta.mode === 'live' && !meta.writes) throw new UpstreamsError(403, 'UPSTREAM_WRITES_OFF', WRITES_OFF_MESSAGE);
  };
  /** Who makes a change, and the wires of their request (changes.ts). */
  const scopeOf = (c: Context): ChangeScope => {
    const user = (c.get('session') as { user?: { username?: unknown; email?: unknown } } | undefined)?.user;
    const name = typeof user?.username === 'string' && user.username ? user.username : typeof user?.email === 'string' && user.email ? user.email : 'an administrator';
    return { adminId: adminOf(c), adminName: name, own: own(c), wires: () => options.wires(c) };
  };
  /** A body read as JSON, or undefined when there is none (an empty POST). */
  const bodyOf = async (c: Context): Promise<unknown> => {
    const text = await c.req.text();
    return text.trim() ? JSON.parse(text) as unknown : undefined;
  };
  /** The administrator making this request, as the admin middleware verified them. */
  const adminOf = (c: Context): string => {
    const id = (c.get('session') as { user?: { id?: unknown } } | undefined)?.user?.id;
    if (typeof id !== 'string' || !id) throw new UpstreamsError(403, 'ADMIN_REQUIRED', 'Administrator access is required.');
    return id;
  };

  // ------------------------------------------------------------ Connect's capture (public)
  // Outside the session middleware (app.ts isPublicPortalPath): the ticket's secret is the only authority, and a session
  // cookie sent along is never read. Its own limit per caller address and a 16 KiB body limit. The extension posts from
  // its own origin, which alone gets CORS answers; nothing is allowed with credentials.
  const capturePath = `${PROVIDER_CONNECT_CAPTURE_PREFIX}:ticketId`;
  const allowExtension = (c: Context) => {
    c.header('Vary', 'Origin');
    if (c.req.header('origin') === EXTENSION_ORIGIN) c.header('Access-Control-Allow-Origin', EXTENSION_ORIGIN);
  };
  const captureFailure = (c: Context, error: UpstreamsError) => {
    allowExtension(c);
    return c.json({ ok: false as const, error: { code: error.code, message: error.message }, requestId: c.get('requestId') }, error.status);
  };
  app.options(capturePath, c => {
    if (c.req.header('origin') !== EXTENSION_ORIGIN) return c.body(null, 403);
    allowExtension(c);
    c.header('Access-Control-Allow-Methods', 'POST');
    c.header('Access-Control-Allow-Headers', 'Content-Type');
    c.header('Access-Control-Max-Age', '600');
    return c.body(null, 204);
  });
  app.post(capturePath, async c => {
    try {
      checkExtensionRequest(c);
      if (options.captureLimit.hit(clientAddress(c) || 'local')) throw new UpstreamsError(429, 'RATE_LIMITED', 'Too many tries. Wait a few minutes, then press Connect again.');
      const body = await extensionJson(c, PROVIDER_CONNECT_MAX_BODY_BYTES);
      const parsed = connectCaptureInputSchema.safeParse(body);
      // Only the first issue's own words: they never repeat what was sent.
      if (!parsed.success) throw new UpstreamsError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message || 'What was sent could not be read as a sign-in.');
      const result = await options.connect.capture(c.req.param('ticketId')!, parsed.data);
      allowExtension(c);
      return success(c, result);
    } catch (error) {
      return captureFailure(c, error instanceof UpstreamsError ? error : new UpstreamsError(502, 'CONNECT_FAILED', 'The sign-in could not be taken over. Press Connect in the dashboard to start again.'));
    }
  });

  // ------------------------------------------------------------ BrowserRelay (public)
  // A sign-in kept in the owner's Chrome (relay.ts): the extension checks in (poll, waiting up to 20 s for work) and posts
  // each panel reply back (result). Like the capture route: outside the session middleware, the pairing secret is the
  // only authority, a session cookie sent along is never read, and only the extension's own origin gets CORS answers.
  // A result names its pairing in headers, checked before its body (a panel reply, up to 8 MiB) is read; app.ts leaves
  // that one route out of the 128 KiB limit for this.
  // Bound the combined size of JSON replies while decoding and rechecking credentials.
  // The encoded body may contain escaped JSON. Charge small requests at least 32 KiB.
  const maxResultBytes = PROVIDER_RELAY_MAX_REPLY_BYTES * 2 + 64 * 1024;
  const resultBudget = 2 * maxResultBytes;
  let resultBytes = 0;
  const relayLimit = options.relayLimit ?? new CaptureLimiter(3_000, 10 * 60_000);
  const relayPath = (name: 'poll' | 'result') => `${PROVIDER_RELAY_PREFIX}${name}`;
  const relayLimited = (c: Context) => {
    if (relayLimit.hit(clientAddress(c) || 'local')) throw new UpstreamsError(429, 'RATE_LIMITED', 'Too many check-ins. The extension tries again shortly.');
  };
  for (const name of ['poll', 'result'] as const) {
    app.options(relayPath(name), c => {
      if (c.req.header('origin') !== EXTENSION_ORIGIN) return c.body(null, 403);
      allowExtension(c);
      c.header('Access-Control-Allow-Methods', 'POST');
      c.header('Access-Control-Allow-Headers', name === 'result' ? `Content-Type, ${PROVIDER_RELAY_PAIRING_HEADERS.provider}, ${PROVIDER_RELAY_PAIRING_HEADERS.secret}` : 'Content-Type');
      c.header('Access-Control-Max-Age', '600');
      return c.body(null, 204);
    });
  }
  app.post(relayPath('poll'), async c => {
    try {
      checkExtensionRequest(c);
      relayLimited(c);
      const body = await extensionJson(c, 32 * 1024);
      const parsed = relayPollInputSchema.safeParse(body);
      if (!parsed.success) throw new UpstreamsError(400, 'VALIDATION_ERROR', 'This check-in could not be read.');
      const result = await service.relay.poll(parsed.data, c.req.raw.signal);
      allowExtension(c);
      return success(c, result);
    } catch (error) {
      return captureFailure(c, error instanceof UpstreamsError ? error : new UpstreamsError(502, 'RELAY_FAILED', 'The check-in could not be handled. The extension tries again shortly.'));
    }
  });
  app.post(relayPath('result'), async c => {
    let reserved = 0;
    try {
      checkExtensionRequest(c);
      relayLimited(c);
      const pairing = { providerId: c.req.header(PROVIDER_RELAY_PAIRING_HEADERS.provider) ?? '', secret: c.req.header(PROVIDER_RELAY_PAIRING_HEADERS.secret) ?? '' };
      const verify = async () => {
        if (!await service.relay.knows(pairing)) throw new UpstreamsError(403, 'RELAY_UNKNOWN', 'Pair this provider again from the dashboard.');
      };
      await verify();
      const length = extensionLength(c, maxResultBytes);
      if (length === undefined) throw new UpstreamsError(400, 'LENGTH_REQUIRED', 'The reply size is required.');
      const charge = Math.max(length, 32 * 1024);
      if (resultBytes + charge > resultBudget) throw new UpstreamsError(429, 'RATE_LIMITED', 'Too many replies are being processed. Try again shortly.');
      reserved = charge;
      resultBytes += reserved;
      const body = await extensionJson(c, maxResultBytes, length);
      const parsed = relayResultInputSchema.safeParse(body);
      if (!parsed.success) throw new UpstreamsError(400, 'VALIDATION_ERROR', 'This result could not be read.');
      // The administrator may have reconnected the provider while this reply was in transit.
      await verify();
      const result = service.relay.result(pairing.providerId, parsed.data);
      allowExtension(c);
      return success(c, result);
    } catch (error) {
      return captureFailure(c, error instanceof UpstreamsError ? error : new UpstreamsError(502, 'RELAY_FAILED', 'The result could not be handled.'));
    } finally {
      resultBytes -= reserved;
    }
  });

  // Static paths first: `GET ${base}/:id` would otherwise answer them.
  app.get(`${base}/meta`, handle(c => success(c, options.meta())));
  app.get(base, handle(async c => success(c, await service.list())));
  app.post(base, handle(async c => {
    const input = upstreamInputSchema.parse(await c.req.json());
    await limit(c, 'create');
    return success(c, await service.create(input), 201);
  }));
  app.post(`${base}/test-connection`, handle(async c => {
    const body = await c.req.json() as { id?: unknown };
    const input = upstreamInputSchema.parse(body);
    const id = typeof body.id === 'string' ? body.id : undefined;
    await limit(c, 'test-connection');
    await limitProvider(c, 'test-connection-provider', id ?? originOf(input.baseUrl));
    return success(c, await service.testConnection(input, id));
  }));
  // Sync all: starts a sync of every provider that can be synced, a few at a time, and answers at once.
  app.post(`${base}/sync-all`, handle(async c => {
    await limit(c, 'sync-all');
    return success(c, await service.syncAll());
  }));
  // Times the addresses in the provider form before saving (free quick test).
  app.post(`${base}/route-test`, handle(async c => {
    const input = routeDraftInputSchema.parse(await c.req.json());
    const key = originOf(input.baseUrl);
    await limit(c, 'route-test');
    if (draftTests.has(key)) throw new UpstreamsError(409, 'ROUTE_TEST_RUNNING', 'A route test is already running for this provider.');
    draftTests.add(key);
    try { return success(c, await service.testRouteDraft(input)); } finally { draftTests.delete(key); }
  }));
  // Compare prices: each model's cheapest few provider groups, one provider's (?provider=), or every one of one model (?model=, "Show all").
  app.get(`${base}/compare`, handle(async c => {
    const query = (name: string) => {
      const value = c.req.query(name) || undefined;
      if (value !== undefined && value.length > 200) throw new UpstreamsError(400, 'BAD_QUERY', `The ${name} asked for is too long.`);
      return value;
    };
    const group = query('group'), model = query('model'), upstreamId = query('provider');
    if (!group && !model && !upstreamId && c.req.query('view') === 'overview') return success(c, await own(c).overviewCompare());
    return success(c, await own(c).compare(group, { ...(model ? { model } : {}), ...(upstreamId ? { upstreamId } : {}) }));
  }));
  // Your own Sub2API: groups, accounts, margins. Read with the administrator's own session.
  app.get(`${base}/own`, handle(async c => {
    const report = await own(c).platform();
    return success(c, c.req.query('view') === 'overview' ? overviewOwn(report) : report);
  }));
  app.post(`${base}/own/refresh`, handle(async c => {
    await limit(c, 'own-refresh');
    const reader = own(c);
    await reader.refresh();
    return success(c, await reader.platform());
  }));
  app.get(`${base}/own/endpoints`, handle(c => success(c, options.own.endpoints())));
  app.get(`${base}/margins`, handle(async c => {
    const report = await own(c).margins();
    return success(c, c.req.query('view') === 'overview' ? overviewMargins(report) : report);
  }));
  // Health of every model in every provider group, from your own Sub2API's traffic.
  app.get(`${base}/health`, handle(async c => {
    const report = await own(c).health(c.req.query('window') === '7d' ? '7d' : '24h');
    return success(c, c.req.query('view') === 'overview' ? overviewHealth(report) : report);
  }));
  // Every failure, from your Sub2API and the providers' own error logs, grouped into issues.
  app.get(`${base}/errors`, handle(async c => {
    const report = await own(c).errors(c.req.query('window') === '7d' ? '7d' : '24h');
    return success(c, c.req.query('view') === 'overview' ? overviewErrors(report) : report);
  }));
  // Multiplier and price changes providers made, from syncs and from their logs.
  app.get(`${base}/changes`, handle(async c => success(c, await own(c).changes(c.req.query('upstream') || undefined))));
  // How long each balance lasts, and whether each provider is worth using for what you sell.
  app.get(`${base}/runway`, handle(async c => success(c, await own(c).runway())));
  app.get(`${base}/verdicts`, handle(async c => {
    const report = await own(c).verdicts();
    return success(c, c.req.query('view') === 'overview' ? overviewVerdicts(report) : report);
  }));
  // The counts the section tabs and bars show on every page, from the same reports, so a page loads only the reports it shows.
  app.get(`${base}/summary`, handle(async c => success(c, await upstreamsSummary({ own: own(c), service, changes: options.changes, live: options.meta().mode !== 'demo' }))));
  // Changes the dashboard makes on your Sub2API and on providers' panels: an address switch, who serves a model, a new account
  // for a provider. `plan` works a change out without making it and carries the hash `apply` must send; apply runs one change
  // at a time from a fresh read and logs each request (changes.ts), and every logged change can be undone or cleaned up.
  // Gates, in order: ENABLE_UPSTREAM_WRITES before the body; then the body; then the kind and panel type, before any read or rate limit.
  app.post(`${base}/own/plan`, handle(async c => {
    const request = changeRequestSchema.parse(await c.req.json());
    await limit(c, 'plan');
    return success(c, await options.changes.plan(scopeOf(c), request));
  }));
  app.post(`${base}/own/apply`, handle(async c => {
    writesOff();
    const input = applyChangeInputSchema.parse(await bodyOf(c));
    options.changes.gateKind(input.request.kind);
    if (input.request.kind === 'setup') await options.changes.gateProviders([input.request.upstreamId]);
    await limit(c, 'change-apply');
    return success(c, await options.changes.apply(scopeOf(c), input), 201);
  }));
  // The log: every change with its steps and the buttons it offers, newest first.
  // `?client=<token>` finds the change one click started (the console's recovery when a reply never arrived).
  app.get(`${base}/own/log`, handle(async c => {
    const client = c.req.query('client');
    const provider = c.req.query('provider') || undefined;
    if (client) {
      const [found] = await options.changes.log({ client, adminId: adminOf(c) });
      if (!found) throw new UpstreamsError(404, 'CHANGE_NOT_FOUND', 'No change was started by that click.');
      return success(c, found);
    }
    if (!provider && c.req.query('view') === 'overview') return success(c, await options.changes.overviewLog());
    return success(c, await options.changes.log(provider ? { provider } : {}));
  }));
  // Check again: reads back the steps whose result is not known. It only reads, so it needs no write switch;
  // demo mode runs it on the sample fakes, like everything else (design 3).
  app.post(`${base}/own/log/:id/check`, handle(async c => {
    const input = checkChangeInputSchema.parse(await c.req.json());
    await limit(c, 'change-check');
    return success(c, await options.changes.check(scopeOf(c), c.req.param('id')!, input));
  }));
  app.post(`${base}/own/log/:id/retry/plan`, handle(async c => {
    await limit(c, 'plan');
    return success(c, await options.changes.retryPlan(scopeOf(c), c.req.param('id')!));
  }));
  app.post(`${base}/own/log/:id/retry`, handle(async c => {
    writesOff();
    const input = retryChangeInputSchema.parse(await c.req.json());
    await limit(c, 'change-retry');
    return success(c, await options.changes.retry(scopeOf(c), c.req.param('id')!, input));
  }));
  app.post(`${base}/own/log/:id/undo/plan`, handle(async c => {
    await limit(c, 'plan');
    return success(c, await options.changes.undoPlan(scopeOf(c), c.req.param('id')!));
  }));
  // Undo and Clean up never need a kind or a panel type switched on, so a trial can always be cleaned up.
  app.post(`${base}/own/log/:id/undo`, handle(async c => {
    writesOff();
    const input = undoChangeInputSchema.parse(await bodyOf(c));
    await limit(c, 'change-undo');
    return success(c, await options.changes.undo(scopeOf(c), c.req.param('id')!, input));
  }));
  app.put(`${base}/own/routing/:groupId`, handle(async c => {
    const input = routingInputSchema.parse(await c.req.json());
    await limit(c, 'routing');
    return success(c, await own(c).setRouting(c.req.param('groupId')!, input));
  }));
  app.delete(`${base}/own/routing/:groupId`, handle(async c => {
    await limit(c, 'routing');
    return success(c, await own(c).clearRouting(c.req.param('groupId')!));
  }));
  // Pointing accounts at another address of their provider is an address switch: POST own/plan and own/apply with kind accounts_route.
  app.put(`${base}/own/accounts/:accountId`, handle(async c => {
    const input = accountGroupInputSchema.parse(await c.req.json());
    await limit(c, 'routing');
    return success(c, await own(c).setAccountGroup(c.req.param('accountId')!, input));
  }));
  // Which provider key each account uses: matched automatically from the same requests in both logs, or chosen by you.
  // Kept by the dashboard only (nothing changes on your Sub2API or a panel), so live mode allows it with changes off.
  app.get(`${base}/own/account-keys`, handle(async c => success(c, await own(c).accountKeys())));
  app.put(`${base}/own/accounts/:accountId/key`, handle(async c => {
    const input = accountKeyInputSchema.parse(await c.req.json());
    await limit(c, 'account-key');
    return success(c, await own(c).setAccountKey(c.req.param('accountId')!, input));
  }));
  app.get(`${base}/catalog`, handle(c => success(c, catalogModels.map(model => ({ id: model.id, name: model.name, vendor: model.vendor })))));
  app.get(`${base}/settings`, handle(async c => success(c, await service.store.readSettings())));
  app.put(`${base}/settings`, handle(async c => {
    const { revision, ...input } = settingsInputSchema.parse(await c.req.json());
    await limit(c, 'settings');
    const known = new Set(catalogModels.map(model => model.id));
    const mappings = Object.fromEntries(Object.entries(input.mappings).map(([model, target]) => [model.trim().toLowerCase(), target]));
    for (const target of Object.values(mappings)) if (!known.has(target)) throw new UpstreamsError(400, 'MAPPING_INVALID', `${target} is not a catalog model.`);
    // A body without spend limits, the quick test's request count or the requests at once keeps the saved ones (an older console sends none of them).
    const current = input.spend && input.quickTestRequests !== undefined && input.testRequestsAtOnce !== undefined ? undefined : await service.store.readSettings();
    const spend = input.spend ?? current?.spend;
    const quickTestRequests = input.quickTestRequests ?? current?.quickTestRequests;
    const testRequestsAtOnce = input.testRequestsAtOnce ?? current?.testRequestsAtOnce;
    return success(c, await service.store.saveSettings({
      ...input, mappings, ...(spend ? { spend } : {}), ...(quickTestRequests !== undefined ? { quickTestRequests } : {}), ...(testRequestsAtOnce !== undefined ? { testRequestsAtOnce } : {}),
    }, revision));
  }));
  app.get(`${base}/:id`, handle(async c => success(c, await service.detail(c.req.param('id')!))));
  // A changed website also fetches its icon again, so edits are counted too.
  app.patch(`${base}/:id`, handle(async c => {
    const input = upstreamInputSchema.parse(await c.req.json());
    await limit(c, 'edit');
    return success(c, await service.update(c.req.param('id')!, input));
  }));
  // A provider is removed only once nothing this dashboard made there is left (section 8): else 409 with the list.
  app.delete(`${base}/:id`, handle(async c => {
    await limit(c, 'delete');
    const left = await options.changes.usage(c.req.param('id')!);
    if (left.length) throw changeErrors.providerInUse(left);
    await service.remove(c.req.param('id')!);
    return success(c, { deleted: true });
  }));
  // Check again (section 8): reads each key and account still listed, and forgets the ones removed by hand.
  app.post(`${base}/:id/made/check`, handle(async c => {
    await limit(c, 'made-check');
    return success(c, { items: await options.changes.checkMade(scopeOf(c), c.req.param('id')!) });
  }));
  app.post(`${base}/:id/sync`, handle(async c => {
    await limit(c, 'sync');
    return success(c, await service.sync(c.req.param('id')!));
  }));
  // One test at a time per provider: the service answers 409 ROUTE_TEST_RUNNING while one runs.
  // A model request needs a temporary key and spends balance: the write switch is checked before the rest of its body is read,
  // and it needs its preview's hash and a client token (a body without them answers 400).
  app.post(`${base}/:id/routes/test/plan`, handle(async c => {
    const input = speedTestPlanInputSchema.parse(await c.req.json());
    await limit(c, 'plan');
    return success(c, await options.changes.testPlan(scopeOf(c), 'speed_test', c.req.param('id')!, input));
  }));
  app.post(`${base}/:id/routes/test`, handle(async c => {
    const raw = await bodyOf(c);
    const body = raw === undefined ? {} : raw;
    if (body && typeof body === 'object' && (body as { mode?: unknown }).mode === 'model') writesOff();
    const input = routeTestInputSchema.parse(body);
    if (input.mode === 'quick') {
      await limit(c, 'route-test');
      return success(c, await service.testRoutes(c.req.param('id')!));
    }
    options.changes.gateKind('speed_test');
    await options.changes.gateProviders([c.req.param('id')!]);
    await limit(c, 'test-run');
    const { mode: _mode, ...test } = input;
    return success(c, await options.changes.test(scopeOf(c), 'speed_test', c.req.param('id')!, test));
  }));
  // Quick test of one model in one group (the button at the right of its price row): requests of one long prompt, timed to the
  // first token and the end, the cache read on the later ones. How many requests comes from Settings. A speed_test change, so it
  // takes the same switch, gates and limits as the model speed test.
  app.post(`${base}/:id/model-test/plan`, handle(async c => {
    const input = modelTestPlanInputSchema.parse(await c.req.json());
    await limit(c, 'plan');
    return success(c, await options.changes.testPlan(scopeOf(c), 'speed_test', c.req.param('id')!, { ...input, test: 'model' }));
  }));
  app.post(`${base}/:id/model-test`, handle(async c => {
    writesOff();
    const input = modelTestApplyInputSchema.parse(await c.req.json());
    options.changes.gateKind('speed_test');
    await options.changes.gateProviders([c.req.param('id')!]);
    await limit(c, 'test-run');
    return success(c, await options.changes.test(scopeOf(c), 'speed_test', c.req.param('id')!, { ...input, test: 'model' }));
  }));
  // Price tests: small paid requests that reveal prices the panel does not list.
  app.get(`${base}/:id/probe`, handle(async c => success(c, await service.probePlan(c.req.param('id')!))));
  // Which format test requests use for a Sub2API group type the dashboard does not know: the dashboard's own data only
  // (nothing changes on the panel), so live mode allows it with changes off. Answers the list of what can be tested, as GET …/probe.
  app.put(`${base}/:id/test-format`, handle(async c => {
    const input = testFormatInputSchema.parse(await c.req.json());
    await limit(c, 'edit');
    return success(c, await service.setTestFormat(c.req.param('id')!, input));
  }));
  app.get(`${base}/:id/history`, handle(async c => success(c, await service.priceHistory(c.req.param('id')!, c.req.query('group') ?? '', c.req.query('model') ?? ''))));
  app.post(`${base}/:id/probe/plan`, handle(async c => {
    const input = probePlanInputSchema.parse(await c.req.json());
    await limit(c, 'plan');
    return success(c, await options.changes.testPlan(scopeOf(c), 'price_test', c.req.param('id')!, input));
  }));
  app.post(`${base}/:id/probe`, handle(async c => {
    writesOff();
    const input = probeApplyInputSchema.parse(await bodyOf(c));
    options.changes.gateKind('price_test');
    await options.changes.gateProviders([c.req.param('id')!]);
    await limit(c, 'test-run');
    return success(c, await options.changes.test(scopeOf(c), 'price_test', c.req.param('id')!, input));
  }));
  // Connect: a ticket for the extension (live mode only), and how it stands. Only the administrator who made it may read it.
  app.post(`${base}/:id/connect`, handle(async c => {
    await limit(c, 'connect');
    return success(c, await options.connect.mint(c.req.param('id')!, adminOf(c)), 201);
  }));
  app.get(`${base}/:id/connect/:ticketId`, handle(async c => success(c, await options.connect.status(c.req.param('id')!, c.req.param('ticketId')!, adminOf(c)))));
  app.get(`${base}/:id/logs`, handle(async c => success(c, await service.logs(c.req.param('id')!, {
    group: c.req.query('group') || undefined, model: c.req.query('model') || undefined, derivedOnly: c.req.query('derivedOnly') === 'true',
  }))));
}
