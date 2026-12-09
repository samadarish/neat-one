import { Sub2ApiError } from '@kineticrouter/sub2api-client';
import { OwnSessionExpired } from '../errors.js';
import type { HttpMethod, OwnWire } from '../ops.js';
import { ownObjects, sampleGroupPreviews, type SampleGroupPreview } from './own.js';

/**
 * A sample Sub2API that answers the admin writes and reads of design 4.1 with
 * Sub2API 0.2.26's semantics (section 12), for demo mode and tests. Nothing is
 * contacted. Paths are relative to `<SUB2API>/api/v1/`, as OwnWire's; it
 * resolves with the envelope's `data` and rejects as the live wire does:
 * Sub2ApiError (status, `code` = the status for handler errors or a word for
 * middleware, `reason`), OwnSessionExpired for a 401.
 *
 * What it keeps of Sub2API (backend/internal/… paths of the 0.2.26 source):
 * - Go-like decoding: a string, a fraction or a bool where an int64 is
 *   expected (`group_ids`, `account_ids`, every `model_routing` list) is 400
 *   "Invalid request" (account_handler.go:2321-2324); unknown fields are
 *   ignored; `null` into a map or pointer means "unchanged";
 * - ids from its own counter; `GET admin/accounts/:id` and the list never show
 *   a key (`credentials_status.has_api_key` instead, dto/credentials_redact.go);
 * - account create: `Schedulable: true` always (admin_account.go:443-444), the
 *   row first and its groups after, so a missing group answers 404
 *   GROUP_NOT_FOUND with the account already made (A4); no group binds to
 *   `<platform>-default` when one exists (A2); `Idempotency-Key` replay, 409
 *   IDEMPOTENCY_KEY_CONFLICT on another body, and a failed create retryable
 *   after 5 s (idempotency.go:70-78, 217-229);
 * - account PUT: credentials replaced by the keys sent plus the stored secret
 *   ones (account_credentials_redact.go:31-52); `expires_at <= 0` clears it;
 * - `POST …/schedulable`: a missing field means false (account_handler.go:2779-2781);
 * - bulk-update: credentials merged at the top level (account_repo.go:3242);
 *   ids that do not exist are reported as success (A11). As a guard it
 *   refuses `filters`, more than one id, a field besides `account_ids` and
 *   `credentials`, or more or fewer than one credential key (C29);
 * - group PUT: `model_routing` replaces the whole map, `null` leaves it,
 *   `{}` clears it (admin_group.go:999-1004); `updated_at` moves on every
 *   group write; simple mode drops routing and answers the short group shape
 *   without `model_routing` (A14);
 * - DELETE answers 200 even for an account already gone, and leaves its id in
 *   every group's `model_routing` (A12);
 * - an expired account with auto-pause on is set unschedulable only when
 *   `tickExpiry()` plays the minute job (account_repo.go:2840-2851);
 * - `GET auth/me` gives `run_mode`, `settings/public` the version,
 *   `admin/settings` `session_binding_enabled`;
 * - `POST admin/accounts/upstream-billing-probe/group-preview` (the group
 *   check, account_upstream_billing_probe.go:96-150): a body of exactly
 *   `{"account_id": <int>}` (the fake refuses draft credentials, which would
 *   carry a key), 404 for a missing account, 400
 *   UPSTREAM_BILLING_PROBE_ACCOUNT_INVALID unless `apikey` on a concrete
 *   platform, then the provider's answer from `groupPreviews` (by account id;
 *   none: no group name, as a provider without the check answers): the
 *   group's name, an empty name, or 502 UPSTREAM_GROUP_PREVIEW_FAILED /
 *   _INVALID. It changes nothing (upstream_billing_probe.go:725).
 * Model lists are stored as sent (`prefix*` entries included); the fake sends
 * no traffic, so it never needs to match them.
 */

/** A fault for the next matching request. `applied`: the write happens although the reply fails. `appearAfterMs`: a create shows up in reads only after this long. */
export type FakeFault = { method?: HttpMethod; path: string | RegExp; as: 'timeout' | '500' | '401' | '423' | '429' | 'html404'; applied: boolean; appearAfterMs?: number };

/** A request the fake received, for tests (bodies as sent; it never sees a real key). */
export type FakeRequest = { method: HttpMethod; path: string; body?: unknown; headers?: Record<string, string>; at: number };

type Json = Record<string, unknown>;
type StoredAccount = { dto: Json; secrets: Json; deleted: boolean; visibleAt: number };
type Idempotent = { fingerprint: string; state: 'done' | 'failed'; data?: unknown; at: number };
/** Which requests a fault or a hook is for: the method (any when left out) and the path, without its query when a string. */
type Match = { method?: HttpMethod; path: string | RegExp };

