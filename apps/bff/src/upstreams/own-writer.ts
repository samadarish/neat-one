import type { Difference, StepState } from '@kineticrouter/portal-contract/upstreams';
import { Sub2ApiError } from '@kineticrouter/sub2api-client';
import { accountServes, canSchedule, finite, hostOf, list, originOf, ownAccountOf, ownStatusOf, pageOf, record, servesModel, text, type OwnStatus } from '@kineticrouter/upstream-client';
import { OwnSessionExpired, SIMPLE_MODE_MESSAGE, UpstreamsError, changeErrors } from './errors.js';
import { ownPath } from './own-gateway.js';
import {
  isWireId, refTo, resolveRef, resolveSymbols, scrub, toWireId,
  type CheckResult, type HandlerRegistry, type IdOrRef, type Keeper, type Op, type OpHandler, type OpOutcome,
  type OwnCreateAccountOp, type OwnDeleteAccountOp, type OwnSetGroupRoutingOp, type OwnSetSchedulableOp, type OwnUpdateAccountOp,
  type OwnWire, type Refusal, type RoutingKeyChange, type RunContext, type StepRecord,
} from './ops.js';
import { panelReason } from './panel-session.js';

/**
 * The handlers of every `own.*` op on your Sub2API (design 4.1, 4.6, 7.4),
 * over an OwnWire (the admin's session in live mode, FakeSub2Api in demo mode
 * and tests). For each op:
 * - `check` reads the object fresh and compares values: equal to the op's
 *   `before` → 'send'; already equal to its `after` → 'already' (nothing is
 *   sent, C26); anything else → the differences (stop). A read that fails is
 *   one difference with field `read` (nothing was sent). It throws only
 *   OwnSessionExpired;
 * - `send` makes exactly one request with the exact body of 4.1 (ids as JSON
 *   integers, C25), then reads the object back: `done` when it reads as
 *   planned, else `unknown`. A reply that fails is classified by Sub2API's
 *   `reason` (panelReason), never by `code` alone (C30). Nothing is retried;
 * - `readBack` (after an unknown outcome) reads what really happened: a
 *   create is looked for by its exact name, and counts as not made only 60
 *   seconds after it was sent (7.4);
 * - `inverse` builds the ops that take one step back, as plan.ts
 *   `inverseOps` does for the whole change.
 * Reads before and after a write are single-object reads that keep the raw
 * Sub2ApiError (4.0): they never go through ownReadError.
 *
 * own.createAccount: a `check` that finds an account with the op's name
 * already made by an earlier try of this change (same platform, host and
 * group) answers 'send', and `send` then adopts it as `done` with its id
 * without a request (a check result cannot carry the id the later steps need).
 */
export type OwnHandlers = Pick<HandlerRegistry, 'own.createAccount' | 'own.setSchedulable' | 'own.updateAccount' | 'own.setGroupRouting' | 'own.deleteAccount'>;

/** `ownOrigin`: your Sub2API's origin, where an account create sends the new key; it must be one of the key's sealed origins (section 9). */
export type OwnHandlerOptions = { ownOrigin?: string };

/** What a done own.createAccount step keeps as `after`: the account as read back right after it was made (no secret). The executor keeps these as the made item's values as created (5.3 undo step 1). */
export type CreatedAccountRead = {
  id: string; name: string; platform: string; groupIds: string[]; baseUrl: string | null; modelMapping: Record<string, string>;
  priority: number; concurrency: number; loadFactor: number | null; schedulable: boolean; expiresAt: string | null;
};

/** What a done own.setGroupRouting step keeps as `before` and `after`: the group's whole Model Routing as read just before and just after its write (7.8). */
export type RoutingRead = { modelRouting: Record<string, string[]>; enabled: boolean };

/** How long a create that cannot be found counts as "not found yet" before it counts as not made (7.4; Sub2API's idempotency window is 30 s). */
export const CREATE_SETTLE_MS = 60_000;

type Json = Record<string, unknown>;
type Secrets = Array<string | null | undefined>;
type NotDone = Exclude<OpOutcome, { state: 'done' }>;

/** Reasons that say the thing a write named is not there (4.6 "gone"). */
const NOT_FOUND = new Set(['ACCOUNT_NOT_FOUND', 'GROUP_NOT_FOUND']);
/** Reasons whose write may or may not have been carried out. */
const MAYBE_WRITTEN = new Set(['IDEMPOTENCY_IN_PROGRESS', 'IDEMPOTENCY_STORE_UNAVAILABLE']);
/** The credential keys a bulk-update from this dashboard may set (never a key). */
const BULK_KEYS = new Set(['base_url', 'model_mapping']);
/** Group fields that change on their own (counters) or with every write (`updated_at`). */
const MOVING_GROUP_FIELD = /^(updated_at|.*_count)$/;

const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => isObject(item)
  ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
  : item) ?? 'undefined';
const sameSet = (left: string[], right: string[]) => {
  const a = [...new Set(left)].sort(), b = [...new Set(right)].sort();
  return a.length === b.length && a.every((item, index) => item === b[index]);
};
const sameIds = (left: string[] | null, right: string[] | null) => left === null || right === null ? left === right : sameSet(left, right);
const sameMapping = (left: Record<string, string>, right: Record<string, string>) => canonical(left) === canonical(right);

const idsText = (ids: string[] | null) => ids === null ? 'no rule' : ids.length ? ids.join(', ') : 'an empty list';
const onOff = (value: boolean) => value ? 'on' : 'off';
const mappingText = (mapping: Record<string, string>) => {
  const entries = Object.entries(mapping).sort(([left], [right]) => left < right ? -1 : 1);
  return entries.length ? entries.map(([from, to]) => from === to ? from : `${from} → ${to}`).join(', ') : 'every model';
};
const diff = (object: string, field: string, expected: string, now: string): Difference => ({ object, field, expected, now });

/** What your Sub2API said, for a message: status, reason and its words (scrubbed by the caller). */
function said(error: unknown): string {
  if (error instanceof Sub2ApiError) {
    const reason = panelReason(error);
    return `${error.status}${reason ? ` ${reason}` : ''}: ${error.message}`;
  }
  return error instanceof Error ? error.message : 'no readable reply';
}

// ---------------------------------------------------------------- Replies (design 4.6)

