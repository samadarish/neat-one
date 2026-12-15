import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Platform } from '@kineticrouter/portal-contract/upstreams';
import { UpstreamsError } from '../errors.js';
import { WireError, type HttpMethod, type KeyedReply, type KeyedRequest, type PanelWire } from '../ops.js';
import { keyAddressRefused } from '../secrets.js';
import type { TransportTarget } from '../transport.js';
import { payloadsFor, probeTruth, templateFor, type FixtureKind } from './demo.js';
import type { DemoPanels } from './panels.js';

/**
 * Sample Sub2API, New API and One API panels for Stage 3's changes, answering
 * the requests of design 4.2-4.5 with each panel's own semantics, so demo mode
 * and the tests run the same handlers and requests as live mode:
 *
 * - Sub2API: `groups/available`, keys (create with Idempotency-Key replay,
 *   list with `search`, get, delete; 404 API_KEY_NOT_FOUND once gone),
 *   `group_id` decoded like Go (a string is 400 "Invalid request"),
 *   **quota 0 = unlimited** (and a tiny quota rounds to 0), a soft cap checked
 *   before each request, expiry, `/v1/sub2api/billing`, and usage rows whose
 *   `request_id` is `client:` + the reply's X-Client-Request-ID.
 * - New API: `/api/user/self/groups`, `/api/status`, `POST /api/token/`
 *   answering `{success, message}` only, a masked key list (v0.12 and later)
 *   with `POST /api/token/:id/key` to reveal, the group checked only when
 *   the key is used, the quota reserved before a request, consume logs
 *   (`positionalLogIds`: numbered by position in the reply, 1 = newest, as
 *   a6api does).
 * - One API: the create reply holds the id and the key, a prefix search,
 *   hard deletes, consume logs without ids; `GET /api/user/token` (which would
 *   replace the owner's token) is refused and recorded, so a test can say it
 *   was never called.
 * - Test requests (`/v1/messages`, `/v1/chat/completions`) are answered from
 *   the sample panel's prices (demo.ts probeTruth), charge the balance and
 *   the key's counter, and write real-shaped log rows. Streamed replies call
 *   `onFirstByte` and come as server-sent events to their end (`message_stop`,
 *   `[DONE]`). On Sub2API the key's group type decides, as Sub2API's gateway
 *   does: an OpenAI group refuses `/v1/messages` with 403 (no group here
 *   allows it), a TypeSafe group refuses both with 404 (it answers only its
 *   own `/v1/systemone`), and a Claude Code only group refuses both with 403
 *   (no fallback group).
 * - `failNext` makes the next matching request fail; `applied` makes the
 *   write happen all the same, and `appearAfterMs` hides what it made from
 *   reads until that much later (a key that appears after the read-back).
 *   For a test request: `no_reply` waits out the first-byte timeout and
 *   charges nothing; `charged_no_reply` is served and charged, but its reply
 *   never arrives (its log row, and the key's used counter with it, hidden
 *   for `appearAfterMs`: real panels write both in the same billing step
 *   after the reply); `model_404` is
 *   Sub2API's refusal of a model no account of the group serves;
 *   `balance_403` a panel's "insufficient balance" refusal of a test
 *   request (strova's words for gemini-3.6-flash, 9 Dec 2026).
 *
 * Nothing here contacts anything. Keys it makes are random sample strings;
 * `requests` keeps every request without its key.
 */

/** A fault for the next matching panel request. */
export type FakePanelFault = { upstreamId: string; method?: HttpMethod; path: string | RegExp; as: 'timeout' | '500' | '401' | '429' | 'html404' | 'success_false' | 'no_reply' | 'charged_no_reply' | 'model_404' | 'balance_403' | 'hidden_thinking'; applied: boolean; appearAfterMs?: number };

/** A request a sample panel received: no key, no Authorization value. */
export type FakePanelRequest = { upstreamId: string; method: HttpMethod; path: string; body?: unknown; headers: Record<string, string>; at: number };

/** A key on a sample panel. `visibleAt`: reads find it only from then on. */
export type FakeKey = {
  id: number; name: string; key: string; groupId: number | null; group: string | null;
  /** Sub2API: quota in balance units (0 = unlimited) and quota_used; New API and One API: raw quota. */
  quota: number; used: number; unlimited: boolean;
  /** Epoch ms; null: never. */
  expiresAt: number | null;
  createdAt: number; visibleAt: number; deleted: boolean;
};

type Panel = {
  id: string; platform: Platform; kind: FixtureKind; keys: FakeKey[]; nextKey: number; nextLog: number; spentRaw: number; logs: Array<Record<string, unknown>>;
  /** Log rows reads find only from then on, by row id (epoch ms). */
  hiddenUntil: Map<unknown, number>;
  /** Charges a key's used counter shows only from `at` on, with their hidden rows. */
  lateUse: Array<{ keyId: number; amount: number; at: number }>;
  idempotency: Map<string, { fingerprint: string; reply: unknown }>;
};
type KeyedInput = KeyedRequest;

const QUOTA_PER_UNIT = 500_000;
/** New API masks keys in its lists from v0.12.0. */
const NEW_API_MASKED_FROM = [0, 12, 0];
const SUB2API = '/api/v1/';