/** Credential keys Sub2API never shows (service/account_credentials_redact.go:5-15). */
const SENSITIVE = new Set([
  'access_token', 'refresh_token', 'id_token', 'agent_private_key', 'api_key', 'session_key', 'cookie', 'password', 'sso_token', 'sso', 'sso-rw',
  'clearTextPassword', 'aws_secret_access_key', 'aws_session_token', 'service_account_json', 'service_account', 'private_key',
]);
const ACCOUNT_TYPES = ['oauth', 'setup-token', 'apikey', 'upstream', 'bedrock', 'service_account'];
/** Sub2API's concrete platforms (domain/platforms.go:38-50): an `apikey` account on one of them can take the group check. */
const CONCRETE_PLATFORMS = new Set(['anthropic', 'openai', 'gemini', 'antigravity', 'grok', 'kimi', 'zhipu', 'deepseek', 'minimax', 'opencode_go', 'typesafe', 'command_code', 'cline']);
const IDEMPOTENCY_TTL_MS = 24 * 3_600_000;
const IDEMPOTENCY_BACKOFF_MS = 5_000;
const KEPT_REQUESTS = 1_000;

const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const record = (value: unknown): Json => isObject(value) ? value : {};
const clone = <T>(value: T): T => value === undefined ? value : structuredClone(value);
/** What JSON over HTTP would deliver: `undefined` dropped, NaN as null. */
const overWire = (value: unknown): unknown => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => isObject(item)
  ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
  : item);
const bare = (path: string) => path.replace(/^\/+/, '').split('?')[0]!;

/** A handler's refusal, as Sub2API's `response.ErrorFrom` writes it: `{code: <status>, message, reason}`. */
const refuse = (status: number, message: string, reason?: string) => new Sub2ApiError({ status, code: status, message, ...(reason ? { reason } : {}) });
const notFound = (what: 'account' | 'group') => what === 'account' ? refuse(404, 'account not found', 'ACCOUNT_NOT_FOUND') : refuse(404, 'group not found', 'GROUP_NOT_FOUND');
const internal = () => refuse(500, 'internal error');

// ---------------------------------------------------------------- Go-like decoding

const kindOf = (value: unknown) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'object' ? 'object' : typeof value === 'boolean' ? 'bool' : typeof value;
const badField = (struct: string, field: string, type: string, value: unknown) => refuse(400,
  `Invalid request: json: cannot unmarshal ${typeof value === 'number' ? `number ${value}` : kindOf(value)} into Go struct field ${struct}.${field} of type ${type}`);

type FieldType = 'string' | 'int' | 'float' | 'bool' | 'map' | 'int[]' | 'routing';
/**
 * Decodes the fields of `spec` from a JSON body the way encoding/json does
 * into a Go struct: a missing field or `null` is left out (zero value or nil
 * pointer); a value of the wrong JSON type is a 400 "Invalid request".
 */
function decode(body: unknown, struct: string, spec: Record<string, FieldType>): Json {
  if (!isObject(body)) throw refuse(400, `Invalid request: json: cannot unmarshal ${kindOf(body)} into Go value of type admin.${struct}`);
  const out: Json = {};
  const int = (field: string, value: unknown, type = 'int64') => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw badField(struct, field, type, value);
    return value;
  };
  for (const [field, type] of Object.entries(spec)) {
    const value = body[field];
    if (value === undefined || value === null) continue;
    switch (type) {
      case 'string': if (typeof value !== 'string') throw badField(struct, field, 'string', value); out[field] = value; break;
      case 'int': out[field] = int(field, value, 'int'); break;
      case 'float': if (typeof value !== 'number') throw badField(struct, field, 'float64', value); out[field] = value; break;
      case 'bool': if (typeof value !== 'boolean') throw badField(struct, field, 'bool', value); out[field] = value; break;
      case 'map': if (!isObject(value)) throw badField(struct, field, 'map[string]interface {}', value); out[field] = value; break;
      case 'int[]':
        if (!Array.isArray(value)) throw badField(struct, field, '[]int64', value);
        out[field] = value.map(item => item === null ? 0 : int(field, item));
        break;
      case 'routing':
        if (!isObject(value)) throw badField(struct, field, 'map[string][]int64', value);
        out[field] = Object.fromEntries(Object.entries(value).map(([key, ids]) => {
          if (ids === null) return [key, null];
          if (!Array.isArray(ids)) throw badField(struct, field, '[]int64', ids);
          return [key, ids.map(id => int(field, id))];
        }));
        break;
    }
  }
  return out;
}

/** An id in a path, as `strconv.ParseInt` takes it. */
const pathId = (text: string, what: 'account' | 'group') => {
  if (!/^-?[0-9]+$/.test(text) || !Number.isSafeInteger(Number(text))) throw refuse(400, what === 'account' ? 'Invalid account ID' : 'Invalid group ID');
  return Number(text);
};

// ---------------------------------------------------------------- The fake

