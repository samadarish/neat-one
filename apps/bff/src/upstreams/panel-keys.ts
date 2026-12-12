import type { Difference, Platform } from '@kineticrouter/portal-contract/upstreams';
import { QUOTA_PER_UNIT, finite, list, record, text } from '@kineticrouter/upstream-client';
import { UpstreamsError } from './errors.js';
import {
  WireError, resolveSymbols, scrub, toWireId,
  type HandlerRegistry, type OpHandler, type OpOutcome, type PanelWire, type ProviderCheckKeyOp, type ProviderCreateKeyOp, type ProviderDeleteKeyOp, type RunContext,
} from './ops.js';
import type { TestRuns } from './probe-live.js';

/**
 * The handlers of `provider.createKey`, `provider.checkKey` and
 * `provider.deleteKey` on Sub2API, New API and One API panels (design 4.2-4.4,
 * 4.6, 7.4), over a PanelWire. Every write is one attempt.
 *
 * - **Create.** Sub2API: the group's id is read from `groups/available` by
 *   name and sent as a JSON integer, with the change's Idempotency-Key; the
 *   reply holds the id and the full key. New API: the group must be one of
 *   `/api/user/self/groups` before anything is sent; the reply holds neither
 *   id nor key, so they are read back from the key list by the exact name
 *   (no time filter: the name carries the change's random id) and revealed
 *   when masked. One API: the reply holds both; there is no group.
 * - The key is **sealed at once** with the origins it may ever go to (your
 *   Sub2API's and the provider's listed addresses at that moment) and never
 *   logged; the step keeps its id, name and last 4 characters.
 * - Before creating, a key with this exact name (a Retry after a lost reply)
 *   is adopted instead of making a second one.
 * - Test keys get a finite spending cap (their share of what is left of the
 *   run's reserved cap, in the panel's units, never below the next request's
 *   estimate; probe-live.ts TestRuns.left) and
 *   a short expiry; the check after the create refuses a key the panel shows
 *   as uncapped (Sub2API reads a quota of 0 as unlimited, C28).
 * - **Check.** Sub2API: `GET keys/:id` (the group id) and, for set-up keys,
 *   `/v1/sub2api/billing` with the key (it works, and names the group).
 *   New API and One API: `GET /api/token/:id`.
 * - **Delete.** Only after the name read now matches; done only when the
 *   panel says it is gone (Sub2API 404 API_KEY_NOT_FOUND; New API and One
 *   API `success:false` or no item).
 * - Replies are classified by the panel's word (`reason`), never `code`
 *   alone. A refused sign-in arrives as PROVIDER_AUTH_REJECTED from the wire
 *   and is recorded "not sent": it never becomes a 401 for the administrator.
 * - Messages from panels are scrubbed of secrets first, then cut.
 */
export type PanelKeyHandlers = Pick<HandlerRegistry, 'provider.createKey' | 'provider.checkKey' | 'provider.deleteKey'>;

/** What the key handlers need besides each step's RunContext. */
export type PanelKeyOptions = {
  /**
   * Where a new key may be sent, read when it is made: the provider's listed
   * API addresses (the preferred one first) and your Sub2API's origin.
   */
  originsOf(upstreamId: string): Promise<{ provider: string[]; own: string | null }>;
  /** Price and speed tests in progress (probe-live.ts): the reserved cap a test key's quota comes from. */
  tests?: TestRuns;
};

/** A read-back that finds no key yet gives `unknown` until this long after sending; then `failed` (design 7.4). */
export const NOT_FOUND_AFTER_MS = 60_000;

const PLATFORM_NAMES: Record<Platform, string> = { sub2api: 'Sub2API', newapi: 'New API', oneapi: 'One API' };
/** The panel's sign-in or limiter refused it before its handler ran. */
const NOT_SENT_REASONS = new Set(['RATE_LIMITED', 'IDEMPOTENCY_RETRY_BACKOFF', 'CLOUDFLARE_CHALLENGE', 'ADDRESS_REFUSED', 'TOKEN_EXPIRED', 'INVALID_TOKEN', 'TOKEN_REVOKED', 'UNAUTHORIZED', 'INVALID_AUTH_HEADER', 'EMPTY_TOKEN', 'USER_NOT_FOUND', 'USER_INACTIVE', 'USER_NOT_ACTIVE', 'BACKEND_MODE', 'SESSION_BINDING_MISMATCH']);
/** The panel's handler refused it: certain, nothing made. */
const REFUSED_REASONS = new Set(['IDEMPOTENCY_KEY_CONFLICT', 'IDEMPOTENCY_KEY_INVALID', 'IDEMPOTENCY_KEY_REQUIRED', 'GROUP_NOT_ALLOWED', 'GROUP_NOT_FOUND', 'API_KEY_COUNT_EXCEEDED', 'API_KEY_CREATE_RATE_LIMITED', 'API_KEY_RATE_LIMITED', 'INSUFFICIENT_PERMISSIONS', 'INVALID_IP_PATTERN']);
/** Not known whether it ran: read back. */
const UNKNOWN_REASONS = new Set(['IDEMPOTENCY_IN_PROGRESS', 'IDEMPOTENCY_STORE_UNAVAILABLE']);