/**
 * How a failed write is taken (design 4.6), read by Sub2API's `reason`
 * (panelReason: `reason`, else a word in `code`), never by `code` alone:
 * - not sent (`failed`, `notSent`): 401, 403, 423 (compliance) and 429 from
 *   the middleware, and reason IDEMPOTENCY_RETRY_BACKOFF: the handler never ran;
 * - refused (`failed`, definite): 400 validation, 404 ACCOUNT_NOT_FOUND or
 *   GROUP_NOT_FOUND (except on a create), 409 (mixed channel, an
 *   Idempotency-Key reused with another body, a name taken), other 4xx;
 * - not known (`unknown`, read back next): a create's 404 GROUP_NOT_FOUND
 *   (the account is made before its group is bound, C4), reasons
 *   IDEMPOTENCY_IN_PROGRESS and IDEMPOTENCY_STORE_UNAVAILABLE, any 5xx, a
 *   timeout, a lost connection, an unreadable reply, and any 404 without a
 *   known reason (a proxy, or a page that is not Sub2API).
 * OwnSessionExpired (your session ended, live mode) is thrown on: the
 * executor records the step as not sent and passes the 401 on (7.1).
 * Messages are scrubbed of `secrets` and keys, then cut to 200 characters.
 */
export function classifyOwnFailure(error: unknown, options: { create?: boolean; secrets?: Secrets } = {}): NotDone {
  if (error instanceof OwnSessionExpired) throw error;
  const secrets = options.secrets ?? [];
  const failed = (message: string, notSent: boolean): NotDone => ({ state: 'failed', message: scrub(message, secrets), definite: true, ...(notSent ? { notSent: true } : {}) });
  const unknown = (message: string): NotDone => ({ state: 'unknown', message: scrub(message, secrets) });
  // Refused here before anything was sent (an id Sub2API would not take, a body the guard refuses).
  if (error instanceof UpstreamsError) return failed(error.message, true);
  if (!(error instanceof Sub2ApiError)) return unknown(`Not known whether it was written: no readable reply from your Sub2API (${said(error)}).`);
  const reason = panelReason(error);
  const status = error.status;
  if (reason === 'IDEMPOTENCY_RETRY_BACKOFF') return failed('Not sent: your Sub2API is still in its 5-second pause after an earlier try failed. Press Retry.', true);
  if (reason && MAYBE_WRITTEN.has(reason)) return unknown(`Not known whether it was written: your Sub2API answered ${said(error)}.`);
  if (status >= 500 || status <= 0) return unknown(status === 504 ? 'Not known whether it was written: your Sub2API did not answer in time.' : `Not known whether it was written: your Sub2API answered ${said(error)}.`);
  if (status === 401) return failed('Not sent: your session on your Sub2API ended. Sign in again, then press Retry.', true);
  if (status === 423) return failed(`Not sent: ${changeErrors.complianceRequired().message}`, true);
  if (status === 403) return failed(`Not sent: your Sub2API refused this session (${said(error)}).`, true);
  if (status === 429) return failed('Not sent: your Sub2API is limiting requests. Press Retry in a minute.', true);
  if (status === 404) {
    if (options.create && reason === 'GROUP_NOT_FOUND') return unknown('Not known whether it was made: Sub2API makes an account before it puts it in its group, and the group was not found.');
    if (reason && NOT_FOUND.has(reason)) return failed(`Refused: the ${reason === 'ACCOUNT_NOT_FOUND' ? 'account' : 'group'} is no longer on your Sub2API.`, false);
    return unknown(`Not known whether it was written: something answered ${said(error)} without Sub2API's reason (a proxy, or a page that is not Sub2API).`);
  }
  return failed(`Refused by your Sub2API (${said(error)}).`, false);
}

const notReadBack = (foundId?: string): NotDone => ({ state: 'unknown', message: 'Written; not read back (the server was restarting).', ...(foundId ? { foundId } : {}) });
const readBackFailed = (what: string, read: Exclude<Got, { value: Json }>, foundId?: string): NotDone => ({
  state: 'unknown',
  message: scrub('gone' in read ? `Written, but ${what} no longer reads back.` : `Written, but reading ${what} back failed (${said(read.error)}).`),
  ...(foundId ? { foundId } : {}),
});

// ---------------------------------------------------------------- Single-object reads (raw Sub2ApiError kept)

type Got = { value: Json } | { gone: true } | { error: unknown };

async function getOne(wire: OwnWire, path: string, gone: 'ACCOUNT_NOT_FOUND' | 'GROUP_NOT_FOUND'): Promise<Got> {
  try { return { value: record(await wire.request('GET', path)) }; } catch (error) {
    if (error instanceof OwnSessionExpired) throw error;
    // Gone only on Sub2API's own reason: any other 404 says nothing (4.6).
    return error instanceof Sub2ApiError && error.status === 404 && panelReason(error) === gone ? { gone: true } : { error };
  }
}
const getAccount = (ctx: RunContext, id: string) => getOne(ctx.own, ownPath('account', { accountId: id }), 'ACCOUNT_NOT_FOUND');
const getGroup = (ctx: RunContext, id: string) => getOne(ctx.own, ownPath('group', { groupId: id }), 'GROUP_NOT_FOUND');

/** The accounts whose name is exactly `name` (Sub2API's search is a contains match). */
async function findByName(ctx: RunContext, name: string): Promise<{ matches: Json[] } | { error: unknown }> {
  try {
    const reply = await ctx.own.request('GET', ownPath('accountSearch', { search: name }));
    return { matches: pageOf(reply).items.map(record).filter(item => text(item.name) === name) };
  } catch (error) {
    if (error instanceof OwnSessionExpired) throw error;
    return { error };
  }
}

/** An account as read, in the terms the checks use. */
type AccountNow = {
  id: string; name: string; platform: string; baseUrl: string | null; mapping: Record<string, string>; groupIds: string[]; groupNames: string[];
  schedulable: boolean; expires: number | null; autoPause: boolean; hasKey: boolean; credentials: Json; groupSync: boolean;
  status: string; ignoresModelList: boolean;
};
function accountNow(dto: Json): AccountNow {
  const raw = ownAccountOf(dto);
  const credentials = record(dto.credentials);
  const expires = finite(dto.expires_at);
  return {
    id: raw.id, name: raw.name, platform: raw.platform, baseUrl: text(credentials.base_url) || null, mapping: raw.modelMapping ?? {},
    groupIds: raw.groupIds, groupNames: list(dto.groups).map(group => text(record(group).name)).filter(Boolean),
    schedulable: dto.schedulable !== false, expires: expires !== undefined && expires > 0 ? expires : null, autoPause: dto.auto_pause_on_expired !== false,
    hasKey: record(dto.credentials_status).has_api_key === true, credentials, groupSync: raw.groupSync === true,
    status: raw.status, ignoresModelList: raw.ignoresModelList === true,
  };
}
const expiryOf = (account: AccountNow) => account.expires === null ? null : new Date(account.expires * 1000).toISOString();