export class FakeSub2Api implements OwnWire {
  readonly requests: FakeRequest[] = [];
  private readonly now: () => number;
  private runMode: 'standard' | 'simple';
  private readonly version: string;
  private readonly sessionBinding: boolean;
  private readonly accounts = new Map<number, StoredAccount>();
  private readonly groups = new Map<number, Json>();
  private readonly idempotency = new Map<string, Idempotent>();
  private readonly faults: FakeFault[] = [];
  private readonly hooks: Array<Match & { action: () => void }> = [];
  /** What each account's provider answers the group check, by account id. */
  private readonly previews: Map<number, SampleGroupPreview>;
  private nextAccountId: number;
  private changes = 0;

  /**
   * `payloads`: the sample payloads to start from (fixtures/own.ts
   * `ownPayloads` or `ownObjects`, the default; only `groups` and `accounts`
   * are used); `now`: its clock. `nextAccountId`: the first id it hands out
   * (default: above every account it starts with).
   */
  constructor(options: { payloads?: Record<string, unknown>; now?: () => number; runMode?: 'standard' | 'simple'; version?: string; sessionBinding?: boolean; nextAccountId?: number; groupPreviews?: Record<number, SampleGroupPreview> } = {}) {
    this.now = options.now ?? Date.now;
    this.previews = new Map(Object.entries(options.groupPreviews ?? sampleGroupPreviews).map(([id, answer]) => [Number(id), answer]));
    this.runMode = options.runMode ?? 'standard';
    this.version = options.version ?? '0.2.26';
    this.sessionBinding = options.sessionBinding ?? false;
    const payloads = options.payloads ?? ownObjects();
    const at = new Date(this.now()).toISOString();
    const groups = record(payloads.groups).data;
    for (const raw of Array.isArray(groups) ? groups : []) {
      const group = clone(record(raw));
      const id = Number(group.id);
      if (!Number.isSafeInteger(id)) continue;
      const routing = isObject(group.model_routing)
        ? Object.fromEntries(Object.entries(group.model_routing).map(([key, ids]) => [key, (Array.isArray(ids) ? ids : []).map(Number)]))
        : null;
      this.groups.set(id, { status: 'active', model_routing_enabled: false, created_at: at, updated_at: at, ...group, id, model_routing: routing });
    }
    const accounts = record(record(payloads.accounts).data).items;
    for (const raw of Array.isArray(accounts) ? accounts : []) {
      const item = clone(record(raw));
      const id = Number(item.id);
      if (!Number.isSafeInteger(id)) continue;
      const credentials: Json = {}, secrets: Json = {};
      for (const [key, value] of Object.entries(record(item.credentials))) (SENSITIVE.has(key) ? secrets : credentials)[key] = value;
      // The sample says only that a key is there; the fake keeps a stand-in, never a real key.
      for (const [flag, on] of Object.entries(record(item.credentials_status))) if (on === true && flag.startsWith('has_')) secrets[flag.slice(4)] ??= 'sample-key';
      const { credentials_status: _status, groups: _groups, ...dto } = item;
      this.accounts.set(id, {
        dto: {
          notes: null, extra: {}, concurrency: 0, priority: 0, status: 'active', schedulable: true, expires_at: null, auto_pause_on_expired: true, created_at: at, updated_at: at,
          ...dto, id, credentials, group_ids: (Array.isArray(item.group_ids) ? item.group_ids : []).map(Number),
        },
        secrets, deleted: false, visibleAt: 0,
      });
    }
    this.nextAccountId = Math.max(options.nextAccountId ?? 0, ...[...this.accounts.keys()].map(id => id + 1));
  }

  /** Counts every change to its groups and accounts (DemoOwnGateway reads again when it moves). */
  get revision(): number { return this.changes; }

  async request(method: HttpMethod, path: string, body?: unknown, headers?: Record<string, string>): Promise<unknown> {
    const sent = overWire(body);
    this.requests.push({ method, path, ...(body === undefined ? {} : { body: clone(sent) }), ...(headers ? { headers: { ...headers } } : {}), at: this.now() });
    if (this.requests.length > KEPT_REQUESTS) this.requests.splice(0, this.requests.length - KEPT_REQUESTS);
    const fault = this.takeFault(method, path);
    // A refusal by the middleware, or a request that never arrived: the handler does not run.
    if (fault && !fault.applied) throw this.failure(fault);
    let reply: unknown, error: unknown;
    try { reply = this.handle(method, path, sent, headers ?? {}, fault?.appearAfterMs ?? 0); } catch (caught) { error = caught; }
    for (const hook of this.takeHooks(method, path)) hook.action();
    if (fault) throw this.failure(fault);
    if (error) throw error;
    return reply;
  }

  /** The next request matching `fault` fails as it says. */
  failNext(fault: FakeFault): void {
    this.faults.push({ ...fault });
  }

  /** Runs `action` once, right after the next matching request was handled and before it answers (someone editing in Sub2API meanwhile). */
  after(match: Match, action: () => void): void {
    this.hooks.push({ ...match, action });
  }