/** The four characters a step and a made item keep of a key. */
export const keyHint = (key: string) => key.slice(-4);

/**
 * What a failed panel request means for its step (design 4.6). `secrets`:
 * values to take out of the message (a key, when one is in play).
 */
export function outcomeOfFailure(error: unknown, secrets: Array<string | null | undefined> = []): FailureOutcome {
  if (error instanceof WireError) {
    const message = scrub(error.message, secrets);
    // Refused before it left this server (a refused address, the wire's own time limit): nothing reached the panel.
    if (error.kind !== 'http') return error.reason === 'ADDRESS_REFUSED' || error.reason === 'NOT_SENT' ? { state: 'failed', message, notSent: true, definite: true } : { state: 'unknown', message };
    const reason = error.reason ?? '';
    if (NOT_SENT_REASONS.has(reason)) return { state: 'failed', message, notSent: true, definite: true };
    if (UNKNOWN_REASONS.has(reason)) return { state: 'unknown', message };
    if (REFUSED_REASONS.has(reason)) return { state: 'failed', message, definite: true };
    // 401: the sign-in check; 429: the limiter. Neither let the handler run.
    if (error.status === 401 || error.status === 429) return { state: 'failed', message, notSent: true, definite: true };
    if (error.status === 400 || error.status === 409 || error.status === 422) return { state: 'failed', message, definite: true };
    // A 403 with the panel's word is its handler's refusal; without one, a page in front of the panel answered.
    if (error.status === 403) return reason ? { state: 'failed', message, definite: true } : { state: 'failed', message, notSent: true, definite: true };
    // 5xx, a 404 without a known reason (a proxy, a web page): not known.
    return { state: 'unknown', message };
  }
  // The dashboard's own refusals (a refused sign-in, a key address refused, an unreadable sealed key): nothing was sent.
  if (error instanceof UpstreamsError && !error.code.startsWith('UPSTREAM_')) return { state: 'failed', message: scrub(error.message, secrets), notSent: true, definite: true };
  return { state: 'unknown', message: error instanceof Error ? scrub(error.message, secrets) : 'The panel’s reply could not be read.' };
}

/** An outcome that is not `done`: what a failed request gives. */
export type FailureOutcome = Exclude<OpOutcome, { state: 'done' }>;

/** A read made before anything is written failed: the step stops, and nothing was sent. */
function readFailed(error: unknown, what: string): OpOutcome {
  const outcome = outcomeOfFailure(error);
  return { state: 'failed', message: `${what}: ${outcome.message}`.slice(0, 200), notSent: true, definite: true };
}

// ---------------------------------------------------------------- Panel reads

/** One key as a panel lists it. `key`: the full key when the panel shows it (null when masked or absent). */
export type PanelKey = {
  id: string; name: string; key: string | null;
  /** Sub2API: the group id; New API: the group name; One API: null. */
  group: string | null;
  /** A finite cap above 0. */
  capped: boolean;
  expires: boolean;
  /** Spent, in the panel's own counter unit (Sub2API: balance; New API and One API: raw quota). */
  used: number | null;
};

const sub2apiKey = (value: unknown): PanelKey => {
  const item = record(value);
  const quota = finite(item.quota) ?? 0;
  return {
    id: text(item.id), name: text(item.name), key: text(item.key) || null, group: item.group_id === null || item.group_id === undefined ? null : text(item.group_id),
    capped: quota > 0, expires: Boolean(text(item.expires_at)), used: finite(item.quota_used) ?? null,
  };
};

const tokenKey = (value: unknown): PanelKey => {
  const item = record(value);
  const expired = finite(item.expired_time) ?? -1;
  const key = text(item.key);
  return {
    id: text(item.id), name: text(item.name), key: /^(sk-)?[A-Za-z0-9]{32,}$/.test(key) ? key : null, group: typeof item.group === 'string' ? item.group : null,
    capped: item.unlimited_quota !== true && (finite(item.remain_quota) ?? 0) >= 1, expires: expired > 0, used: finite(item.used_quota) ?? null,
  };
};