/** "read back: in kr-trial, expired, paused" / "read back: in kr-trial, schedulable, no expiry" (5.3). */
function accountNote(account: AccountNow, now: number): string {
  const where = account.groupNames.length ? account.groupNames.join(', ') : account.groupIds.length ? account.groupIds.map(id => `group ${id}`).join(', ') : 'no group';
  const expired = account.expires !== null && account.expires * 1000 <= now;
  const paused = !account.schedulable || (expired && account.autoPause);
  const state = expired ? `expired, ${paused ? 'paused' : 'schedulable'}` : `${paused ? 'paused' : 'schedulable'}, ${account.expires === null ? 'no expiry' : `expires ${expiryOf(account)}`}`;
  return `read back: in ${where}, ${state}`;
}

/** The account's groups as planned, or the difference. */
function groupDifference(object: string, planned: string[], account: AccountNow): Difference | null {
  return sameSet(account.groupIds, planned) ? null : diff(object, 'group_ids', planned.join(', ') || 'none', account.groupIds.join(', ') || 'none');
}

/** A Model Routing map as read, ids as text; null when the reply has no `model_routing` (simple mode, A14). */
function routingOf(group: Json): Record<string, string[]> | null {
  if (!('model_routing' in group)) return null;
  return Object.fromEntries(Object.entries(record(group.model_routing)).map(([key, ids]) => [key, list(ids).map(id => text(id)).filter(Boolean)]));
}
/** Keys with an empty list count as absent (Sub2API skips them, group.go:253). */
const withoutEmpty = (map: Record<string, string[]>) => Object.fromEntries(Object.entries(map).filter(([, ids]) => ids.length));

// ---------------------------------------------------------------- Request bodies

/**
 * Throws unless a bulk-update body is exactly `{account_ids: [one positive
 * integer], credentials: {one key}}` with no `filters` and no other key (C29).
 * The key is `base_url` (a web address) or `model_mapping` (never empty: an
 * empty list would mean every model), except with `restoreAll`: the undo of
 * a list this dashboard wrote out in full puts the empty one (every model)
 * back, and only that op passes it.
 */