  /** Sub2API's minute job: expired accounts with auto-pause on are set unschedulable. */
  tickExpiry(now: number = this.now()): void {
    for (const account of this.accounts.values()) {
      const expires = Number(account.dto.expires_at);
      if (account.deleted || !(expires > 0) || expires * 1000 > now || account.dto.auto_pause_on_expired === false || account.dto.schedulable === false) continue;
      account.dto.schedulable = false;
      account.dto.updated_at = new Date(now).toISOString();
      this.changes++;
    }
  }

  /** What the provider of an account answers the group check from now on (`undefined`: no group name). */
  setGroupPreview(id: string | number, answer: SampleGroupPreview | undefined): void {
    if (answer === undefined) this.previews.delete(Number(id)); else this.previews.set(Number(id), answer);
  }

  /** Switches the run mode (`GET auth/me` and the group replies follow it). */
  setRunMode(mode: 'standard' | 'simple'): void {
    this.runMode = mode;
    this.changes++;
  }

  // ---------------------------------------------------------------- Helpers for tests and the demo

  /** One account as `GET admin/accounts/:id` shows it (undefined when gone). */
  account(id: string | number): Json | undefined {
    const stored = this.accounts.get(Number(id));
    return stored && !stored.deleted ? this.render(stored, true) : undefined;
  }

  /** One group as `GET admin/groups/:id` shows it. */
  group(id: string | number): Json | undefined {
    const group = this.groups.get(Number(id));
    return group ? this.renderGroup(group) : undefined;
  }

  /** Whether an account has a key stored (the fake never shows it). */
  hasKey(id: string | number): boolean {
    const stored = this.accounts.get(Number(id));
    return Boolean(stored && typeof stored.secrets.api_key === 'string' && stored.secrets.api_key);
  }

  /** The owner editing an account in Sub2API: top-level fields set, `credentials` merged (non-secret keys). */
  editAccount(id: string | number, patch: Json): void {
    const stored = this.accounts.get(Number(id));
    if (!stored) throw new Error(`FakeSub2Api has no account ${id}`);
    const { credentials, ...rest } = patch;
    Object.assign(stored.dto, clone(rest));
    if (isObject(credentials)) stored.dto.credentials = { ...record(stored.dto.credentials), ...clone(credentials) };
    this.touch(stored);
  }

  /** The owner editing a group in Sub2API: top-level fields set (`model_routing` replaced); `updated_at` moves. */
  editGroup(id: string | number, patch: Json): void {
    const group = this.groups.get(Number(id));
    if (!group) throw new Error(`FakeSub2Api has no group ${id}`);
    Object.assign(group, clone(patch), { updated_at: new Date(this.now()).toISOString() });
    this.changes++;
  }

  /** Removes a group (as if deleted in Sub2API). */
  removeGroup(id: string | number): void {
    this.groups.delete(Number(id));
    this.changes++;
  }

  /**
   * `payloads` with `groups` and `accounts` replaced by this fake's state, as
   * `GET admin/groups/all` and `GET admin/accounts` would answer now: the
   * demo's reads see what the changes wrote here (DemoOwnGateway).
   */
  overlay(payloads: Record<string, unknown>): Record<string, unknown> {
    const items = this.visibleAccounts().map(account => this.render(account, false));
    return {
      ...payloads,
      groups: { code: 0, message: 'success', data: [...this.groups.values()].map(group => this.renderGroup(group)) },
      accounts: { code: 0, message: 'success', data: { items, total: items.length, page: 1, page_size: Math.max(1000, items.length), pages: 1 } },
    };
  }

  // ---------------------------------------------------------------- Requests

  private matches(item: Match, method: HttpMethod, path: string): boolean {
    if (item.method && item.method !== method) return false;
    return typeof item.path === 'string' ? [bare(path), path.replace(/^\/+/, '')].includes(item.path.replace(/^\/+/, '')) : item.path.test(path);
  }

  private takeFault(method: HttpMethod, path: string): FakeFault | undefined {
    const index = this.faults.findIndex(fault => this.matches(fault, method, path));
    return index < 0 ? undefined : this.faults.splice(index, 1)[0];
  }

  private takeHooks(method: HttpMethod, path: string): Array<{ action: () => void }> {
    const found = this.hooks.filter(hook => this.matches(hook, method, path));
    for (const hook of found) this.hooks.splice(this.hooks.indexOf(hook), 1);
    return found;
  }