/** A New API or One API envelope's `data`, or the panel's refusal as a WireError. */
function tokenData(reply: unknown, what: string): unknown {
  const envelope = record(reply);
  if (envelope.success !== true) throw new WireError('http', 200, null, `${what}: ${text(envelope.message) || 'the panel refused it'}`);
  return envelope.data;
}

/** The id of a Sub2API provider group, by name, from `groups/available`; null when it is no longer offered. */
export async function sub2apiGroupId(wire: PanelWire, name: string): Promise<string | null> {
  const found = list(await wire.request('GET', '/api/v1/groups/available')).map(record).find(group => text(group.name) === name);
  return found ? text(found.id) || null : null;
}

/** The groups a New API account may put keys in (`/api/user/self/groups`), by name. */
export async function newApiGroupNames(wire: PanelWire): Promise<string[]> {
  const data = tokenData(await wire.request('GET', '/api/user/self/groups'), 'Reading your groups');
  return Array.isArray(data) ? data.map(item => text(record(item).name) || text(item)).filter(Boolean) : Object.keys(record(data));
}

/** New API and One API: raw quota per $1 of the panel's money (`/api/status` quota_per_unit), 500,000 when it does not say. */
export async function quotaPerUnitOf(wire: PanelWire): Promise<number> {
  try {
    const value = finite(record(record(await wire.request('GET', '/api/status')).data).quota_per_unit);
    return value && value > 0 ? value : QUOTA_PER_UNIT;
  } catch { return QUOTA_PER_UNIT; }
}

/** The path of one key on a panel; the id must be a positive integer, so nothing else ever lands in a path. */
const keyPath = (platform: Platform, id: string) => platform === 'sub2api' ? `/api/v1/keys/${toWireId(id)}` : `/api/token/${toWireId(id)}`;

/**
 * What a New API or One API refusal says when the key is not there: GORM's
 * "record not found" (a deleted key is soft-deleted, so it reads the same),
 * or the key or record named as not found or not existing. Anything else (a
 * busy database, a refused permission, a user who is banned or "does not
 * exist") says nothing about the key (4.3, 4.6).
 */
const TOKEN_NOT_FOUND = /^\s*not\s+found\W*$|\b(record|token|key)\s+(was\s+)?not\s+found\b|(token|key|record)\s+does\s+not\s+exist|令牌不存在|记录不存在|令牌未找到/i;

/**
 * One key read by id: the key, `gone` only when the panel positively says it
 * no longer exists (Sub2API 404 API_KEY_NOT_FOUND; New API and One API
 * `success:false` with a not-found message, or a success with no item), else
 * the failure is thrown (a WireError with the panel's words, scrubbed).
 */
export async function readKey(wire: PanelWire, platform: Platform, id: string): Promise<{ key: PanelKey } | { gone: true }> {
  if (platform === 'sub2api') {
    try { return { key: sub2apiKey(await wire.request('GET', keyPath(platform, id))) }; }
    catch (error) {
      if (error instanceof WireError && error.status === 404 && error.reason === 'API_KEY_NOT_FOUND') return { gone: true };
      throw error;
    }
  }
  const envelope = record(await wire.request('GET', keyPath(platform, id)));
  // A refused sign-in never reaches here (the wire throws). New API and One API answer handler errors as HTTP 200 success:false.
  if (envelope.success !== true) {
    const message = text(envelope.message);
    if (TOKEN_NOT_FOUND.test(message)) return { gone: true };
    throw new WireError('http', 200, null, scrub(`The panel did not show the key: ${message || 'it refused the read'}`));
  }
  if (!envelope.data || typeof envelope.data !== 'object') return { gone: true };
  return { key: tokenKey(envelope.data) };
}

/** What a test key has spent so far, in the panel's raw unit (Sub2API: balance; New API and One API: quota ÷ quota_per_unit), or null. */
export async function keySpentRaw(wire: PanelWire, platform: Platform, id: string, quotaPerUnit: number): Promise<number | null> {
  try {
    const read = await readKey(wire, platform, id);
    if (!('key' in read) || read.key.used === null) return null;
    return platform === 'sub2api' ? read.key.used : read.key.used / quotaPerUnit;
  } catch { return null; }
}