export function assertBulkUpdateBody(body: unknown, options: { restoreAll?: boolean } = {}): void {
  const refuse = (why: string) => new UpstreamsError(400, 'BULK_UPDATE_REFUSED', `Not sent: a bulk-update from this dashboard changes one setting of one account (${why}).`);
  if (!isObject(body)) throw refuse('the body is not an object');
  if ('filters' in body) throw refuse('it has filters, which would change every matching account');
  const keys = Object.keys(body).sort();
  if (keys.join(',') !== 'account_ids,credentials') throw refuse(`it has ${keys.join(', ') || 'nothing'} instead of account_ids and credentials`);
  const ids = body.account_ids;
  if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== 'number' || !Number.isSafeInteger(ids[0]) || ids[0] <= 0) throw refuse('account_ids must hold exactly one positive whole number');
  const credentials = body.credentials;
  if (!isObject(credentials) || Object.keys(credentials).length !== 1) throw refuse('credentials must hold exactly one key');
  const [name] = Object.keys(credentials) as [string];
  const value = credentials[name];
  if (!BULK_KEYS.has(name)) throw refuse(`${name} is not a setting this dashboard changes this way`);
  if (name === 'base_url' && (typeof value !== 'string' || !/^https?:\/\//i.test(value))) throw refuse('base_url must be a web address');
  if (name === 'model_mapping' && (!isObject(value) || Object.values(value).some(item => typeof item !== 'string'))) throw refuse('a model list must map model names to model names');
  if (name === 'model_mapping' && !Object.keys(value as Json).length && !options.restoreAll) throw refuse('a model list must name at least one model');
}

/** `POST admin/accounts`, exactly as design 4.1 has it. */
function createBody(op: OwnCreateAccountOp, name: string, key: string, groupId: number, changeId: string): Json {
  return {
    name, platform: op.platform, type: 'apikey',
    credentials: { base_url: op.baseUrl, api_key: key, model_mapping: { ...op.modelMapping } },
    notes: `Made by the kineticRouter provider dashboard, change ${changeId}`,
    group_ids: [groupId], priority: op.priority, concurrency: op.concurrency,
    ...(op.loadFactor === null ? {} : { load_factor: op.loadFactor }),
    expires_at: 1, auto_pause_on_expired: true,
    upstream_billing_probe_enabled: op.billingProbe, upstream_billing_group_sync_enabled: false,
  };
}

/** `PUT admin/groups/:id`: the map as read with only the op's keys set or deleted, `{}` when empty, never a key with `[]`, ids as integers. */
function routingBody(op: OwnSetGroupRoutingOp, read: Record<string, string[]>, ctx: RunContext): { model_routing: Record<string, number[]>; model_routing_enabled: boolean } {
  const map: Record<string, number[]> = {};
  for (const [key, ids] of Object.entries(read)) if (!(key in op.keys) && ids.length) map[key] = ids.map(id => toWireId(id));
  for (const [key, change] of Object.entries(op.keys)) {
    if (change.after === null) continue;
    const ids = change.after.map(id => toWireId(ctx.resolve(id)));
    if (ids.length) map[key] = ids;
  }
  return { model_routing: map, model_routing_enabled: op.enabled.after };
}

// ---------------------------------------------------------------- The handlers

/** The `own.*` handlers. */
export function createOwnHandlers(options: OwnHandlerOptions = {}): OwnHandlers {
  /** What a check read, for its send (the group map a routing PUT starts from; an account's credentials; an account to adopt). */
  const kept = new Map<string, Json>();
  const slot = (ctx: RunContext) => `${ctx.changeId}\u0000${ctx.runId}\u0000${ctx.position}`;
  const keep = (ctx: RunContext, value: Json) => {
    kept.set(slot(ctx), value);
    while (kept.size > 64) kept.delete(kept.keys().next().value!);
  };
  const take = (ctx: RunContext) => { const value = kept.get(slot(ctx)); kept.delete(slot(ctx)); return value; };

  /** The account an op names, read fresh; or why it cannot be checked. */
  const readAccountOf = async (op: { accountId: IdOrRef; accountName: string }, ctx: RunContext): Promise<{ id: string; dto: Json; account: AccountNow } | { gone: string } | Difference[]> => {
    let id: string;
    try { id = ctx.resolve(op.accountId); toWireId(id); } catch (error) {
      return [diff(op.accountName, 'id', 'an account id Sub2API accepts', scrub(error instanceof Error ? error.message : 'not known'))];
    }
    const read = await getAccount(ctx, id);
    if ('gone' in read) return { gone: id };
    if ('error' in read) return [diff(op.accountName, 'read', 'a reply from your Sub2API', scrub(said(read.error)))];
    return { id, dto: read.value, account: accountNow(read.value) };
  };
  const gone = (name: string) => [diff(name, 'account', 'on your Sub2API', 'gone')];
  const wireAccount = (op: { accountId: IdOrRef }, ctx: RunContext): { id: string; wire: number } | NotDone => {
    try { const id = ctx.resolve(op.accountId); return { id, wire: toWireId(id) }; } catch (error) {
      return { state: 'failed', message: scrub(`Not sent: ${error instanceof Error ? error.message : 'the account is not known'}`), notSent: true, definite: true };
    }
  };
  const isOutcome = (value: unknown): value is NotDone => isObject(value) && typeof value.state === 'string';

  // -------------------------------------------------------------- own.createAccount

  const identityProblems = (op: OwnCreateAccountOp, account: AccountNow): string[] => [
    ...(account.platform !== op.platform ? [`is on ${account.platform || 'another platform'}`] : []),
    ...(hostOf(account.baseUrl) !== hostOf(op.baseUrl) ? [`points at ${hostOf(account.baseUrl) ?? 'no address'}`] : []),
    ...(!sameSet(account.groupIds, [op.groupId]) ? [`is in ${account.groupIds.length ? account.groupIds.map(id => `group ${id}`).join(', ') : 'no group'} instead of ${op.groupName}`] : []),
  ];
  const createdRead = (account: AccountNow, dto: Json): CreatedAccountRead => ({
    id: account.id, name: account.name, platform: account.platform, groupIds: account.groupIds, baseUrl: account.baseUrl, modelMapping: account.mapping,
    priority: finite(dto.priority) ?? 0, concurrency: finite(dto.concurrency) ?? 0, loadFactor: finite(dto.load_factor) ?? null,
    schedulable: account.schedulable, expiresAt: expiryOf(account),
  });
  /** A made account read back: done when it is as sent and still expired from birth, else unknown (with its id, so Clean up can delete it). */
  const verifyCreated = (op: OwnCreateAccountOp, name: string, dto: Json, ctx: RunContext, lead = ''): OpOutcome => {
    const account = accountNow(dto);
    const problems = [
      ...identityProblems(op, account),
      ...(account.name !== name ? [`is named ${account.name}`] : []),
      ...(!account.hasKey ? ['has no key'] : []),
      ...(account.baseUrl !== op.baseUrl ? [`has base_url ${account.baseUrl ?? 'not set'}`] : []),
      ...(!sameMapping(account.mapping, op.modelMapping) ? [`serves ${mappingText(account.mapping)}`] : []),
      ...(account.expires === null ? ['has no expiry, so it can take traffic now'] : []),
    ];
    if (problems.length) return { state: 'unknown', message: scrub(`Made, but it reads back differently: it ${problems.join('; it ')}.`), foundId: account.id };
    return { state: 'done', result: { id: account.id, name: account.name }, after: createdRead(account, dto), note: `${lead}${accountNote(account, ctx.now())}` };
  };

  const createAccount: OpHandler<OwnCreateAccountOp> = {
    async check(op, ctx): Promise<CheckResult> {
      const name = resolveSymbols(op.name, ctx);
      const read = await getGroup(ctx, op.groupId);
      if ('gone' in read) return [diff(op.groupName, 'group', 'on your Sub2API', 'gone')];
      if ('error' in read) return [diff(op.groupName, 'read', 'a reply from your Sub2API', scrub(said(read.error)))];
      const group = read.value;
      const problems: Difference[] = [];
      if (routingOf(group) === null) problems.push(diff(op.groupName, 'run mode', 'standard', SIMPLE_MODE_MESSAGE));
      if (text(group.status, 'active') !== 'active') problems.push(diff(op.groupName, 'status', 'active', text(group.status)));
      if (text(group.platform) !== op.platform) problems.push(diff(op.groupName, 'platform', op.platform, text(group.platform) || 'not given'));
      if (problems.length) return problems;
      const found = await findByName(ctx, name);
      if ('error' in found) return [diff(name, 'read', 'a reply from your Sub2API', scrub(said(found.error)))];
      if (!found.matches.length) return 'send';
      if (found.matches.length > 1) return [diff(name, 'name', 'not used yet', `${found.matches.length} accounts have it`)];
      const match = found.matches[0]!;
      const off = identityProblems(op, accountNow(match));
      if (off.length) return [diff(name, 'name', 'not used yet', `used by account ${text(match.id)}, which ${off.join(', ')}`)];
      // Made by an earlier try of this change whose reply was lost: send adopts it.
      keep(ctx, { adopt: match });
      return 'send';
    },

    async send(op, ctx): Promise<OpOutcome> {
      const name = resolveSymbols(op.name, ctx);
      const adopt = take(ctx)?.adopt;
      if (isObject(adopt)) return verifyCreated(op, name, adopt, ctx, 'Already on your Sub2API from an earlier try: nothing sent. ');
      let groupId: number;
      try { groupId = toWireId(op.groupId); } catch (error) { return classifyOwnFailure(error); }
      const sealed = await ctx.sealedKey(op.key);
      if (!sealed) return { state: 'failed', message: 'Not sent: the new key is no longer kept, so the account cannot be made with it. Clean up, then set it up again.', notSent: true, definite: true };
      let key: string;
      try {
        key = ctx.keys.open(sealed, { providerId: op.upstreamId, origin: originOf(op.baseUrl) }).key;
        if (options.ownOrigin) ctx.keys.open(sealed, { providerId: op.upstreamId, origin: originOf(options.ownOrigin) });
      } catch {
        return { state: 'failed', message: scrub(`Not sent: the new key was not made for ${originOf(op.baseUrl)}, so it is not sent there.`), notSent: true, definite: true };
      }
      const headers = op.idempotencyKey ? { 'Idempotency-Key': resolveSymbols(op.idempotencyKey, ctx) } : undefined;
      let reply: unknown;
      try { reply = await ctx.own.request('POST', 'admin/accounts', createBody(op, name, key, groupId, ctx.changeId), headers); } catch (error) {
        return classifyOwnFailure(error, { create: true, secrets: [key] });
      }
      // The reply's id is the only source of the account's id.
      const id = text(record(reply).id);
      if (!isWireId(id)) return { state: 'unknown', message: 'Not known whether it was made: the reply had no account id. It is looked for by its name.' };
      if (ctx.draining()) return notReadBack(id);
      const read = await getAccount(ctx, id);
      if (!('value' in read)) return readBackFailed('the new account', read, id);
      return verifyCreated(op, name, read.value, ctx);
    },

    async readBack(op, ctx, sentAt): Promise<OpOutcome> {
      const name = resolveSymbols(op.name, ctx);
      const found = await findByName(ctx, name);
      if ('error' in found) return { state: 'unknown', message: scrub(`Not known yet whether it was made: looking it up failed (${said(found.error)}). Check again.`) };
      if (found.matches.length > 1) return { state: 'unknown', message: scrub(`${found.matches.length} accounts are named ${name}: check them in Sub2API, then Clean up.`) };
      const match = found.matches[0];
      if (match) {
        const account = accountNow(match);
        const off = identityProblems(op, account);
        if (off.length) return { state: 'unknown', message: scrub(`An account named ${name} exists but ${off.join(', ')}: press Clean up.`), foundId: account.id };
        return verifyCreated(op, name, match, ctx, 'Found by its name after the reply was lost. ');
      }
      if (ctx.now() - sentAt < CREATE_SETTLE_MS) return { state: 'unknown', message: 'Not found yet: Check again in a minute.' };
      return { state: 'failed', message: 'Not made: no account with its name appeared within a minute of sending.', definite: false };
    },

    inverse: (step, steps) => inverseOf(step, steps),
  };

  // -------------------------------------------------------------- own.setSchedulable

  const setSchedulable: OpHandler<OwnSetSchedulableOp> = {
    async check(op, ctx): Promise<CheckResult> {
      const read = await readAccountOf(op, ctx);
      if (Array.isArray(read)) return read;
      if ('gone' in read) return gone(op.accountName);
      const groups = groupDifference(op.accountName, op.groupIds, read.account);
      if (groups) return [groups];
      // Already as wanted (the expiry job may have paused it): done without a request (C26).
      return read.account.schedulable === op.after ? 'already' : 'send';
    },

    async send(op, ctx): Promise<OpOutcome> {
      const target = wireAccount(op, ctx);
      if (isOutcome(target)) return target;
      try { await ctx.own.request('POST', `admin/accounts/${target.wire}/schedulable`, { schedulable: op.after }); } catch (error) { return classifyOwnFailure(error); }
      if (ctx.draining()) return notReadBack();
      const read = await getAccount(ctx, target.id);
      if (!('value' in read)) return readBackFailed(op.accountName, read);
      const account = accountNow(read.value);
      if (account.schedulable !== op.after) return { state: 'unknown', message: `Written, but ${op.accountName} reads back ${account.schedulable ? 'schedulable' : 'paused'}.` };
      return { state: 'done', before: op.before, after: account.schedulable, note: accountNote(account, ctx.now()) };
    },

    async readBack(op, ctx): Promise<OpOutcome> {
      const target = wireAccount(op, ctx);
      if (isOutcome(target)) return { state: 'unknown', message: target.message };
      const read = await getAccount(ctx, target.id);
      if (!('value' in read)) return readBackFailed(op.accountName, read);
      const account = accountNow(read.value);
      if (account.schedulable === op.after) return { state: 'done', before: op.before, after: account.schedulable, note: accountNote(account, ctx.now()) };
      return { state: 'failed', message: `Not applied: ${op.accountName} still reads back ${account.schedulable ? 'schedulable' : 'paused'}.`, definite: false };
    },

    inverse: (step, steps) => inverseOf(step, steps),
  };

  // -------------------------------------------------------------- own.updateAccount

  /** The field's value as read, and whether it equals the op's `before` or `after`. */
  const fieldState = (op: OwnUpdateAccountOp, account: AccountNow): { now: string; atBefore: boolean; atAfter: boolean } => {
    switch (op.field) {
      case 'base_url': return { now: account.baseUrl ?? 'not set', atBefore: account.baseUrl === op.before, atAfter: account.baseUrl === op.after };
      case 'model_mapping': return { now: mappingText(account.mapping), atBefore: sameMapping(account.mapping, op.before), atAfter: sameMapping(account.mapping, op.after) };
      case 'expires_at': return { now: expiryOf(account) ?? 'no expiry', atBefore: account.expires !== null, atAfter: account.expires === null };
    }
  };
  const beforeText = (op: OwnUpdateAccountOp) => op.field === 'base_url' ? op.before ?? 'not set' : op.field === 'model_mapping' ? mappingText(op.before) : op.before ?? 'an expiry';
  const readValue = (op: OwnUpdateAccountOp, account: AccountNow): unknown => op.field === 'base_url' ? account.baseUrl : op.field === 'model_mapping' ? account.mapping : expiryOf(account);

  const updateAccount: OpHandler<OwnUpdateAccountOp> = {
    async check(op, ctx): Promise<CheckResult> {
      const read = await readAccountOf(op, ctx);
      if (Array.isArray(read)) return read;
      if ('gone' in read) return gone(op.accountName);
      const groups = groupDifference(op.accountName, op.groupIds, read.account);
      if (groups) return [groups];
      const state = fieldState(op, read.account);
      if (state.atAfter) return 'already';
      if (!state.atBefore) return [diff(op.accountName, op.field, beforeText(op), state.now)];
      keep(ctx, { credentials: read.account.credentials });
      return 'send';
    },

    async send(op, ctx): Promise<OpOutcome> {
      const target = wireAccount(op, ctx);
      if (isOutcome(target)) return target;
      const checked = take(ctx)?.credentials;
      try {
        if (op.field === 'expires_at') {
          await ctx.own.request('PUT', `admin/accounts/${target.wire}`, { expires_at: 0 });
        } else {
          const body = { account_ids: [target.wire], credentials: { [op.field]: op.after } };
          // The empty list (every model) goes only to an undo of a list written out in full, whose check read that list as written.
          assertBulkUpdateBody(body, { restoreAll: op.field === 'model_mapping' && op.restoreAll === true && Object.keys(op.before).length > 0 });
          // `success_ids` also lists ids that do not exist (A11): only the read after it counts.
          await ctx.own.request('POST', 'admin/accounts/bulk-update', body);
        }
      } catch (error) { return classifyOwnFailure(error); }
      if (ctx.draining()) return notReadBack();
      const read = await getAccount(ctx, target.id);
      if (!('value' in read)) return readBackFailed(op.accountName, read);
      const account = accountNow(read.value);
      const state = fieldState(op, account);
      const problems = [
        ...(!state.atAfter ? [`its ${op.field} reads ${state.now}`] : []),
        ...(op.field === 'model_mapping' && op.change === 'remove' ? op.models.filter(model => servesModel(Object.keys(account.mapping), model)).map(model => `it still serves ${model}`) : []),
        ...(op.field !== 'expires_at' && !account.hasKey ? ['it has no key'] : []),
      ];
      if (problems.length) return { state: 'unknown', message: scrub(`Written, but ${op.accountName} reads back differently: ${problems.join('; ')}.`) };
      // The merge keeps every other credential key (account_repo.go:3242): a difference was made by someone else meanwhile.
      const moved = op.field !== 'expires_at' && isObject(checked)
        ? [...new Set([...Object.keys(checked), ...Object.keys(account.credentials)])].filter(key => key !== op.field && canonical(checked[key]) !== canonical(account.credentials[key]))
        : [];
      const note = op.field === 'expires_at' ? accountNote(account, ctx.now()) : `read back: ${op.field} ${state.now}${op.field === 'base_url' ? '; its key and model list kept' : ''}`;
      return {
        state: 'done', before: op.before, after: readValue(op, account), note,
        ...(moved.length ? { warning: `Other settings of ${op.accountName} read back differently (changed by someone else between the two reads?): ${moved.join(', ')}.` } : {}),
      };
    },

    async readBack(op, ctx): Promise<OpOutcome> {
      const target = wireAccount(op, ctx);
      if (isOutcome(target)) return { state: 'unknown', message: target.message };
      const read = await getAccount(ctx, target.id);
      if (!('value' in read)) return readBackFailed(op.accountName, read);
      const account = accountNow(read.value);
      const state = fieldState(op, account);
      if (state.atAfter) return { state: 'done', before: op.before, after: readValue(op, account), note: `read back: ${op.field} ${state.now}` };
      if (state.atBefore) return { state: 'failed', message: scrub(`Not applied: ${op.accountName}’s ${op.field} still reads ${state.now}.`), definite: false };
      return { state: 'unknown', message: scrub(`${op.accountName}’s ${op.field} reads ${state.now}: changed by someone else.`) };
    },

    inverse: (step, steps) => inverseOf(step, steps),
  };

  // -------------------------------------------------------------- own.setGroupRouting

  /** The op's keys with their `after` lists as real ids (refs resolved); throws when a ref made nothing. */
  const resolvedAfter = (op: OwnSetGroupRoutingOp, ctx: RunContext) => Object.fromEntries(Object.entries(op.keys).map(([key, change]) => [key, change.after === null ? null : change.after.map(id => ctx.resolve(id))]));
  /** Whether the read map holds every key at `after` (or `before`), and the switch too. */
  const routingAt = (op: OwnSetGroupRoutingOp, map: Record<string, string[]>, enabled: boolean, after: Record<string, string[] | null>, which: 'before' | 'after') =>
    Object.entries(op.keys).every(([key, change]) => sameIds(map[key] ?? null, which === 'after' ? after[key]! : change.before)) && enabled === op.enabled[which];

  const setGroupRouting: OpHandler<OwnSetGroupRoutingOp> = {
    async check(op, ctx): Promise<CheckResult> {
      const read = await getGroup(ctx, op.groupId);
      if ('gone' in read) return [diff(op.groupName, 'group', 'on your Sub2API', 'gone')];
      if ('error' in read) return [diff(op.groupName, 'read', 'a reply from your Sub2API', scrub(said(read.error)))];
      const map = routingOf(read.value);
      if (map === null) return [diff(op.groupName, 'model_routing', 'present', SIMPLE_MODE_MESSAGE)];
      let after: Record<string, string[] | null>;
      try { after = resolvedAfter(op, ctx); } catch (error) {
        return [diff(op.groupName, 'model_routing', 'accounts made by earlier steps', scrub(error instanceof Error ? error.message : 'not made'))];
      }
      const enabled = read.value.model_routing_enabled === true;
      const problems: Difference[] = [];
      for (const [key, change] of Object.entries(op.keys)) {
        const now = map[key] ?? null;
        if (!sameIds(now, after[key]!) && !sameIds(now, change.before)) problems.push(diff(op.groupName, `model_routing["${key}"]`, idsText(change.before), idsText(now)));
      }
      if (enabled !== op.enabled.after && enabled !== op.enabled.before) problems.push(diff(op.groupName, 'model_routing_enabled', onOff(op.enabled.before), onOff(enabled)));
      if (problems.length) return problems;
      if (routingAt(op, map, enabled, after, 'after')) return 'already';
      keep(ctx, { group: read.value });
      return 'send';
    },

    async send(op, ctx): Promise<OpOutcome> {
      let first = take(ctx)?.group;
      if (!isObject(first)) {
        // Sent without its check (should not happen): check now, so the PUT still starts from a fresh read.
        const checked = await setGroupRouting.check(op, ctx);
        if (checked === 'already') return { state: 'done', note: 'Already so: nothing sent.' };
        if (Array.isArray(checked)) return { state: 'failed', message: 'Not sent: the group changed since the plan.', notSent: true, definite: true, difference: checked };
        first = take(ctx)?.group;
        if (!isObject(first)) return { state: 'failed', message: 'Not sent: the group could not be read just before.', notSent: true, definite: true };
      }
      const map1 = routingOf(first) ?? {};
      let body: ReturnType<typeof routingBody>, after: Record<string, string[] | null>, groupId: number;
      try { body = routingBody(op, map1, ctx); after = resolvedAfter(op, ctx); groupId = toWireId(op.groupId); } catch (error) {
        return error instanceof UpstreamsError ? classifyOwnFailure(error) : { state: 'failed', message: scrub(`Not sent: ${error instanceof Error ? error.message : 'an account is not known'}`), notSent: true, definite: true };
      }
      try { await ctx.own.request('PUT', `admin/groups/${groupId}`, body); } catch (error) { return classifyOwnFailure(error); }
      if (ctx.draining()) return notReadBack();
      const read = await getGroup(ctx, op.groupId);
      if (!('value' in read)) return readBackFailed(op.groupName, read);
      const second = read.value;
      const map2 = routingOf(second);
      if (map2 === null) return { state: 'unknown', message: `Written, but ${op.groupName} reads back without Model Routing. ${SIMPLE_MODE_MESSAGE}` };
      const enabled = second.model_routing_enabled === true;
      if (!routingAt(op, map2, enabled, after, 'after')) {
        const shown = Object.keys(op.keys).map(key => `${key}: ${idsText(map2[key] ?? null)}`).join('; ');
        return { state: 'unknown', message: scrub(`Written, but ${op.groupName} reads back differently: ${shown}; Model Routing ${onOff(enabled)}.`) };
      }
      // Every other key as read in the check, and every other field as before apart from updated_at and counters.
      const others = (map: Record<string, string[]>) => withoutEmpty(Object.fromEntries(Object.entries(map).filter(([key]) => !(key in op.keys))));
      const before = others(map1), now = others(map2);
      const movedKeys = [...new Set([...Object.keys(before), ...Object.keys(now)])].filter(key => !sameIds(before[key] ?? null, now[key] ?? null));
      const movedFields = [...new Set([...Object.keys(first), ...Object.keys(second)])]
        .filter(field => field !== 'model_routing' && field !== 'model_routing_enabled' && !MOVING_GROUP_FIELD.test(field) && canonical(first![field]) !== canonical(second[field]));
      const warnings = [
        ...(movedKeys.length ? [`Changed by someone else between the two reads: ${movedKeys.map(key => `model_routing["${key}"]`).join(', ')}.`] : []),
        ...(movedFields.length ? [`Other settings of ${op.groupName} read back differently: ${movedFields.join(', ')}.`] : []),
      ];
      const routing = (map: Record<string, string[]>, on: boolean): RoutingRead => ({ modelRouting: map, enabled: on });
      const shown = Object.keys(op.keys).map(key => `model_routing["${key}"] ${map2[key] ? `= ${map2[key]!.join(', ')}` : 'removed'}`).join('; ');
      return {
        state: 'done', before: routing(map1, first.model_routing_enabled === true), after: routing(map2, enabled),
        note: `read back: ${shown}; Model Routing ${onOff(enabled)}`,
        ...(warnings.length ? { warning: scrub(warnings.join(' '), [], 400) } : {}),
      };
    },

    async readBack(op, ctx): Promise<OpOutcome> {
      const read = await getGroup(ctx, op.groupId);
      if (!('value' in read)) return readBackFailed(op.groupName, read);
      const map = routingOf(read.value);
      if (map === null) return { state: 'unknown', message: `${op.groupName} reads back without Model Routing. ${SIMPLE_MODE_MESSAGE}` };
      let after: Record<string, string[] | null>;
      try { after = resolvedAfter(op, ctx); } catch (error) { return { state: 'unknown', message: scrub(error instanceof Error ? error.message : 'An account is not known.') }; }
      const enabled = read.value.model_routing_enabled === true;
      if (routingAt(op, map, enabled, after, 'after')) return { state: 'done', after: { modelRouting: map, enabled } satisfies RoutingRead, note: `read back: Model Routing ${onOff(enabled)}, as planned` };
      if (routingAt(op, map, enabled, after, 'before')) return { state: 'failed', message: `Not applied: ${op.groupName}’s Model Routing still reads as before.`, definite: false };
      return { state: 'unknown', message: `${op.groupName}’s Model Routing reads neither as before nor as planned: changed by someone else.` };
    },

    inverse: (step, steps) => inverseOf(step, steps),
  };

  // -------------------------------------------------------------- own.deleteAccount

  const deleteAccount: OpHandler<OwnDeleteAccountOp> = {
    async check(op, ctx): Promise<CheckResult> {
      const read = await readAccountOf(op, ctx);
      if (Array.isArray(read)) return read;
      // Already gone: nothing to send (a DELETE would answer 200 anyway).
      if ('gone' in read) return 'already';
      const { account, id, dto } = read;
      const problems: Difference[] = [];
      if (account.platform !== op.identity.platform) problems.push(diff(op.accountName, 'platform', op.identity.platform, account.platform || 'not given'));
      // An account its create made outside its group (C4) is proved this change's by its notes, besides its name, platform and host.
      if (op.identity.notes && !text(dto.notes).includes(op.identity.notes)) problems.push(diff(op.accountName, 'notes', `naming ${op.identity.notes}`, text(dto.notes) || 'none'));
      if (hostOf(account.baseUrl) !== op.identity.host) problems.push(diff(op.accountName, 'base_url', op.identity.host ?? 'not set', hostOf(account.baseUrl) ?? 'not set'));
      const groups = groupDifference(op.accountName, op.identity.groupIds, account);
      if (groups) problems.push(groups);
      // Group sync renames an account after its provider group (C18): its name is checked only while sync is off.
      if (op.identity.name !== null && !account.groupSync && account.name !== op.identity.name) problems.push(diff(op.accountName, 'name', op.identity.name, account.name));
      if (account.schedulable) problems.push(diff(op.accountName, 'schedulable', 'false (paused first)', 'true'));
      if (problems.length) return problems;
      // Sub2API leaves a deleted account's id in Model Routing (A12): by now no rule may name it.
      let groups2: unknown;
      try { groups2 = await ctx.own.request('GET', ownPath('groups')); } catch (error) {
        if (error instanceof OwnSessionExpired) throw error;
        return [diff('your groups', 'read', 'a reply from your Sub2API', scrub(said(error)))];
      }
      const named = pageOf(groups2).items.map(record).flatMap(group => Object.entries(routingOf(group) ?? {})
        .filter(([, ids]) => ids.includes(id))
        .map(([key, ids]) => diff(text(group.name, `group ${text(group.id)}`), `model_routing["${key}"]`, `without ${op.accountName}`, idsText(ids))));
      return named.length ? named : 'send';
    },

    async send(op, ctx): Promise<OpOutcome> {
      const target = wireAccount(op, ctx);
      if (isOutcome(target)) return target;
      try { await ctx.own.request('DELETE', `admin/accounts/${target.wire}`); } catch (error) { return classifyOwnFailure(error); }
      if (ctx.draining()) return notReadBack();
      // Sub2API answers 200 even for an account that was not there (C14): only a 404 ACCOUNT_NOT_FOUND proves it is gone.
      const read = await getAccount(ctx, target.id);
      if ('gone' in read) return { state: 'done', note: 'read back: gone (404 ACCOUNT_NOT_FOUND)' };
      if ('error' in read) return readBackFailed(op.accountName, read);
      return { state: 'unknown', message: `Deleted, but ${op.accountName} still reads back.` };
    },

    async readBack(op, ctx): Promise<OpOutcome> {
      const target = wireAccount(op, ctx);
      if (isOutcome(target)) return { state: 'unknown', message: target.message };
      const read = await getAccount(ctx, target.id);
      if ('gone' in read) return { state: 'done', note: 'read back: gone (404 ACCOUNT_NOT_FOUND)' };
      if ('error' in read) return { state: 'unknown', message: scrub(`Not known yet whether it is gone: reading it failed (${said(read.error)}).`) };
      return { state: 'failed', message: `Not deleted: ${op.accountName} still reads back.`, definite: false };
    },

    inverse: (step, steps) => inverseOf(step, steps),
  };

  return {
    'own.createAccount': createAccount,
    'own.setSchedulable': setSchedulable,
    'own.updateAccount': updateAccount,
    'own.setGroupRouting': setGroupRouting,
    'own.deleteAccount': deleteAccount,
  };
}

// ---------------------------------------------------------------- Taking one step back

const REVERSIBLE: StepState[] = ['done', 'unknown', 'interrupted'];

/**
 * The ops that take one own step back, the same as plan.ts `inverseOps` gives
 * for that step within the whole change (newest first, the step ops joined
 * give inverseOps' list): a pause of an account this change made comes from
 * its newest switch-on (or, without one, from its create, before its delete);
 * a delete cannot be undone.
 */
function inverseOf(step: StepRecord, steps: StepRecord[]): Op[] | Refusal {
  if (!REVERSIBLE.includes(step.state)) return [];
  const known = steps.map(item => ({ position: item.position, result: item.result?.id ? item.result : item.foundId ? { id: item.foundId } : undefined }));
  const resolve = (id: IdOrRef) => resolveRef(id, known);
  const reversible = steps.filter(item => REVERSIBLE.includes(item.state));
  /** Accounts this change made, by id, with the name their create read back (a pause of one goes by it, as inverseOps names it). */
  const made = new Map(reversible.filter(item => item.op.kind === 'own.createAccount')
    .flatMap(item => { const id = resolve(refTo(item.position)); return id ? [[id, item.result?.name ?? (item.op as OwnCreateAccountOp).name] as const] : []; }));
  /** The reversible switch-ons of an account this change made, newest first. */
  const switchOns = (id: string) => reversible
    .filter(item => item.op.kind === 'own.setSchedulable' && item.op.after && resolve(item.op.accountId) === id)
    .sort((left, right) => right.position - left.position);
  const pause = (id: string, name: string, groupIds: string[]): Op => ({ kind: 'own.setSchedulable', accountId: id, accountName: name, before: true, after: false, groupIds });
  const op = step.op;
  switch (op.kind) {
    case 'own.setSchedulable': {
      const id = resolve(op.accountId);
      if (!id) return { reason: 'The account it paused or switched on is not known.' };
      if (made.has(id)) return op.after && switchOns(id)[0]?.position === step.position ? [pause(id, made.get(id) ?? op.accountName, op.groupIds)] : [];
      return [{ kind: 'own.setSchedulable', accountId: id, accountName: op.accountName, before: op.after, after: op.before, groupIds: op.groupIds, ...(op.before ? {} : { subtractive: true }) }];
    }
    case 'own.updateAccount': {
      const id = resolve(op.accountId);
      if (!id) return { reason: 'The account it changed is not known.' };
      if (made.has(id) || op.field === 'expires_at') return [];
      if (op.field === 'base_url') {
        if (op.before === null) return { reason: `${op.accountName} had no address before.` };
        return [{ kind: 'own.updateAccount', accountId: id, accountName: op.accountName, groupIds: op.groupIds, field: 'base_url', before: op.after, after: op.before }];
      }
      return [{
        kind: 'own.updateAccount', accountId: id, accountName: op.accountName, groupIds: op.groupIds, field: 'model_mapping', before: op.after, after: op.before,
        models: op.models, change: op.change === 'add' ? 'remove' : 'add', ...(op.change === 'add' ? { subtractive: true } : {}),
        ...(op.explicit && !Object.keys(op.before).length ? { restoreAll: true } : {}),
      }];
    }
    case 'own.setGroupRouting': {
      const keys: Record<string, RoutingKeyChange> = {};
      const unknown: string[] = [];
      for (const [key, change] of Object.entries(op.keys)) {
        const after = change.after === null ? null : change.after.map(id => resolve(id));
        if (after?.some(id => !id)) { unknown.push(key); continue; }
        keys[key] = { before: after as string[] | null, after: change.before?.length ? [...change.before] : null };
      }
      if (!Object.keys(keys).length) return { reason: `The rule for ${unknown.join(', ')} names an account that is not known.` };
      return [{ kind: 'own.setGroupRouting', groupId: op.groupId, groupName: op.groupName, keys, enabled: { before: op.enabled.after, after: op.enabled.before }, updatedAt: null }];
    }
    case 'own.createAccount': {
      const id = resolve(refTo(step.position));
      if (!id) return { reason: 'The account was not made, or its id is not known: Check again first.' };
      const name = step.result?.name ?? op.name;
      return [
        ...(switchOns(id).length ? [] : [pause(id, name, [op.groupId])]),
        { kind: 'own.deleteAccount', accountId: id, accountName: name, identity: { platform: op.platform, host: hostOf(op.baseUrl), groupIds: [op.groupId], name: step.result?.name ?? null } },
      ];
    }
    case 'own.deleteAccount':
      return { reason: 'A delete cannot be undone.' };
    default:
      return { reason: 'Not a change to your Sub2API.' };
  }
}

// ---------------------------------------------------------------- Keepers and status

/**
 * Just before the first subtractive op (design 5.2 rule 10): each keeper must
 * still have one account, read fresh, that is in its group, schedulable (an
 * expiry counts) and serves its model. Returns the models left with nothing
 * else serving them (empty: go on). An account that cannot be read does not count.
 */
export async function checkKeepers(keepers: Keeper[], ctx: RunContext): Promise<Difference[]> {
  const left: Difference[] = [];
  for (const keeper of keepers) {
    let serving = false;
    for (const accountId of keeper.accountIds) {
      let id: string;
      try { id = ctx.resolve(accountId); } catch { continue; }
      const read = await getAccount(ctx, id);
      if (!('value' in read)) continue;
      const raw = ownAccountOf(read.value);
      if (raw.groupIds.includes(keeper.groupId) && canSchedule(raw, ctx.now()) && accountServes({ models: Object.keys(raw.modelMapping ?? {}), ignoresModelList: raw.ignoresModelList }, keeper.model)) { serving = true; break; }
    }
    if (!serving) left.push(diff(`group ${keeper.groupId}`, keeper.model, 'served by another account', 'nothing else serving it now'));
  }
  return left;
}

/**
 * Your Sub2API's version, run mode and session binding (design 13.1), from
 * `GET settings/public`, `GET auth/me` and `GET admin/settings` through
 * `wire` (upstream-client ownStatusOf keeps only those three fields). A read
 * that fails leaves its field null.
 */
export async function readOwnStatus(wire: OwnWire): Promise<OwnStatus> {
  const [publicSettings, me, adminSettings] = await Promise.allSettled([
    wire.request('GET', ownPath('publicSettings')), wire.request('GET', ownPath('me')), wire.request('GET', ownPath('adminSettings')),
  ]);
  const value = (result: PromiseSettledResult<unknown>) => result.status === 'fulfilled' ? result.value : undefined;
  return ownStatusOf({ publicSettings: value(publicSettings), me: value(me), adminSettings: value(adminSettings) });
}

/** Whether an op is one of the `own.*` kinds these handlers take. */
export const isOwnOp = (op: Op): op is Extract<Op, { kind: `own.${string}` }> => op.kind.startsWith('own.');