  /** The error a fault answers with, as the live wire would give it (Sub2ApiClient's own errors for a lost reply). */
  private failure(fault: FakeFault): Error {
    switch (fault.as) {
      case 'timeout': return new Sub2ApiError({ status: 504, code: 'UPSTREAM_TIMEOUT', message: 'The account service took too long to respond.' });
      case '500': return internal();
      case '401': return new OwnSessionExpired(new Sub2ApiError({ status: 401, code: 'TOKEN_EXPIRED', message: 'Token has expired' }));
      case '423': return new Sub2ApiError({ status: 423, code: 'ADMIN_COMPLIANCE_ACK_REQUIRED', message: 'Please read and accept the admin compliance notice first.' });
      case '429': return new Sub2ApiError({ status: 429, code: 'RATE_LIMITED', message: 'Too many requests, please try again later.' });
      case 'html404': return new Sub2ApiError({ status: 404, message: 'Not Found' });
    }
  }

  private handle(method: HttpMethod, path: string, body: unknown, headers: Record<string, string>, appearAfterMs: number): unknown {
    const rawPath = bare(path);
    const query = new URLSearchParams(path.split('?')[1] ?? '');
    const route = `${method} ${rawPath}`;
    let match: RegExpMatchArray | null;
    if (route === 'GET settings/public') return { version: this.version, site_name: 'Sub2API' };
    if (route === 'GET auth/me') return { id: 1, email: 'admin@sub2api.example', username: 'admin', role: 'admin', run_mode: this.runMode };
    if (route === 'GET admin/settings') return { session_binding_enabled: this.sessionBinding };
    if (route === 'GET admin/groups/all') return [...this.groups.values()].map(group => this.renderGroup(group));
    if ((match = rawPath.match(/^admin\/groups\/([^/]+)$/)) && match[1] !== 'all') {
      const id = pathId(match[1]!, 'group');
      if (method === 'GET') return this.renderGroup(this.groupOf(id));
      if (method === 'PUT') return this.updateGroup(id, body);
    }
    if (route === 'GET admin/accounts') return this.list(query);
    if (route === 'POST admin/accounts') return this.create(body, headers, appearAfterMs);
    if (route === 'POST admin/accounts/bulk-update') return this.bulkUpdate(body);
    if (route === 'POST admin/accounts/upstream-billing-probe/group-preview') return this.groupPreview(body);
    if ((match = rawPath.match(/^admin\/accounts\/([^/]+)\/schedulable$/)) && method === 'POST') return this.setSchedulable(pathId(match[1]!, 'account'), body);
    if ((match = rawPath.match(/^admin\/accounts\/([^/]+)$/))) {
      const id = pathId(match[1]!, 'account');
      if (method === 'GET') return this.render(this.accountOf(id), true);
      if (method === 'PUT') return this.updateAccount(id, body);
      if (method === 'DELETE') return this.remove(id);
    }
    // Gin's own 404 is a text page: the client sees no envelope and no reason.
    throw new Sub2ApiError({ status: 404, message: 'Not Found' });
  }

  private groupOf(id: number): Json {
    const group = this.groups.get(id);
    if (!group) throw notFound('group');
    return group;
  }

  private accountOf(id: number): StoredAccount {
    const stored = this.accounts.get(id);
    if (!stored || stored.deleted || stored.visibleAt > this.now()) throw notFound('account');
    return stored;
  }

  private visibleAccounts(): StoredAccount[] {
    const now = this.now();
    return [...this.accounts.values()].filter(account => !account.deleted && account.visibleAt <= now).sort((left, right) => Number(left.dto.id) - Number(right.dto.id));
  }

  /** An account as the admin API shows it: secrets left out, `credentials_status` from them, `group_ids` (and `groups` on detail reads) only when it has any. */
  private render(stored: StoredAccount, detail: boolean): Json {
    const dto = clone(stored.dto);
    const status = Object.fromEntries(Object.entries(stored.secrets).filter(([, value]) => value !== null && value !== undefined && value !== '').map(([key]) => [`has_${key}`, true]));
    if (Object.keys(status).length) dto.credentials_status = status;
    const ids = (dto.group_ids as number[] | undefined) ?? [];
    if (!ids.length) delete dto.group_ids;
    else if (detail) dto.groups = ids.flatMap(id => { const group = this.groups.get(id); return group ? [{ id: group.id, name: group.name, platform: group.platform, status: group.status }] : []; });
    return dto;
  }

  /** A group as the admin API shows it; in simple mode the short shape, with neither `model_routing` nor `rate_multiplier` (group_handler.go:138-166). */
  private renderGroup(group: Json): Json {
    if (this.runMode === 'simple') {
      const { id, name, description, platform, status, i18n, account_count, active_account_count, created_at, updated_at } = group;
      return clone({ id, name, description, platform, status, ...(i18n ? { i18n } : {}), ...(account_count ? { account_count } : {}), ...(active_account_count ? { active_account_count } : {}), sort_order: 0, created_at, updated_at });
    }
    return clone(group);
  }