/** Keys whose name is exactly `name`, newest first. */
async function keysNamed(wire: PanelWire, platform: Platform, name: string): Promise<PanelKey[]> {
  if (platform === 'sub2api') {
    const data = record(await wire.request('GET', `/api/v1/keys?search=${encodeURIComponent(name)}&page=1&page_size=50`));
    return list(data.items).map(sub2apiKey).filter(key => key.name === name);
  }
  if (platform === 'newapi') {
    // No time filter: the name carries the change's random id (design 4.3).
    const data = tokenData(await wire.request('GET', '/api/token/?p=1&page_size=100'), 'Reading your keys');
    return (Array.isArray(data) ? data : list(record(data).items)).map(tokenKey).filter(key => key.name === name);
  }
  // One API's search is a prefix match: the name is compared exactly here.
  const data = tokenData(await wire.request('GET', `/api/token/search?keyword=${encodeURIComponent(name)}`), 'Reading your keys');
  return list(data).map(tokenKey).filter(key => key.name === name);
}

/** New API v0.12 and later mask listed keys: the full one comes from `POST /api/token/:id/key` (api_key:reveal). */
async function revealed(wire: PanelWire, platform: Platform, item: PanelKey): Promise<string | null> {
  if (item.key) return item.key;
  if (platform !== 'newapi') return null;
  const key = text(record(tokenData(await wire.request('POST', `/api/token/${toWireId(item.id)}/key`), 'Revealing the key')).key);
  return /^(sk-)?[A-Za-z0-9]{32,}$/.test(key) ? key : null;
}

/** How a key is kept: New API and One API keys with `sk-` in front (both panels take it either way). */
const stored = (platform: Platform, key: string) => platform === 'sub2api' || key.startsWith('sk-') ? key : `sk-${key}`;

// ---------------------------------------------------------------- What a create adds to its outcome

/**
 * A created key as the executor keeps it with the step (design 7.7): the made
 * item's fields and the sealed key, written in the same store write as the
 * step result, before the next step. The outcome's `result` stays
 * `{id, name, hint}`; the sealed key and its origins ride along as
 * `sealedKey` and `origins` (what executor.ts reads), and all of it as
 * `created` (createdKeyOf).
 */
export type CreatedKey = {
  keyId: string; keyName: string; keyHint: string; providerGroup: string | null;
  /** The origins sealed with it. */
  origins: string[];
  platform: Platform; purpose: ProviderCreateKeyOp['purpose'];
  /** KeyBox.seal output: for the made item's own column, never inside its data. */
  sealed: string;
};
type CreateOutcome = OpOutcome & { created?: CreatedKey; sealedKey?: string; origins?: string[] };

/** The created key a provider.createKey outcome carries, if any. */
export function createdKeyOf(outcome: OpOutcome): CreatedKey | undefined {
  return (outcome as CreateOutcome).created;
}

// ---------------------------------------------------------------- The handlers

type Memo = { groupId?: string; refused?: boolean; quotaPerUnit?: number };

class KeyHandlers {
  /** Per change and step: what a create learned that its read-back and check reuse (process-local; read again when missing). */
  private readonly memos = new Map<string, Memo>();

  constructor(private readonly options: PanelKeyOptions) {}

  private memo(ctx: Pick<RunContext, 'changeId'>, position: number): Memo {
    const id = `${ctx.changeId}:${position}`;
    let memo = this.memos.get(id);
    if (!memo) {
      memo = {};
      this.memos.set(id, memo);
      // Bounded: a run has at most a few dozen steps; old runs are dropped first.
      if (this.memos.size > 500) this.memos.delete(this.memos.keys().next().value!);
    }
    return memo;
  }

  /** The Sub2API group id of a create (from its memo, else read again). */
  private async groupIdOf(op: { platform: Platform; providerGroup: string | null }, wire: PanelWire, memo: Memo): Promise<string | null> {
    if (op.platform !== 'sub2api' || op.providerGroup === null) return null;
    memo.groupId ??= (await sub2apiGroupId(wire, op.providerGroup)) ?? undefined;
    return memo.groupId ?? null;
  }

  /** Why a found key is not the one this step makes, or null. */
  private mismatch(op: ProviderCreateKeyOp, item: PanelKey, groupId: string | null): string | null {
    if (op.platform === 'sub2api' && groupId !== null && item.group !== groupId) return `it is in another group (id ${item.group ?? 'none'})`;
    if (op.platform === 'newapi' && op.providerGroup !== null && item.group !== op.providerGroup) return `it is in the group “${item.group ?? ''}”, not ${op.providerGroup}`;
    if (op.quota !== 'none' && !item.capped) return 'the panel shows no spending cap on it';
    if (op.expiry !== 'never' && !item.expires) return 'it has no expiry';
    return null;
  }