const toNumber = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
/** Like Go's encoding/json into an int64: a JSON integer, nothing else. */
const goInt = (value: unknown): number | 'bad' | undefined => value === undefined || value === null ? undefined : Number.isSafeInteger(value) ? value as number : 'bad';
const versionOf = (text: string) => (text.match(/\d+/g) ?? []).slice(0, 3).map(Number);
const atLeast = (version: number[], than: number[]) => {
  for (let index = 0; index < 3; index++) {
    const left = version[index] ?? 0, right = than[index] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
};

/** A Sub2API error reply as the wire hands it over: its status, its word and its message. */
const sub2apiError = (status: number, reason: string | null, message: string) => new WireError('http', status, reason, message);

/**
 * What Sub2API's gateway answers before it serves a test request in a group
 * of this type, or null when it serves it: a TypeSafe group answers only
 * `/v1/systemone` (handler/gateway_systemone.go:19-36), a Claude Code only
 * group with no fallback group refuses other clients
 * (service/gateway_scheduling.go:966-996), and an OpenAI group refuses
 * `/v1/messages` unless it allows it (handler/openai_gateway_handler.go:322-359).
 */
function sub2apiGatewayRefusal(group: { platform: string; claudeCodeOnly?: boolean } | undefined, api: 'messages' | 'chat'): { status: number; body: unknown } | null {
  if (!group) return null;
  if (group.platform === 'typesafe') return { status: 404, body: { type: 'error', error: { type: 'not_found_error', message: 'TypeSafe models are only available through POST /v1/systemone' } } };
  if (group.claudeCodeOnly) return { status: 403, body: { type: 'error', error: { type: 'permission_error', message: 'this group only allows Claude Code clients' } } };
  if (group.platform === 'openai' && api === 'messages') return { status: 403, body: { type: 'error', error: { type: 'permission_error', message: 'This group does not allow /v1/messages dispatch' } } };
  return null;
}

export class FakePanels {
  /** Every request, oldest first. */
  readonly requests: FakePanelRequest[] = [];
  private readonly panels = new Map<string, Panel>();
  private readonly faults: FakePanelFault[] = [];
  /** Panels whose admin turned consume logs off: requests are charged, no row is written. */
  private readonly logsOff = new Set<string>();
  /** New API panels whose log rows' `id` is their position in the reply (a6api). */
  private readonly positional = new Set<string>();
  /** Panels whose provider caches no prompt (tests: a quick test sees a miss). */
  private readonly cacheOff = new Set<string>();
  /** Prompts cached, per panel and model: when each expires (CACHE_TTL_MS after its last use). */
  private readonly promptCache = new Map<string, number>();
  private readonly now: () => number;
  private readonly platforms: Record<string, Platform>;
  private readonly demo?: DemoPanels;
  private readonly firstByteMs?: (url: string) => number;
  /** How fast a streamed reply's tokens come after its first one (with `wait`): left out, all at once. */
  private readonly tokensPerSec?: number;
  private readonly pause?: (ms: number) => Promise<void>;

  /**
   * `demo`: the demo's sample panels (which panel answers for each
   * provider); else `platforms` names each provider's platform and a
   * plausible panel of it answers. `firstByteMs` and `wait`: how long a
   * streamed reply takes to its first byte (left out: at once).
   */
  constructor(options: { now?: () => number; platforms?: Record<string, Platform>; demo?: DemoPanels; firstByteMs?: (url: string) => number; wait?: (ms: number) => Promise<void>; tokensPerSec?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.platforms = options.platforms ?? {};
    if (options.demo) this.demo = options.demo;
    if (options.firstByteMs) this.firstByteMs = options.firstByteMs;
    if (options.wait) this.pause = options.wait;
    if (options.tokensPerSec) this.tokensPerSec = options.tokensPerSec;
  }

  private panelOf(upstreamId: string, platform?: Platform): Panel {
    let panel = this.panels.get(upstreamId);
    if (!panel) {
      const known = platform ?? this.platforms[upstreamId];
      const kind = this.demo && known ? this.demo.kindFor(upstreamId, known) : templateFor(known ?? 'sub2api', upstreamId);
      panel = { id: upstreamId, platform: kind.platform, kind, keys: [], nextKey: 701, nextLog: 880_000, spentRaw: 0, logs: [], hiddenUntil: new Map(), lateUse: [], idempotency: new Map() };
      this.panels.set(upstreamId, panel);
    } else if (this.demo) {
      // The demo's sample panel as it is now (a demo or a test may change it).
      panel.kind = this.demo.kindFor(upstreamId, panel.platform);
    }
    return panel;
  }

  /** The wire of one sample panel. */
  panel(upstreamId: string, platform?: Platform): PanelWire {
    const panel = this.panelOf(upstreamId, platform);
    return {
      upstreamId, platform: panel.platform,
      request: (method, path, body, headers) => this.request(panel, method, path, body, headers ?? {}),
      withKey: input => this.withKey(panel, input),
    };
  }

  /**
   * As HttpTransport.wire: the stored sign-in is looked at on the first
   * request, so a provider whose sign-in was refused answers
   * PROVIDER_AUTH_REJECTED, as live mode does.
   */
  wire(provider: { id: string; name: string; platform: Platform }, load?: () => Promise<TransportTarget>): PanelWire {
    const inner = this.panel(provider.id, provider.platform);
    let checked: Promise<void> | undefined;
    const check = () => checked ??= (async () => {
      const target = await load?.();
      if (target?.record.credentialsRejected) throw new UpstreamsError(502, 'PROVIDER_AUTH_REJECTED', `${provider.name} refused the stored sign-in, so nothing was sent. Enter it again on the provider’s page, then press Retry.`);
    })().catch((error: unknown) => { checked = undefined; throw error; });
    return {
      upstreamId: inner.upstreamId, platform: inner.platform,
      request: async (method, path, body, headers) => { await check(); return inner.request(method, path, body, headers); },
      withKey: input => inner.withKey(input),
    };
  }

  /** Sample panels need no lock: syncs in demo mode read fixtures. */
  async hold(_providers: Array<{ id: string; name: string }>): Promise<{ release(): void }> {
    return { release() { /* Nothing held. */ } };
  }

  /** The next request matching `fault` fails as it says. */
  failNext(fault: FakePanelFault): void {
    this.faults.push(fault);
  }

  /** Tests: one panel's keys, deleted ones included. */
  keysOf(upstreamId: string): FakeKey[] {
    const panel = this.panelOf(upstreamId);
    this.catchUp(panel);
    return panel.keys.map(key => ({ ...key }));
  }

  /** Late charges whose time has come show on their keys' counters. */
  private catchUp(panel: Panel): void {
    const now = this.now();
    panel.lateUse = panel.lateUse.filter(item => {
      if (item.at > now) return true;
      const key = panel.keys.find(candidate => candidate.id === item.keyId);
      if (key) key.used += item.amount;
      return false;
    });
  }

  /** Tests: one panel's test log rows that reads find now, newest first. */
  logsOf(upstreamId: string): Array<Record<string, unknown>> {
    return this.rows(this.panelOf(upstreamId)).map(row => ({ ...row }));
  }

  /** The log rows reads find now. */
  private rows(panel: Panel): Array<Record<string, unknown>> {
    const now = this.now();
    return panel.logs.filter(row => (panel.hiddenUntil.get(row.id) ?? 0) <= now);
  }

  /** What the sample panel's balance went down by, in its raw units. */
  spentOf(upstreamId: string): number {
    return this.panelOf(upstreamId).spentRaw;
  }

  /** Tests: the panel keeps no consume logs (New API's and One API's admin setting), or keeps them again. */
  consumeLogs(upstreamId: string, on: boolean): void {
    if (on) this.logsOff.delete(upstreamId); else this.logsOff.add(upstreamId);
  }

  /** Tests: the provider caches prompts (the default), or caches none. */
  promptCaching(upstreamId: string, on: boolean): void {
    if (on) this.cacheOff.delete(upstreamId); else this.cacheOff.add(upstreamId);
  }

  /** Tests: a New API panel numbers its log rows by their position in each reply, 1 = newest (a6api, 6 Dec 2026), or by their own id again. */
  positionalLogIds(upstreamId: string, on: boolean): void {
    if (on) this.positional.add(upstreamId); else this.positional.delete(upstreamId);
  }

  /** Tests: changes a key on the panel, as its owner could (its quota, its expiry). */
  editKey(upstreamId: string, id: number, change: Partial<Pick<FakeKey, 'quota' | 'unlimited' | 'expiresAt' | 'name' | 'used'>>): void {
    const key = this.panelOf(upstreamId).keys.find(item => item.id === id);
    if (key) Object.assign(key, change);
  }

  // ------------------------------------------------------------ Requests

  private takeFault(panel: Panel, method: HttpMethod, path: string): FakePanelFault | undefined {
    const bare = path.split('?')[0]!;
    const index = this.faults.findIndex(fault => fault.upstreamId === panel.id && (!fault.method || fault.method === method)
      && (typeof fault.path === 'string' ? bare === fault.path || path === fault.path : fault.path.test(path)));
    return index < 0 ? undefined : this.faults.splice(index, 1)[0];
  }

  private record(panel: Panel, method: HttpMethod, path: string, body: unknown, headers: Record<string, string>) {
    const clean = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), name.toLowerCase() === 'authorization' ? 'Bearer …' : value]));
    this.requests.push({ upstreamId: panel.id, method, path, ...(body === undefined ? {} : { body: structuredClone(body) }), headers: clean, at: this.now() });
  }

  /** The reply a fault gives instead. `run` makes the write when the fault says it happened. */
  private faulted<T>(panel: Panel, fault: FakePanelFault | undefined, run: (visibleAt: number) => T): T {
    if (!fault) return run(this.now());
    if (fault.applied) run(this.now() + (fault.appearAfterMs ?? 0));
    switch (fault.as) {
      case 'timeout': throw new WireError('timeout', null, null, 'The panel took too long to answer.');
      case '500': throw new WireError('http', 500, null, 'The panel answered with HTTP 500.');
      case '429': throw new WireError('http', 429, 'RATE_LIMITED', 'The panel is limiting requests.');
      case 'html404': throw new WireError('http', 404, null, 'The panel answered with a web page (HTTP 404).');
      case '401': throw new UpstreamsError(502, 'PROVIDER_AUTH_REJECTED', `${panel.id} refused the stored sign-in, so nothing was sent. It is being renewed: press Retry.`);
      case 'success_false': return { success: false, message: '系统繁忙，请稍后再试' } as T;
      case 'no_reply': case 'charged_no_reply': throw new WireError('timeout', null, null, 'No reply within 15 s.');
      case 'model_404': throw new WireError('http', 404, null, 'The panel answered with HTTP 404.');
      case 'balance_403': throw new WireError('http', 403, null, 'The panel answered with HTTP 403.');
      // A model's reply that leaves its thinking out: a panel call it meets is answered as usual.
      case 'hidden_thinking': return run(this.now());
    }
  }

  private async request(panel: Panel, method: HttpMethod, path: string, body: unknown, headers: Record<string, string>): Promise<unknown> {
    this.panelOf(panel.id);
    this.catchUp(panel);
    this.record(panel, method, path, body, headers);
    const fault = this.takeFault(panel, method, path);
    const url = new URL(path, 'https://panel.invalid');
    const route = url.pathname, query = url.searchParams;
    if (panel.platform === 'sub2api') {
      if (!route.startsWith(SUB2API)) throw sub2apiError(404, null, 'The panel answered with a web page (HTTP 404).');
      return this.faulted(panel, fault, visibleAt => this.sub2api(panel, method, route.slice(SUB2API.length), query, body, headers, visibleAt));
    }
    return this.faulted(panel, fault, visibleAt => this.tokenPanel(panel, method, route, query, body, visibleAt));
  }

  private visible(panel: Panel): FakeKey[] {
    const now = this.now();
    return panel.keys.filter(key => !key.deleted && key.visibleAt <= now);
  }

  private newKey(panel: Panel, fields: Pick<FakeKey, 'name' | 'groupId' | 'group' | 'quota' | 'unlimited' | 'expiresAt'>, visibleAt: number): FakeKey {
    const key: FakeKey = {
      ...fields, id: panel.nextKey++, used: 0, createdAt: this.now(), visibleAt, deleted: false,
      key: panel.platform === 'sub2api' ? `sk-${randomBytes(32).toString('hex')}` : randomBytes(48).toString('base64').replace(/[^A-Za-z0-9]/g, '').padEnd(48, 'x').slice(0, 48),
    };
    panel.keys.push(key);
    return key;
  }

  // ------------------------------------------------------------ Sub2API

  private sub2apiKeyView(key: FakeKey): Record<string, unknown> {
    return {
      id: key.id, user_id: 311, key: key.key, name: key.name, group_id: key.groupId, status: key.quota > 0 && key.used >= key.quota ? 'quota_exhausted' : 'active',
      quota: key.quota, quota_used: Number(key.used.toFixed(8)), expires_at: key.expiresAt === null ? null : new Date(key.expiresAt).toISOString(),
      created_at: new Date(key.createdAt).toISOString(), updated_at: new Date(key.createdAt).toISOString(),
      ...(key.group ? { group: { id: key.groupId, name: key.group } } : {}),
    };
  }

  private sub2api(panel: Panel, method: HttpMethod, route: string, query: URLSearchParams, body: unknown, headers: Record<string, string>, visibleAt: number): unknown {
    const kind = panel.kind;
    if (kind.platform !== 'sub2api') throw sub2apiError(404, null, 'Not found.');
    if (method === 'GET' && route === 'groups/available') {
      return kind.fixture.groups.map(group => ({ id: group.id, name: group.name, description: group.description, platform: group.platform, rate_multiplier: group.rate, status: 'active', claude_code_only: group.claudeCodeOnly ?? false }));
    }
    if (method === 'GET' && route === 'user/profile') {
      const profile = (payloadsFor(kind, this.now()).profile as { data: Record<string, unknown> }).data;
      return { ...profile, balance: Number((kind.fixture.balance - panel.spentRaw).toFixed(8)) };
    }
    if (route === 'keys' && method === 'POST') {
      const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const groupId = goInt(input.group_id);
      if (groupId === 'bad') throw sub2apiError(400, null, 'Invalid request: json: cannot unmarshal string into Go struct field CreateAPIKeyRequest.group_id of type int64');
      if (typeof input.name !== 'string' || !input.name) throw sub2apiError(400, null, 'Invalid request: name is required');
      const quota = input.quota === undefined ? 0 : toNumber(input.quota);
      if (quota === undefined || quota < 0) throw sub2apiError(400, null, 'Invalid request: quota must be a finite number of 0 or more');
      const days = input.expires_in_days === undefined ? undefined : goInt(input.expires_in_days);
      if (days === 'bad' || (days !== undefined && days <= 0)) throw sub2apiError(400, null, 'Invalid request: expires_in_days must be above 0');
      const idempotency = headers['Idempotency-Key'] ?? headers['idempotency-key'];
      const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      if (idempotency) {
        const kept = panel.idempotency.get(idempotency);
        if (kept && kept.fingerprint !== fingerprint) throw sub2apiError(409, 'IDEMPOTENCY_KEY_CONFLICT', 'Idempotency key reused with a different request');
        if (kept) return structuredClone(kept.reply);
      }
      const group = groupId === undefined ? undefined : kind.fixture.groups.find(item => item.id === groupId);
      if (groupId !== undefined && !group) throw sub2apiError(404, 'GROUP_NOT_FOUND', 'Group not found');
      // Quota is decimal(20,8): a tiny value rounds to 0, which means unlimited.
      const stored = Math.round(quota * 1e8) / 1e8;
      const key = this.newKey(panel, { name: input.name, groupId: groupId ?? null, group: group?.name ?? null, quota: stored, unlimited: stored === 0, expiresAt: days === undefined ? null : this.now() + days * 86_400_000 }, visibleAt);
      const reply = this.sub2apiKeyView(key);
      if (idempotency) panel.idempotency.set(idempotency, { fingerprint, reply: structuredClone(reply) });
      return reply;
    }
    if (route === 'keys' && method === 'GET') {
      const search = (query.get('search') ?? '').toLowerCase();
      const items = this.visible(panel).filter(key => !search || key.name.toLowerCase().includes(search) || key.key.toLowerCase().includes(search)).reverse().map(key => this.sub2apiKeyView(key));
      const size = Number(query.get('page_size') ?? 20);
      return { items: items.slice(0, size), total: items.length, page: 1, page_size: size, pages: Math.max(1, Math.ceil(items.length / size)) };
    }
    const keyMatch = /^keys\/([^/]+)$/.exec(route);
    if (keyMatch) {
      const key = this.visible(panel).find(item => String(item.id) === keyMatch[1]);
      if (!key) throw sub2apiError(404, 'API_KEY_NOT_FOUND', 'API key not found');
      if (method === 'GET') return this.sub2apiKeyView(key);
      if (method === 'DELETE') { key.deleted = true; return { message: 'API key deleted successfully' }; }
    }
    if (route === 'usage' && method === 'GET') {
      const keyId = query.get('api_key_id');
      // A deleted key's id is refused: rows are read before the delete.
      if (keyId && !this.visible(panel).some(key => String(key.id) === keyId)) throw sub2apiError(404, 'API_KEY_NOT_FOUND', 'API key not found');
      const rows = this.rows(panel).filter(row => !keyId || String(row.api_key_id) === keyId);
      // Paged as the panel pages: `page` from 1, `page_size` rows.
      const size = Number(query.get('page_size') ?? 20), page = Math.max(1, Number(query.get('page')) || 1);
      return { items: rows.slice((page - 1) * size, page * size), total: rows.length, page, page_size: size, pages: Math.max(1, Math.ceil(rows.length / size)) };
    }
    throw sub2apiError(404, null, 'The panel answered with a web page (HTTP 404).');
  }

  // ------------------------------------------------------------ New API and One API

  private masked(panel: Panel): boolean {
    return panel.kind.platform === 'newapi' && atLeast(versionOf(panel.kind.fixture.version), NEW_API_MASKED_FROM);
  }

  private tokenView(panel: Panel, key: FakeKey, reveal = false): Record<string, unknown> {
    const shown = reveal || !this.masked(panel) ? key.key : `${key.key.slice(0, 4)}**********${key.key.slice(-4)}`;
    return {
      id: key.id, user_id: 77, key: shown, name: key.name, status: 1, ...(panel.platform === 'newapi' ? { group: key.group ?? '' } : {}),
      remain_quota: key.unlimited ? 0 : key.quota - key.used, used_quota: key.used, unlimited_quota: key.unlimited,
      expired_time: key.expiresAt === null ? -1 : Math.floor(key.expiresAt / 1000), created_time: Math.floor(key.createdAt / 1000),
    };
  }

  private tokenPanel(panel: Panel, method: HttpMethod, route: string, query: URLSearchParams, body: unknown, visibleAt: number): unknown {
    const kind = panel.kind;
    const ok = (data?: unknown) => ({ success: true, message: '', ...(data === undefined ? {} : { data }) });
    const notFound = { success: false, message: 'record not found' };
    if (route === '/api/user/token') throw new WireError('http', 403, null, 'The sample panel refuses GET /api/user/token: it would replace the owner’s access token.');
    if (method === 'GET' && route === '/api/status') {
      return kind.platform === 'newapi' ? payloadsFor(kind, this.now()).status : ok({ version: 'v0.6.10', quota_per_unit: QUOTA_PER_UNIT });
    }
    if (method === 'GET' && route === '/api/user/self') {
      const self = (payloadsFor(kind, this.now()).self as { data: Record<string, unknown> }).data;
      return ok({ ...self, quota: Math.round(Number(self.quota) - panel.spentRaw * QUOTA_PER_UNIT) });
    }
    if (method === 'GET' && route === '/api/user/self/groups' && kind.platform === 'newapi') return payloadsFor(kind, this.now()).groups;
    if (route === '/api/token/' && method === 'POST') {
      const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const name = typeof input.name === 'string' ? input.name : '';
      if (!name) return { success: false, message: '令牌名称不能为空' };
      if (name.length > (panel.platform === 'oneapi' ? 30 : 50)) return { success: false, message: '令牌名称过长' };
      const unlimited = input.unlimited_quota === true;
      const remain = toNumber(input.remain_quota) ?? 0;
      const expired = toNumber(input.expired_time) ?? -1;
      const key = this.newKey(panel, {
        name, groupId: null, group: panel.platform === 'newapi' ? (typeof input.group === 'string' ? input.group : '') : null,
        quota: unlimited ? 0 : Math.max(0, Math.floor(remain)), unlimited, expiresAt: expired === -1 ? null : expired * 1000,
      }, visibleAt);
      return panel.platform === 'oneapi' ? ok(this.tokenView(panel, key, true)) : ok();
    }
    if (route === '/api/token/' && method === 'GET') {
      const items = this.visible(panel).reverse().map(key => this.tokenView(panel, key));
      if (panel.platform === 'oneapi') return ok(items.slice(0, 10));
      const size = Math.min(100, Number(query.get('page_size') ?? 10));
      return ok({ page: Number(query.get('p') ?? 1), page_size: size, total: items.length, items: items.slice(0, size) });
    }
    if (route === '/api/token/search' && method === 'GET') {
      const keyword = query.get('keyword') ?? '';
      // One API: a prefix match; New API: an exact one. The dashboard compares names exactly either way.
      const items = this.visible(panel).filter(key => panel.platform === 'oneapi' ? key.name.startsWith(keyword) : key.name === keyword).reverse().map(key => this.tokenView(panel, key));
      return ok(items);
    }
    const reveal = /^\/api\/token\/(\d+)\/key$/.exec(route);
    if (reveal && method === 'POST' && panel.platform === 'newapi') {
      const key = this.visible(panel).find(item => String(item.id) === reveal[1]);
      return key ? ok({ key: key.key }) : notFound;
    }
    const one = /^\/api\/token\/(\d+)$/.exec(route);
    if (one) {
      const key = this.visible(panel).find(item => String(item.id) === one[1]);
      if (!key) return notFound;
      if (method === 'GET') return ok(this.tokenView(panel, key));
      if (method === 'DELETE') {
        key.deleted = true;
        // One API deletes the row for good.
        if (panel.platform === 'oneapi') panel.keys.splice(panel.keys.indexOf(key), 1);
        return ok();
      }
    }
    if (route === '/api/log/self' && method === 'GET') {
      const name = query.get('token_name');
      const from = Number(query.get('start_timestamp') ?? 0);
      const rows = this.rows(panel).filter(row => (!name || row.token_name === name) && Number(row.created_at) >= from && Number(row.type ?? 2) === Number(query.get('type') ?? 2));
      // One API rows carry neither an id nor the key's id.
      if (panel.platform === 'oneapi') { const p = Math.max(0, Number(query.get('p')) || 0); return ok(rows.map(({ id: _id, token_id: _token, ...row }) => row).slice(p * 10, p * 10 + 10)); }
      const size = Math.min(100, Number(query.get('page_size')) || 100), page = Math.max(1, Number(query.get('p')) || 1);
      const items = rows.slice((page - 1) * size, page * size);
      const numbered = this.positional.has(panel.id) ? items.map((row, index) => ({ ...row, id: (page - 1) * size + index + 1 })) : items;
      return ok({ page, page_size: size, total: rows.length, items: numbered });
    }
    throw new WireError('http', 404, null, 'The panel answered with a web page (HTTP 404).');
  }

  // ------------------------------------------------------------ Requests with a key

  private async withKey(panel: Panel, input: KeyedInput): Promise<KeyedReply> {
    this.panelOf(panel.id);
    this.catchUp(panel);
    const url = new URL(input.url);
    if (!input.origins.includes(url.origin)) throw keyAddressRefused(url.origin);
    this.record(panel, input.method, `${url.pathname}${url.search}`, input.body, { ...input.headers, authorization: 'Bearer …' });
    const fault = this.takeFault(panel, input.method, url.pathname);
    // No reply: the wire gives up once the first byte is late (or the request's whole time is up).
    const noReply = () => new WireError('timeout', null, null, `No reply within ${Math.max(1, Math.round((input.firstByteTimeoutMs ?? input.timeoutMs ?? 15_000) / 1000))} s.`);
    if (fault?.as === 'no_reply') {
      if (this.pause) await this.pause(input.firstByteTimeoutMs ?? input.timeoutMs ?? 15_000);
      throw noReply();
    }
    if (fault && fault.as !== 'charged_no_reply' && fault.as !== 'model_404' && fault.as !== 'balance_403') this.faulted(panel, { ...fault, applied: false }, () => undefined);
    const json = (status: number, body: unknown, headers: Record<string, string> = {}): KeyedReply => ({ status, headers: { 'content-type': 'application/json', ...headers }, body });
    const raw = input.key.replace(/^sk-/, '');
    const key = this.visible(panel).find(item => item.key === input.key || item.key.replace(/^sk-/, '') === raw);
    if (!key) return json(401, panel.platform === 'sub2api' ? { code: 'INVALID_API_KEY', message: 'Invalid API key' } : { error: { message: '无效的令牌', type: 'new_api_error' } });
    if (key.expiresAt !== null && key.expiresAt <= this.now()) return json(403, { code: 'API_KEY_EXPIRED', message: 'API key has expired' });
    if (url.pathname === '/v1/sub2api/billing' && panel.kind.platform === 'sub2api') {
      const group = panel.kind.fixture.groups.find(item => item.id === key.groupId);
      if (!group) return json(403, { type: 'error', error: { type: 'permission_error', message: 'API key is not assigned to a group' } });
      const rate = group.personal ?? group.rate;
      return json(200, {
        object: 'sub2api.key_billing', schema_version: 1, billing_scope: 'token', group_rate_multiplier: group.rate, resolved_rate_multiplier: rate, effective_rate_multiplier: rate,
        peak_rate_enabled: false, observed_at: new Date(this.now()).toISOString(), ...(url.searchParams.get('include') === 'group' ? { group_name: group.name, group_description: group.description } : {}),
      });
    }
    // Sub2API's model list for the key's group: what its accounts are set up for (handler/gateway_handler.go Models). It calls no model.
    if (url.pathname === '/v1/models' && input.method === 'GET' && panel.kind.platform === 'sub2api') {
      const group = panel.kind.fixture.groups.find(item => item.id === key.groupId);
      const models = group?.models ?? panel.kind.fixture.plaza?.find(entry => entry.groupId === key.groupId)?.models.map(model => model.name) ?? [];
      return json(200, { object: 'list', data: models.map(id => ({ id, object: 'model', created: 0, owned_by: group?.platform ?? 'sub2api' })) });
    }
    const api = url.pathname === '/v1/messages' ? 'messages' : url.pathname === '/v1/chat/completions' ? 'chat' : null;
    if (!api || input.method !== 'POST') return json(404, { error: { message: 'Not found' } });
    const request = (input.body && typeof input.body === 'object' ? input.body : {}) as Record<string, unknown>;
    const model = typeof request.model === 'string' ? request.model : '';
    const maxTokens = Number.isSafeInteger(request.max_tokens) ? request.max_tokens as number : 0;
    if (maxTokens < 1) return json(400, { error: { message: 'max_tokens is required' } });
    const refusal = panel.kind.platform === 'sub2api' ? sub2apiGatewayRefusal(panel.kind.fixture.groups.find(item => item.id === key.groupId), api) : null;
    if (refusal) return json(refusal.status, refusal.body);
    if (fault?.as === 'balance_403') return json(403, { error: { message: 'Insufficient user balance. Please top up your user balance.', type: 'new_api_error' } });
    if (fault?.as === 'model_404') return json(404, { type: 'error', error: { type: 'not_found_error', message: `Model "${model}" is not supported by any configured account in this group` } });
    const group = panel.kind.platform === 'oneapi' ? panel.kind.fixture.group : key.group ?? 'default';
    if (panel.kind.platform === 'newapi' && !(group in panel.kind.fixture.groups)) return json(403, { error: { message: `该令牌无权使用分组 ${group}`, type: 'new_api_error' } });
    const truth = probeTruth(panel.kind, group, model);
    if (!truth) return json(503, { error: { message: `No available channel for model ${model} under group ${group}`, type: 'new_api_error' } });
    const messages = Array.isArray(request.messages) ? request.messages as Array<{ content?: unknown }> : [];
    // A message's text: a string, or text blocks (one marked for the cache by `cache_control`).
    const parts = messages.map(message => promptPart(message.content));
    const prompt = parts.map(part => part.text).join(' ');
    const words = prompt.split(/\s+/).filter(Boolean).length;
    // It writes what it was asked for (testPrompt: N numbered lines of about 8 tokens) when its limit leaves room for more; else up to the limit.
    const asked = /Write exactly (\d+) numbered lines/.exec(prompt);
    const askedTokens = asked ? Number(asked[1]) * 8 : null;
    const inputTokens = Math.max(1, words + 8), outputTokens = askedTokens !== null && maxTokens > askedTokens + 8 ? askedTokens : maxTokens;
    // A thinking model on a relay that leaves its thinking out of the reply (zzshu's gemini-3.8-flash, 14 Dec 2026): the text comes at the very end, the reply's usage says 0 output tokens, the row bills them all.
    const hiddenThinking = fault?.as === 'hidden_thinking' && api === 'chat';
    // The prompt cache: a prompt of CACHE_MIN_TOKENS or more is cached, OpenAI-style by itself, Claude-format only when marked.
    // Its text is read from the cache when the same model was sent it within CACHE_TTL_MS; else a Claude-format one writes it.
    // One API keeps no cache figures, so it shows none.
    const cacheKey = `${panel.id}\u0000${model}\u0000${prompt}`;
    const caches = panel.platform !== 'oneapi' && !this.cacheOff.has(panel.id) && words >= CACHE_MIN_TOKENS && (api === 'chat' || parts.some(part => part.marked));
    const hit = caches && (this.promptCache.get(cacheKey) ?? 0) > this.now();
    const cacheRead = hit ? words : 0, cacheWrite = caches && !hit && api === 'messages' ? words : 0;
    const fresh = inputTokens - cacheRead - cacheWrite;
    // What the request costs in the panel's raw unit (Sub2API: balance; New API and One API: quota dollars), and in raw quota.
    let rawCost: number, quota = 0;
    const base = truth.platform === 'sub2api' ? truth.base as { input: number; output: number; cacheRead?: number; cacheWrite?: number } : undefined;
    const cachePrices = base ? { read: base.cacheRead ?? base.input * FAKE_CACHE_RATIO, write: base.cacheWrite ?? base.input * FAKE_CREATE_CACHE_RATIO } : undefined;
    if (truth.platform === 'sub2api') rawCost = (fresh * truth.base.input + cacheRead * cachePrices!.read + cacheWrite * cachePrices!.write + outputTokens * truth.base.output) / 1e6 * truth.multiplier;
    else if (truth.platform === 'newapi') {
      quota = truth.perCall ? Math.round(truth.perCall * truth.group * QUOTA_PER_UNIT)
        : Math.round((fresh + cacheRead * FAKE_CACHE_RATIO + cacheWrite * FAKE_CREATE_CACHE_RATIO + outputTokens * truth.completion) * truth.ratio * truth.group);
      rawCost = quota / QUOTA_PER_UNIT;
    } else {
      quota = Math.ceil((inputTokens + outputTokens * truth.completion) * truth.ratio * truth.group);
      rawCost = quota / QUOTA_PER_UNIT;
    }
    // Sub2API: a soft cap, checked before the request against what was billed. New API and One API: what is left must cover it.
    if (panel.platform === 'sub2api' && key.quota > 0 && key.used >= key.quota) return json(429, { code: 'API_KEY_QUOTA_EXHAUSTED', message: 'API key quota exhausted' });
    if (panel.platform !== 'sub2api' && !key.unlimited && key.quota - key.used < quota) return json(403, { error: { message: 'token quota is not enough', type: 'new_api_error' } });
    if (this.firstByteMs && this.pause) await this.pause(this.firstByteMs(input.url));
    if (fault?.as !== 'charged_no_reply') input.onFirstByte?.();
    panel.spentRaw += rawCost;
    if (caches) {
      // Expired prompts are dropped as new ones come, so a long demo session does not keep every prompt it was sent.
      for (const [key, until] of this.promptCache) if (until <= this.now()) this.promptCache.delete(key);
      this.promptCache.set(cacheKey, this.now() + CACHE_TTL_MS);
    }
    const requestId = randomUUID();
    const at = this.now();
    // A row that shows only later: the key's counter moves with it.
    const use = panel.platform === 'sub2api' ? rawCost : quota;
    if (fault?.appearAfterMs) panel.lateUse.push({ keyId: key.id, amount: use, at: at + fault.appearAfterMs }); else key.used += use;
    const rowId = panel.nextLog++;
    if (this.logsOff.has(panel.id)) { /* Charged, but no row is written. */ } else if (truth.platform === 'sub2api') {
      const inputCost = fresh * truth.base.input / 1e6, outputCost = outputTokens * truth.base.output / 1e6;
      const readCost = cacheRead * cachePrices!.read / 1e6, writeCost = cacheWrite * cachePrices!.write / 1e6;
      panel.logs.unshift({
        id: rowId, api_key_id: key.id, request_id: `client:${requestId}`, model, group_id: key.groupId, group: { id: key.groupId, name: group },
        api_key: { id: key.id, name: key.name }, input_tokens: fresh, output_tokens: outputTokens, cache_creation_tokens: cacheWrite, cache_read_tokens: cacheRead,
        input_cost: inputCost, output_cost: outputCost, cache_creation_cost: writeCost, cache_read_cost: readCost, total_cost: inputCost + outputCost + readCost + writeCost,
        actual_cost: rawCost, rate_multiplier: truth.multiplier, billing_mode: 'token', stream: request.stream === true, created_at: new Date(at).toISOString(),
        // The path the request came in through, as Sub2API's own usage rows give it (dto/types.go UsageLog).
        inbound_endpoint: url.pathname,
      });
    } else if (truth.platform === 'newapi') {
      panel.logs.unshift({
        id: rowId, created_at: Math.floor(at / 1000), type: 2, content: '', token_name: key.name, token_id: key.id, model_name: model, quota,
        // Cached tokens count inside `prompt_tokens`, except on Claude-format requests (`claude`), as New API logs them.
        prompt_tokens: api === 'messages' ? fresh : inputTokens, completion_tokens: outputTokens, group, request_id: `req_${rowId.toString(36)}`, is_stream: request.stream === true,
        other: JSON.stringify({
          ...(truth.perCall ? { model_ratio: 0, group_ratio: truth.group, completion_ratio: 0, model_price: truth.perCall } : { model_ratio: truth.ratio, group_ratio: truth.group, completion_ratio: truth.completion, model_price: -1 }),
          ...(cacheRead ? { cache_tokens: cacheRead, cache_ratio: FAKE_CACHE_RATIO } : {}),
          ...(cacheWrite ? { cache_creation_tokens: cacheWrite, cache_creation_ratio: FAKE_CREATE_CACHE_RATIO } : {}),
          ...(api === 'messages' ? { claude: true } : {}),
        }),
      });
    } else {
      const two = (value: number) => value.toFixed(2);
      panel.logs.unshift({
        id: rowId, token_id: key.id, created_at: Math.floor(at / 1000), type: 2, content: `倍率：${two(truth.ratio)} × ${two(truth.group)} × ${two(truth.completion)}`,
        token_name: key.name, model_name: model, quota, prompt_tokens: inputTokens, completion_tokens: outputTokens,
      });
    }
    // Served and charged, but the reply never arrives; its row may show only later.
    if (fault?.appearAfterMs) panel.hiddenUntil.set(rowId, at + fault.appearAfterMs);
    if (fault?.as === 'charged_no_reply') throw noReply();
    const headers: Record<string, string> = panel.platform === 'sub2api' ? { 'x-client-request-id': requestId } : {};
    // The usage a reply gives: Claude's input leaves the cache out and names it apart; OpenAI's counts it in and names what was cached.
    const claudeUsage = `"input_tokens":${fresh},"cache_read_input_tokens":${cacheRead},"cache_creation_input_tokens":${cacheWrite}`;
    const chatUsage = { prompt_tokens: inputTokens, completion_tokens: hiddenThinking ? 0 : outputTokens, total_tokens: inputTokens + (hiddenThinking ? 0 : outputTokens), ...(caches ? { prompt_tokens_details: { cached_tokens: cacheRead } } : {}) };
    if (request.stream === true) {
      const text = api === 'messages'
        ? `event: message_start\ndata: {"type":"message_start","message":{"model":"${model}","usage":{${claudeUsage},"output_tokens":1}}}\n\n`
          + 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
          + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n'
          + `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":${outputTokens}}}\n\n`
          + 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
        : `data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\ndata: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[],"usage":${JSON.stringify(chatUsage)}}\n\ndata: [DONE]\n\n`;
      // The first token arrives, then the rest at the panel's speed.
      const cut = text.indexOf(api === 'messages' ? 'event: message_delta' : hiddenThinking ? 'data: {"choices":[{"delta":{"content":"ok"' : 'data: {"choices":[]');
      input.onChunk?.(text.slice(0, cut));
      if (this.tokensPerSec && this.pause) await this.pause(outputTokens / this.tokensPerSec * 1000);
      input.onChunk?.(text.slice(cut));
      return { status: 200, headers: { 'content-type': 'text/event-stream', ...headers }, body: text };
    }
    return json(200, api === 'messages'
      ? { id: `msg_${rowId}`, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'max_tokens', usage: { input_tokens: fresh, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, output_tokens: outputTokens } }
      : { id: `chatcmpl-${rowId}`, object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'length' }], usage: chatUsage }, headers);
  }
}

/** The fake providers cache a prompt of this many tokens or more (OpenAI's minimum; Claude's is 512 to 4,096 by model). */
const CACHE_MIN_TOKENS = 1_024;
/** A cached prompt is kept this long after its last use (Claude's 5-minute cache). */
const CACHE_TTL_MS = 5 * 60_000;
/** What a cache read and a cache write cost against the input price, where the fixture names no cache price (Claude's 0.1× and 1.25×). */
const FAKE_CACHE_RATIO = 0.1;
const FAKE_CREATE_CACHE_RATIO = 1.25;

/** A message's text, and whether a block of it is marked for the cache: a string, or Claude-style text blocks. */
function promptPart(content: unknown): { text: string; marked: boolean } {
  if (typeof content === 'string') return { text: content, marked: false };
  if (!Array.isArray(content)) return { text: '', marked: false };
  const blocks = content.filter((block): block is { type?: unknown; text?: unknown; cache_control?: unknown } => Boolean(block) && typeof block === 'object');
  return {
    text: blocks.map(block => typeof block.text === 'string' ? block.text : '').join(' '),
    marked: blocks.some(block => Boolean(block.cache_control)),
  };
}