  private list(query: URLSearchParams): unknown {
    const search = (query.get('search') ?? '').slice(0, 100).toLowerCase();
    const group = query.get('group');
    const page = Math.max(1, Number(query.get('page') ?? 1) || 1);
    const size = Math.max(1, Number(query.get('page_size') ?? 20) || 20);
    const found = this.visibleAccounts().filter(account => {
      const ids = account.dto.group_ids as number[];
      return (!search || String(account.dto.name).toLowerCase().includes(search))
        && (!group || (group === 'ungrouped' ? !ids.length : ids.includes(Number(group))));
    });
    const items = found.slice((page - 1) * size, page * size).map(account => this.render(account, false));
    return { items, total: found.length, page, page_size: size, pages: Math.max(1, Math.ceil(found.length / size)) };
  }

  private touch(stored: StoredAccount): void {
    stored.dto.updated_at = new Date(this.now()).toISOString();
    this.changes++;
  }

  private create(body: unknown, headers: Record<string, string>, appearAfterMs: number): unknown {
    const key = Object.entries(headers).find(([name]) => name.toLowerCase() === 'idempotency-key')?.[1];
    const now = this.now();
    const fingerprint = canonical({ method: 'POST', path: 'admin/accounts', body });
    if (key !== undefined) {
      if (!key || key.length > 128 || !/^[\x21-\x7e]+$/.test(key)) throw refuse(400, 'idempotency key is invalid', 'IDEMPOTENCY_KEY_INVALID');
      let seen = this.idempotency.get(key);
      if (seen && now - seen.at > IDEMPOTENCY_TTL_MS) { this.idempotency.delete(key); seen = undefined; }
      if (seen && seen.fingerprint !== fingerprint) throw refuse(409, 'idempotency key reused with different payload', 'IDEMPOTENCY_KEY_CONFLICT');
      if (seen?.state === 'done') return clone(seen.data);
      if (seen?.state === 'failed' && now - seen.at < IDEMPOTENCY_BACKOFF_MS) throw refuse(409, 'idempotent request is in retry backoff window', 'IDEMPOTENCY_RETRY_BACKOFF');
    }
    const remember = (state: Idempotent['state'], data?: unknown) => { if (key) this.idempotency.set(key, { fingerprint, state, data: clone(data), at: now }); };
    let input: Json;
    try {
      input = decode(body, 'CreateAccountRequest', {
        name: 'string', notes: 'string', platform: 'string', type: 'string', credentials: 'map', extra: 'map', proxy_id: 'int', concurrency: 'int', priority: 'int',
        rate_multiplier: 'float', load_factor: 'int', group_ids: 'int[]', expires_at: 'int', auto_pause_on_expired: 'bool',
        upstream_billing_probe_enabled: 'bool', upstream_billing_group_sync_enabled: 'bool', confirm_mixed_channel_risk: 'bool',
      });
      for (const field of ['name', 'platform', 'type', 'credentials'] as const) {
        const name = `${field[0]!.toUpperCase()}${field.slice(1)}`;
        if (input[field] === undefined || input[field] === '') throw refuse(400, `Invalid request: Key: 'CreateAccountRequest.${name}' Error:Field validation for '${name}' failed on the 'required' tag`);
      }
      if (!ACCOUNT_TYPES.includes(String(input.type))) throw refuse(400, 'Invalid request: Key: \'CreateAccountRequest.Type\' Error:Field validation for \'Type\' failed on the \'oneof\' tag');
      if (input.upstream_billing_group_sync_enabled === true && input.upstream_billing_probe_enabled !== true) throw refuse(400, 'upstream billing group sync requires the billing probe');
      if (typeof input.rate_multiplier === 'number' && input.rate_multiplier < 0) throw refuse(400, 'rate_multiplier must be >= 0');
      if (typeof input.load_factor === 'number' && input.load_factor > 10_000) throw internal();
    } catch (error) {
      remember('failed');
      throw error;
    }
    // The row first (admin_account.go:553), schedulable whatever was asked.
    const id = this.nextAccountId++;
    const at = new Date(now).toISOString();
    const credentials: Json = {}, secrets: Json = {};
    for (const [name, value] of Object.entries(record(input.credentials))) (SENSITIVE.has(name) ? secrets : credentials)[name] = value;
    const extra: Json = { ...record(input.extra) };
    delete extra.upstream_billing_probe; delete extra.upstream_billing_probe_enabled; delete extra.upstream_billing_group_sync_enabled;
    if (input.upstream_billing_probe_enabled === true) extra.upstream_billing_probe_enabled = true;
    if (input.upstream_billing_group_sync_enabled === true) extra.upstream_billing_group_sync_enabled = true;
    const stored: StoredAccount = {
      dto: {
        id, name: input.name, notes: input.notes ?? null, platform: input.platform, type: input.type, credentials, extra,
        proxy_id: input.proxy_id ?? null, concurrency: input.concurrency ?? 0, priority: input.priority ?? 0, rate_multiplier: input.rate_multiplier ?? 1,
        ...(typeof input.load_factor === 'number' && input.load_factor > 0 ? { load_factor: input.load_factor } : {}),
        status: 'active', schedulable: true,
        expires_at: typeof input.expires_at === 'number' && input.expires_at > 0 ? input.expires_at : null,
        auto_pause_on_expired: input.auto_pause_on_expired ?? true,
        group_ids: [], created_at: at, updated_at: at,
      },
      secrets, deleted: false, visibleAt: now + Math.max(0, appearAfterMs),
    };
    this.accounts.set(id, stored);
    this.changes++;
    // Then the groups, in their own step: a missing group fails after the row exists (A4).
    let groupIds = (input.group_ids as number[] | undefined) ?? [];
    if (!groupIds.length) {
      const fallback = [...this.groups.values()].find(group => group.name === `${String(input.platform)}-default` && group.status === 'active');
      groupIds = fallback ? [Number(fallback.id)] : [];
    }
    if (groupIds.some(groupId => !this.groups.has(groupId))) {
      remember('failed');
      throw notFound('group');
    }
    stored.dto.group_ids = [...new Set(groupIds)];
    const data = this.render(stored, true);
    remember('done', data);
    return data;
  }