  /** The key a create made, sealed and recorded. */
  private async made(op: ProviderCreateKeyOp, ctx: RunContext, keyId: string, name: string, key: string, note: string): Promise<CreateOutcome> {
    const origins = await this.options.originsOf(op.upstreamId);
    const allowed = [...origins.provider, ...(origins.own ? [origins.own] : [])];
    const value = stored(op.platform, key);
    const sealed = ctx.keys.seal({ providerId: op.upstreamId, origins: allowed, keyId, key: value });
    const created: CreatedKey = { keyId, keyName: name, keyHint: keyHint(value), providerGroup: op.providerGroup, origins: allowed, platform: op.platform, purpose: op.purpose, sealed };
    if (op.purpose !== 'setup') this.options.tests?.keyMade(ctx.changeId, ctx.position, keyId, name);
    return { state: 'done', result: { id: keyId, name, hint: created.keyHint }, note, created, sealedKey: sealed, origins: allowed };
  }

  /** What a key found by name means: adopted, a stranger that Clean up deletes, or too many. Null when none was found. */
  private async found(op: ProviderCreateKeyOp, ctx: RunContext, wire: PanelWire, name: string, items: PanelKey[], groupId: string | null, note: string): Promise<OpOutcome | null> {
    if (!items.length) return null;
    if (items.length > 1) return { state: 'unknown', message: `${items.length} keys named ${name} exist on ${op.upstreamName}. Delete the extra ones there, then press Check again.` };
    const item = items[0]!;
    const problem = this.mismatch(op, item, groupId);
    if (problem) return { state: 'unknown', message: `A key named ${name} exists on ${op.upstreamName}, but ${problem}. Press Clean up to delete it.`, foundId: item.id };
    let key: string | null;
    try { key = await revealed(wire, op.platform, item); } catch (error) { return { state: 'unknown', message: `The key ${name} exists, but could not be read: ${outcomeOfFailure(error).message}`.slice(0, 200), foundId: item.id }; }
    if (!key) return { state: 'unknown', message: `The key ${name} exists, but the panel does not show it. Press Clean up to delete it.`, foundId: item.id };
    return this.made(op, ctx, item.id, name, key, note);
  }

  /** A test key's cap, in the panel's units: its share of what is left of the run's reserved cap (TestRuns.left). */
  private async testQuota(op: ProviderCreateKeyOp, ctx: RunContext, wire: PanelWire, memo: Memo): Promise<{ body: Record<string, unknown> } | { refused: string }> {
    const tests = this.options.tests;
    const run = tests?.get(ctx.changeId);
    if (!tests || !run) return { refused: 'This test is not running on this server any more, so no key was made.' };
    const quotaPerUnit = op.platform === 'sub2api' ? 1 : memo.quotaPerUnit ??= await quotaPerUnitOf(wire);
    run.quotaPerUnit = quotaPerUnit;
    const budget = await tests.left(ctx.changeId, ctx.position, keyId => keySpentRaw(wire, op.platform, keyId, quotaPerUnit));
    if (!budget) return { refused: 'This test is not running on this server any more, so no key was made.' };
    const tooSmall = { refused: `The budget left (about $${budget.leftUsd.toFixed(4)}) is too small for another request, so no key was made.` };
    if (op.platform === 'sub2api') {
      // decimal(20,8) on the panel: anything that would round to 0 would mean unlimited (C28).
      const quota = Math.floor(budget.leftUsd / budget.usdPerRaw * 1e8) / 1e8;
      const floor = Math.max(budget.floorUsd / budget.usdPerRaw, 0.0001);
      if (!(Number.isFinite(quota) && quota > 0 && quota >= floor)) return tooSmall;
      tests.quotaSet(ctx.changeId, ctx.position, quota * budget.usdPerRaw);
      return { body: { quota } };
    }
    const units = Math.ceil(budget.leftUsd / budget.usdPerRaw * quotaPerUnit);
    const floor = Math.max(Math.ceil(budget.floorUsd / budget.usdPerRaw * quotaPerUnit), 1);
    if (!(Number.isSafeInteger(units) && units >= floor)) return tooSmall;
    tests.quotaSet(ctx.changeId, ctx.position, units / quotaPerUnit * budget.usdPerRaw);
    return { body: { remain_quota: units, unlimited_quota: false } };
  }