  private updateAccount(id: number, body: unknown): unknown {
    const input = decode(body, 'UpdateAccountRequest', {
      name: 'string', notes: 'string', type: 'string', credentials: 'map', extra: 'map', proxy_id: 'int', concurrency: 'int', priority: 'int', rate_multiplier: 'float',
      load_factor: 'int', status: 'string', group_ids: 'int[]', expires_at: 'int', auto_pause_on_expired: 'bool',
      upstream_billing_probe_enabled: 'bool', upstream_billing_group_sync_enabled: 'bool', upstream_billing_rate_sync_enabled: 'bool', confirm_mixed_channel_risk: 'bool',
    });
    if (input.status !== undefined && !['active', 'inactive', 'error'].includes(String(input.status))) throw refuse(400, 'Invalid request: Key: \'UpdateAccountRequest.Status\' Error:Field validation for \'Status\' failed on the \'oneof\' tag');
    const stored = this.accountOf(id);
    const groupIds = input.group_ids as number[] | undefined;
    if (groupIds?.some(groupId => !this.groups.has(groupId))) throw notFound('group');
    const dto = stored.dto;
    if (input.name) dto.name = input.name;
    if (input.notes !== undefined) dto.notes = input.notes;
    if (input.type) dto.type = input.type;
    const credentials = record(input.credentials);
    if (Object.keys(credentials).length) {
      // The keys sent, plus each stored secret the request left out: every other key is gone (account_credentials_redact.go:31-52).
      const next: Json = {};
      for (const [name, value] of Object.entries(credentials)) {
        if (SENSITIVE.has(name)) stored.secrets[name] = value; else next[name] = value;
      }
      dto.credentials = next;
    }
    if (input.extra !== undefined) {
      const kept = Object.fromEntries(Object.entries(record(dto.extra)).filter(([name]) => name.startsWith('upstream_billing_')));
      dto.extra = { ...record(input.extra), ...kept };
    }
    for (const field of ['concurrency', 'priority', 'rate_multiplier', 'status', 'auto_pause_on_expired', 'proxy_id'] as const) if (input[field] !== undefined) dto[field] = input[field];
    if (input.load_factor !== undefined) { if (Number(input.load_factor) > 0) dto.load_factor = input.load_factor; else delete dto.load_factor; }
    if (input.expires_at !== undefined) dto.expires_at = Number(input.expires_at) > 0 ? input.expires_at : null;
    if (groupIds) dto.group_ids = [...new Set(groupIds)];
    for (const flag of ['upstream_billing_probe_enabled', 'upstream_billing_group_sync_enabled'] as const) {
      if (input[flag] === undefined) continue;
      const extra = record(dto.extra);
      if (input[flag]) extra[flag] = true; else delete extra[flag];
      dto.extra = extra;
    }
    if (dto.status === 'error') dto.schedulable = false;
    this.touch(stored);
    return this.render(stored, true);
  }

  private setSchedulable(id: number, body: unknown): unknown {
    const input = decode(body, 'SetSchedulableRequest', { schedulable: 'bool' });
    const stored = this.accounts.get(id);
    // The UPDATE matches no row without an error; the read after it answers 404 (account_repo.go:2820-2838).
    if (!stored || stored.deleted) throw notFound('account');
    stored.dto.schedulable = input.schedulable === true;
    this.touch(stored);
    return this.render(stored, true);
  }