  readonly createKey: OpHandler<ProviderCreateKeyOp> = {
    // Everything is read in `send`, so a failed read is recorded with its own words as "not sent".
    check: async () => 'send',

    send: async (op, ctx) => {
      const wire = ctx.panel(op.upstreamId);
      const name = resolveSymbols(op.name, ctx);
      const memo = this.memo(ctx, ctx.position);
      // The reads before the create: the group is still offered.
      let groupId: string | null;
      try {
        groupId = await this.groupIdOf(op, wire, memo);
        if (op.platform === 'sub2api' && op.providerGroup !== null && groupId === null) return groupGone(op);
        if (op.platform === 'newapi' && op.providerGroup !== null && !(await newApiGroupNames(wire)).includes(op.providerGroup)) return groupGone(op);
      } catch (error) { return readFailed(error, `Could not read ${op.upstreamName}’s groups`); }
      // A key with this exact name already there (a Retry after a lost reply) is adopted, never made twice.
      try {
        const adopted = await this.found(op, ctx, wire, name, await keysNamed(wire, op.platform, name), groupId, 'Found from an earlier try: nothing sent.');
        if (adopted) return adopted;
      } catch (error) { return readFailed(error, `Could not read ${op.upstreamName}’s keys`); }
      // A test key's cap.
      let quota: Record<string, unknown> = {};
      if (op.quota !== 'none') {
        let cap: Awaited<ReturnType<KeyHandlers['testQuota']>>;
        try { cap = await this.testQuota(op, ctx, wire, memo); } catch (error) { return readFailed(error, 'Could not work out the key’s spending cap'); }
        if ('refused' in cap) return { state: 'failed', message: cap.refused, notSent: true, definite: true };
        quota = cap.body;
      }
      const now = ctx.now();
      let reply: unknown;
      if (op.platform === 'sub2api') {
        const body = { name, ...(groupId === null ? {} : { group_id: toWireId(groupId) }), ...quota, ...(op.expiry === 'one_day' ? { expires_in_days: 1 } : {}) };
        const headers: Record<string, string> = op.idempotencyKey ? { 'Idempotency-Key': resolveSymbols(op.idempotencyKey, ctx) } : {};
        try { reply = await wire.request('POST', '/api/v1/keys', body, headers); } catch (error) { return outcomeOfFailure(error); }
        const data = record(reply);
        const id = text(data.id), key = text(data.key);
        // The id comes only from the reply; without it (or the key) the read-back decides.
        if (!id || !key) return { state: 'unknown', message: 'The panel’s reply did not include the new key.' };
        return this.made(op, ctx, id, name, key, `Created ${op.quota === 'none' ? 'with no spending limit and no expiry' : 'with its spending cap and a one-day expiry'}.`);
      }
      const expiredTime = op.expiry === 'never' ? -1 : Math.floor(now / 1000) + (op.expiry === 'one_day' ? 86_400 : 7_200);
      const body = op.platform === 'newapi'
        ? { name, group: op.providerGroup ?? '', ...(op.quota === 'none' ? { remain_quota: 0, unlimited_quota: true } : quota), expired_time: expiredTime, model_limits_enabled: false, model_limits: '', allow_ips: '' }
        : { name, ...(op.quota === 'none' ? { remain_quota: 0, unlimited_quota: true } : quota), expired_time: expiredTime };
      try { reply = await wire.request('POST', '/api/token/', body); } catch (error) { return outcomeOfFailure(error); }
      const envelope = record(reply);
      if (envelope.success !== true) {
        // HTTP 200 with success:false is a failure; it is still read back (design 4.3).
        memo.refused = true;
        return { state: 'unknown', message: scrub(`${op.upstreamName} answered: ${text(envelope.message) || 'it refused the key'}`) };
      }
      if (op.platform === 'oneapi') {
        const data = record(envelope.data);
        const id = text(data.id), key = text(data.key);
        if (!id || !key) return { state: 'unknown', message: 'The panel’s reply did not include the new key.' };
        return this.made(op, ctx, id, name, key, 'Created; its id and key came with the reply.');
      }
      // New API answers {success, message} only: the id and the key are read back by the exact name.
      try {
        const done = await this.found(op, ctx, wire, name, await keysNamed(wire, op.platform, name), groupId, 'Created; its id read back from the key list by its name.');
        return done ?? { state: 'unknown', message: `Created, but no key named ${name} is listed yet. Press Check again in a minute.` };
      } catch (error) {
        return { state: 'unknown', message: `Created, but the key list could not be read: ${outcomeOfFailure(error).message}`.slice(0, 200) };
      }
    },

    readBack: async (op, ctx, sentAt) => {
      const wire = ctx.panel(op.upstreamId);
      const name = resolveSymbols(op.name, ctx);
      const memo = this.memo(ctx, ctx.position);
      try {
        const groupId = await this.groupIdOf(op, wire, memo);
        const found = await this.found(op, ctx, wire, name, await keysNamed(wire, op.platform, name), groupId, 'Read back by its name after the reply was lost.');
        if (found) return found;
      } catch (error) {
        return { state: 'unknown', message: `Could not read back: ${outcomeOfFailure(error).message}`.slice(0, 200) };
      }
      const waited = ctx.now() - sentAt;
      if (memo.refused) return { state: 'failed', message: `${op.upstreamName} refused it, and no key named ${name} exists: it was not made.`, definite: false };
      if (waited >= NOT_FOUND_AFTER_MS) return { state: 'failed', message: `No key named ${name} exists ${Math.round(waited / 1000)} s after it was sent: it was not made.`, definite: false };
      return { state: 'unknown', message: `No key named ${name} yet. Press Check again in a minute.` };
    },

    // Its undo is plan.ts inverseOps: the key is deleted after the account that used it.
    inverse: step => {
      const id = step.result?.id ?? step.foundId ?? null;
      if (!id) return { reason: 'The key was not made, or its id is not known: Check again first.' };
      const op = step.op;
      return [{ kind: 'provider.deleteKey', upstreamId: op.upstreamId, upstreamName: op.upstreamName, platform: op.platform, keyId: id, name: step.result?.name ?? op.name }];
    },
  };

  readonly checkKey: OpHandler<ProviderCheckKeyOp> = {
    check: async () => 'send',
    send: (op, ctx) => this.checkKeyNow(op, ctx),
    // A read: it is simply made again.
    readBack: (op, ctx) => this.checkKeyNow(op, ctx),
    inverse: () => [],
  };

  private async checkKeyNow(op: ProviderCheckKeyOp, ctx: RunContext): Promise<OpOutcome> {
    const wire = ctx.panel(op.upstreamId);
    const keyId = ctx.resolve(op.key);
    const stop = (message: string): OpOutcome => ({ state: 'failed', message: message.slice(0, 200), definite: true });
    let item: PanelKey;
    try {
      const read = await readKey(wire, op.platform, keyId);
      if (!('key' in read)) return stop(`${op.upstreamName} no longer has the new key ${resolveSymbols(op.name, ctx)}.`);
      item = read.key;
    } catch (error) { return stop(`Could not check the new key: ${outcomeOfFailure(error).message}`); }
    const notes: string[] = [];
    if (op.platform === 'sub2api' && op.providerGroup !== null) {
      let groupId: string | null;
      try { groupId = await this.groupIdOf(op, wire, this.memo(ctx, op.key.step)); } catch (error) { return stop(`Could not read ${op.upstreamName}’s groups: ${outcomeOfFailure(error).message}`); }
      if (groupId === null || item.group !== groupId) return stop(`The new key is not in ${op.providerGroup} (the panel shows group id ${item.group ?? 'none'}).`);
      notes.push(`in ${op.providerGroup} (id ${groupId})`);
    }
    if (op.platform === 'newapi' && op.providerGroup !== null) {
      if (item.group !== op.providerGroup) return stop(`The new key is in the group “${item.group ?? ''}”, not ${op.providerGroup}.`);
      notes.push(`in ${op.providerGroup}`);
    }
    if (op.capped) {
      // C28: a Sub2API quota of 0 means unlimited. A test key without a finite cap and an expiry is deleted before any request.
      if (!item.capped) return stop('The panel shows no spending cap on the new key, so no test request is sent. It is deleted next.');
      if (!item.expires) return stop('The panel shows no expiry on the new key, so no test request is sent. It is deleted next.');
      notes.push('capped, expires');
    }
    if (op.billing && op.platform === 'sub2api') {
      const billing = await this.billing(op, ctx, wire);
      if ('stop' in billing) return stop(billing.stop);
      notes.push(billing.note);
    }
    return { state: 'done', note: `Read back: ${notes.join('; ') || 'the key exists'}.` };
  }