  private bulkUpdate(body: unknown): unknown {
    const input = decode(body, 'BulkUpdateAccountsRequest', {
      account_ids: 'int[]', filters: 'map', name: 'string', proxy_id: 'int', concurrency: 'int', priority: 'int', rate_multiplier: 'float', load_factor: 'int',
      status: 'string', schedulable: 'bool', group_ids: 'int[]', credentials: 'map', extra: 'map', upstream_billing_probe_enabled: 'bool', confirm_mixed_channel_risk: 'bool',
    });
    const ids = (input.account_ids as number[] | undefined) ?? [];
    if (!ids.length && input.filters === undefined) throw refuse(400, 'account_ids or filters is required');
    // The guard (C29): this dashboard sends one id and one credential key, nothing else.
    const guard = (why: string) => refuse(400, `FakeSub2Api refuses this bulk-update: ${why}.`, 'FAKE_BULK_GUARD');
    if (isObject(body) && 'filters' in body) throw guard('it has filters, which change every matching account');
    if (ids.length !== 1) throw guard('it must name exactly one account');
    const others = Object.keys(record(body)).filter(name => name !== 'account_ids' && name !== 'credentials');
    if (others.length) throw guard(`it sets ${others.join(', ')} besides the credentials`);
    const credentials = record(input.credentials);
    if (Object.keys(credentials).length !== 1) throw guard('it must set exactly one credential key');
    const id = ids[0]!;
    const stored = this.accounts.get(id);
    if (stored && !stored.deleted) {
      for (const [name, value] of Object.entries(credentials)) {
        if (SENSITIVE.has(name)) stored.secrets[name] = value; else stored.dto.credentials = { ...record(stored.dto.credentials), [name]: value };
      }
      if ('base_url' in credentials || 'api_key' in credentials) stored.dto.extra = { ...record(stored.dto.extra), upstream_billing_probe: null };
      this.touch(stored);
    }
    // Every id asked for is a success, whether or not it exists (A11).
    return { success: 1, failed: 0, success_ids: [id], failed_ids: [], results: [{ account_id: id, success: true }] };
  }

  /** The group check: what the account's provider says its stored key is in. Nothing is stored. */
  private groupPreview(body: unknown): unknown {
    const invalid = () => refuse(400, 'Invalid group preview request');
    if (!isObject(body)) throw invalid();
    const id = body.account_id;
    if (id !== undefined && id !== null && (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0)) throw invalid();
    // The guard: this dashboard asks about a saved account only, never with draft credentials (they would carry a key).
    const others = Object.keys(body).filter(name => name !== 'account_id');
    if (others.length || !(typeof id === 'number' && id > 0)) throw refuse(400, `FakeSub2Api refuses this group preview: it must carry only a saved account's id${others.length ? `, not ${others.join(', ')}` : ''}.`, 'FAKE_PREVIEW_GUARD');
    const stored = this.accountOf(id);
    const { platform, type } = stored.dto;
    if (!(type === 'apikey' && CONCRETE_PLATFORMS.has(String(platform))) && !(platform === 'antigravity' && type === 'upstream')) throw refuse(400, 'account is not an API key account', 'UPSTREAM_BILLING_PROBE_ACCOUNT_INVALID');
    const answer = record(stored.dto.credentials).base_url ? this.previews.get(id) : 'unsupported';
    if (answer === 'failed') throw refuse(502, 'Could not read group information from the upstream', 'UPSTREAM_GROUP_PREVIEW_FAILED');
    if (answer === 'invalid') throw refuse(502, 'Invalid upstream billing response', 'UPSTREAM_GROUP_PREVIEW_INVALID');
    return { group_name: answer && answer !== 'unsupported' ? answer.group : '', group_description: '' };
  }

  private remove(id: number): unknown {
    const stored = this.accounts.get(id);
    if (stored && !stored.deleted) {
      stored.deleted = true;
      stored.dto.group_ids = [];
      this.changes++;
    }
    return { message: 'Account deleted successfully' };
  }

  private updateGroup(id: number, body: unknown): unknown {
    const input = decode(body, 'UpdateGroupRequest', {
      name: 'string', description: 'string', platform: 'string', status: 'string', rate_multiplier: 'float', is_exclusive: 'bool',
      model_routing: 'routing', model_routing_enabled: 'bool',
    });
    const group = this.groupOf(id);
    if (typeof input.rate_multiplier === 'number' && input.rate_multiplier <= 0) throw internal();
    if (input.name) group.name = input.name;
    if (input.description !== undefined) group.description = input.description;
    if (this.runMode === 'standard') {
      for (const field of ['platform', 'status'] as const) if (input[field]) group[field] = input[field];
      for (const field of ['rate_multiplier', 'is_exclusive'] as const) if (input[field] !== undefined) group[field] = input[field];
      // A map replaces the whole map; `null` (left out here) keeps it; `{}` clears it.
      if (input.model_routing !== undefined) group.model_routing = Object.fromEntries(Object.entries(record(input.model_routing)).map(([key, ids]) => [key, ids ?? []]));
      if (input.model_routing_enabled !== undefined) group.model_routing_enabled = input.model_routing_enabled;
    }
    group.updated_at = new Date(this.now()).toISOString();
    this.changes++;
    return this.renderGroup(group);
  }
}