  /** `/v1/sub2api/billing?include=group` with the new key, at the provider's preferred address: it works, and names the group. */
  private async billing(op: ProviderCheckKeyOp, ctx: RunContext, wire: PanelWire): Promise<{ note: string } | { stop: string }> {
    let address: string | undefined;
    try { address = (await this.options.originsOf(op.upstreamId)).provider[0]; } catch { address = undefined; }
    if (!address) return { stop: 'The provider has no API address to check the key at.' };
    const sealed = await ctx.sealedKey(op.key);
    if (!sealed) return { stop: 'The new key is no longer kept here, so it cannot be checked. Clean up deletes it.' };
    let opened;
    try { opened = ctx.keys.open(sealed, { providerId: op.upstreamId, origin: address }); } catch (error) { return { stop: error instanceof Error ? error.message : 'The new key could not be opened.' }; }
    // As kept, and without `sk-`, in case the reply echoes the bare key.
    const secrets = [opened.key, opened.key.replace(/^sk-/, '')];
    let reply;
    try {
      reply = await wire.withKey({ url: `${address}/v1/sub2api/billing?include=group`, origins: opened.origins, key: opened.key, method: 'GET', headers: { 'accept-language': 'en' }, timeoutMs: 8_000 });
    } catch (error) { return { stop: `The billing check did not answer: ${outcomeOfFailure(error, secrets).message}` }; }
    const body = record(reply.body);
    const said = scrub(text(body.message) || text(record(body.error).message), secrets);
    if (reply.status === 401 || reply.status === 403) return { stop: `The new key does not work: the panel answered ${reply.status}${said ? ` (${said})` : ''}.` };
    if (reply.status !== 200 || body.object !== 'sub2api.key_billing' || Number(body.schema_version) !== 1 || body.billing_scope !== 'token') {
      return { stop: `The billing check did not answer as Sub2API does (HTTP ${reply.status}).` };
    }
    const groupName = text(body.group_name);
    if (groupName && op.providerGroup !== null && groupName !== op.providerGroup) return { stop: `The billing check names the group ${groupName}, not ${op.providerGroup}.` };
    const rate = finite(body.effective_rate_multiplier);
    return { note: `billing check: ${groupName || 'group not named'}${rate === undefined ? '' : ` ×${rate}`}` };
  }

  readonly deleteKey: OpHandler<ProviderDeleteKeyOp> = {
    check: async (op, ctx) => {
      const wire = ctx.panel(op.upstreamId);
      const id = ctx.resolve(op.keyId);
      let read: Awaited<ReturnType<typeof readKey>>;
      try { read = await readKey(wire, op.platform, id); } catch (error) {
        // A read that failed says nothing of the key: the step stops with why, and nothing is sent (Retry or Clean up asks again).
        if (!(error instanceof WireError)) throw error;
        throw new WireError(error.kind, error.status, error.reason, error.status === 429 ? error.message : `The key could not be read first, so nothing was sent: ${outcomeOfFailure(error).message}`);
      }
      if (!('key' in read)) return 'already';
      // The name as made: never delete a key that is not this one (One API deletes for good; an id could come back).
      const name = resolveSymbols(op.name, ctx);
      if (read.key.name !== name) return [{ object: `key ${id} on ${op.upstreamName}`, field: 'name', expected: name, now: read.key.name || '(none)' }] satisfies Difference[];
      return 'send';
    },

    send: async (op, ctx) => {
      const wire = ctx.panel(op.upstreamId);
      const id = ctx.resolve(op.keyId);
      try {
        // New API and One API: success:false may mean it is gone already; the read below says.
        await wire.request('DELETE', keyPath(op.platform, id));
      } catch (error) {
        const gone = error instanceof WireError && error.status === 404 && error.reason === 'API_KEY_NOT_FOUND';
        if (!gone) return outcomeOfFailure(error);
      }
      return this.deletedNow(op, ctx, true);
    },

    readBack: (op, ctx) => this.deletedNow(op, ctx, false),

    inverse: () => ({ reason: 'A delete cannot be undone.' }),
  };

  /** Done only when the panel says the key is gone (design 4.6). */
  private async deletedNow(op: ProviderDeleteKeyOp, ctx: RunContext, justSent: boolean): Promise<OpOutcome> {
    const wire = ctx.panel(op.upstreamId);
    const id = ctx.resolve(op.keyId);
    try {
      const read = await readKey(wire, op.platform, id);
      if (!('key' in read)) return { state: 'done', note: 'Read back: the key is gone.' };
      return { state: 'failed', message: `${op.upstreamName} still lists the key ${resolveSymbols(op.name, ctx)} after the delete.`, definite: justSent };
    } catch (error) {
      return { state: 'unknown', message: `The delete was sent, but could not be confirmed: ${outcomeOfFailure(error).message}`.slice(0, 200) };
    }
  }
}

/** The chosen provider group is no longer offered: nothing was sent. */
function groupGone(op: ProviderCreateKeyOp): OpOutcome {
  return {
    state: 'failed', notSent: true, definite: true,
    message: `${op.upstreamName} no longer offers the group ${op.providerGroup} to you, so no key was made.`,
    difference: [{ object: `${op.upstreamName} group ${op.providerGroup}`, field: 'offered', expected: 'offered to you', now: 'not offered' }],
  };
}

/** The key handlers of the three panel types. */
export function createPanelKeyHandlers(options: PanelKeyOptions): PanelKeyHandlers {
  const handlers = new KeyHandlers(options);
  return { 'provider.createKey': handlers.createKey, 'provider.checkKey': handlers.checkKey, 'provider.deleteKey': handlers.deleteKey };
}

export { PLATFORM_NAMES as panelPlatformNames };
