import { createHash, randomBytes } from 'node:crypto';
import type { ChangeKind, Difference, Platform, StepState } from '@kineticrouter/portal-contract/upstreams';
import { changeErrors } from './errors.js';
import { parseWriteAllow, type WriteAllowEntry } from './config.js';

/**
 * Stage 3's operations: every step of a change is one operation (`Op`), sent
 * as one request (plus the reads before and after it, which belong to the op)
 * and shown as one ChangeStep. Plans (plan.ts) build them; the executor
 * (executor.ts) sends them one by one through a handler per op kind (OpHandler:
 * own-writer.ts for your Sub2API, panel-keys.ts and probe-live.ts for panels)
 * over HTTP-shaped wires, so demo mode and tests run the same handlers on fakes.
 *
 * Ids a step creates are never guessed: a later step names them with a `Ref`
 * to the step that creates them, resolved from that step's stored result.
 * Text known only when a step is sent (the change id in names) is a symbol
 * (SYMBOL), so a preview and the plan rebuilt at apply time hash the same.
 */

// ---------------------------------------------------------------- References and symbols

/** The id the step at position `step` (from 0, in the change's ops) creates, read from its stored result. */
export type Ref = { step: number; field: 'id' };
/** A real id (text, as KR2 keeps every Sub2API id), or a reference to the step that creates it. */
export type IdOrRef = string | Ref;

export const refTo = (step: number): Ref => ({ step, field: 'id' });
export const isRef = (value: unknown): value is Ref => Boolean(value) && typeof value === 'object' && typeof (value as Ref).step === 'number' && (value as Ref).field === 'id';

/**
 * Text known only when a step is sent. `{changeId}`: the change's id (10
 * characters); `{changeId6}`: its first 6. Test-key expiries and quotas are
 * kept as meanings in the op (`expiry`, `quota`) and shown with the symbols
 * `{sendTime+7200}`, `{cap}` and `{quota n}` in the hash (opShape).
 */
export const SYMBOL = { changeId: '{changeId}', changeId6: '{changeId6}', sendTimePlus7200: '{sendTime+7200}', cap: '{cap}' } as const;
export const quotaSymbol = (n: number) => `{quota ${n}}`;

/** Replaces `{changeId}` and `{changeId6}` in a name or Idempotency-Key with the change's id. */
export function resolveSymbols(text: string, values: { changeId: string }): string {
  return text.split(SYMBOL.changeId6).join(values.changeId.slice(0, 6)).split(SYMBOL.changeId).join(values.changeId);
}

/** How a name looks before it is sent: the change id shown as "…". */
export const shownName = (text: string) => text.split(SYMBOL.changeId6).join('…').split(SYMBOL.changeId).join('…');

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
function randomText(length: number): string {
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      // 252 = 7 × 36: values above it would favour the first letters.
      if (byte < 252 && out.length < length) out += ID_ALPHABET[byte % 36];
    }
  }
  return out;
}
/** A change id: 10 random [a-z0-9] (C17). The store refuses a clash, and the caller takes a new one. */
export const newChangeId = () => randomText(10);
/** A run id (apply, retry, undo, check): every write of the run is conditional on it (design 7.6). */
export const newRunId = () => randomText(16);
/** The Idempotency-Key of a create step: `kr-<change id>-s<position>`. */
export const idempotencyKeyFor = (position: number) => `kr-${SYMBOL.changeId}-s${position}`;

/** Lower case letters, digits and single dashes, at most `max` characters (no dash at either end). */
export function slugOf(text: string, max = 100): string {
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
  return slug.slice(0, max).replace(/-+$/g, '') || 'x';
}

/**
 * The name of a key a set-up makes: `kr-<your group, ≤ 10>-<change id>`, then
 * `-2`, `-3` for further keys of the same change. At most 26 characters once
 * sent, within One API's and New API v0.9's limit of 30 (C17).
 */
export const keyNameFor = (groupName: string, nth = 1) => `kr-${slugOf(groupName, 10)}-${SYMBOL.changeId}${nth > 1 ? `-${nth}` : ''}`;
/** The name of a temporary key of a price or speed test: `kr-pt-<change id>-<n>`. */
export const testKeyNameFor = (nth: number) => `kr-pt-${SYMBOL.changeId}-${nth}`;
/**
 * The name of an account a set-up makes: `<provider>-<provider group>-<your
 * group>-<first 6 of the change id>`, [a-z0-9-], at most 100 bytes once sent.
 */
export function accountNameFor(provider: string, providerGroup: string, group: string, nth = 1): string {
  const suffix = `${nth > 1 ? `-${nth}` : ''}-${SYMBOL.changeId6}`;
  const base = slugOf(`${slugOf(provider)}-${slugOf(providerGroup)}-${slugOf(group)}`, 100 - 6 - (nth > 1 ? `-${nth}`.length : 0) - 1);
  return `${base}${suffix}`;
}

// ---------------------------------------------------------------- Operations

type OpBase = {
  /** Runs even after the change stopped (a test key's delete), if it can finish before shutdown. */
  always?: boolean;
  /**
   * Takes something away (a model out of a list, an account paused). These run
   * last; just before the first of them the executor reads the `keepers` and
   * stops unless one of them is schedulable and serves the model now.
   */
  subtractive?: boolean;
  keepers?: Keeper[];
  /**
   * Starts, and the run goes on to its next steps without waiting for it (a
   * price test's sending step: the next provider group's key is made, and its
   * requests sent, while this group's are in flight; 13 Dec 2026). The run
   * waits for every step it started so before an `always` step and before
   * it ends, and starts no other step once one of them did not end done.
   */
  together?: true;
};

/** Accounts that must still serve a model in a group (any one, schedulable) when a subtractive op runs. */
export type Keeper = { groupId: string; model: string; accountIds: IdOrRef[] };

/**
 * POST admin/accounts with Idempotency-Key. Born expired (`expires_at: 1`,
 * `auto_pause_on_expired: true`) so Sub2API sends it nothing until the set-up
 * clears it (C2). `key` is the provider.createKey step whose sealed key goes
 * into `credentials.api_key`.
 */
export type OwnCreateAccountOp = OpBase & {
  kind: 'own.createAccount';
  groupId: string; groupName: string;
  upstreamId: string; providerGroup: string;
  /** With `{changeId6}` (accountNameFor). */
  name: string;
  /** Your group's platform (anthropic, openai, gemini, …). */
  platform: string;
  /** Origin only: the provider's preferred listed address. */
  baseUrl: string;
  key: Ref;
  modelMapping: Record<string, string>;
  priority: number;
  concurrency: number;
  /** Left out of the body when null. */
  loadFactor: number | null;
  /** `upstream_billing_probe_enabled` (on for accounts of Sub2API providers, Q5); group sync is always off. */
  billingProbe: boolean;
  /** `kr-{changeId}-s<position>` (idempotencyKeyFor). */
  idempotencyKey: string;
};

/** POST admin/accounts/:id/schedulable with `{schedulable}` always sent. "Already `after`" counts as done (C26). */
export type OwnSetSchedulableOp = OpBase & {
  kind: 'own.setSchedulable';
  accountId: IdOrRef; accountName: string;
  before: boolean; after: boolean;
  /** The account's groups as planned (checked against the fresh read). */
  groupIds: string[];
};

/**
 * One field of one account:
 * - `base_url`, `model_mapping`: POST admin/accounts/bulk-update with exactly
 *   one id and one credential key (C5, C29);
 * - `expires_at`: PUT admin/accounts/:id `{expires_at: 0}` only (clears a
 *   birth expiry; `after` is always null).
 */
export type OwnUpdateAccountOp = OpBase & {
  kind: 'own.updateAccount';
  accountId: IdOrRef; accountName: string;
  groupIds: string[];
} & (
  | { field: 'base_url'; before: string | null; after: string }
  | {
    field: 'model_mapping'; before: Record<string, string>; after: Record<string, string>;
    /** The models this adds or takes out. */
    models: string[]; change: 'add' | 'remove';
    /** The list was empty (every model) and is written out in full (needs allowExplicitList). */
    explicit?: boolean;
    /**
     * The undo of an `explicit` write: `after` is `{}` (every model again). Its
     * check sends it only while the list reads exactly as that change wrote it.
     */
    restoreAll?: boolean;
  }
  | { field: 'expires_at'; before: string | null; after: null }
);

/** What one Model Routing key becomes: `after` null deletes the key; a list is never empty. `before` null: the key is absent. */
export type RoutingKeyChange = { before: string[] | null; after: IdOrRef[] | null };

/**
 * PUT admin/groups/:id with exactly `model_routing` (the map as read just
 * before, with only these keys set or deleted; `{}` when empty, never null)
 * and `model_routing_enabled`. One op per group per change, carrying every key (C26).
 */
export type OwnSetGroupRoutingOp = OpBase & {
  kind: 'own.setGroupRouting';
  groupId: string; groupName: string;
  keys: Record<string, RoutingKeyChange>;
  enabled: { before: boolean; after: boolean };
  /** The group's `updated_at` as planned: hashed (an edit since gives PLAN_CHANGED), never checked by the executor. */
  updatedAt: string | null;
};

/** DELETE admin/accounts/:id, after an identity check (C18); done only when a GET then answers 404 ACCOUNT_NOT_FOUND (C14). */
export type OwnDeleteAccountOp = OpBase & {
  kind: 'own.deleteAccount';
  accountId: IdOrRef; accountName: string;
  /**
   * Must still hold just before: platform, base_url host, groups, and the name
   * as created while group sync is off (null: not checked). `notes`: text the
   * account's notes must contain (`change <id>`, which its create wrote).
   */
  identity: { platform: string; host: string | null; groupIds: string[]; name: string | null; notes?: string | null };
};

/** Test-key spending caps: none (set-up keys), the run's cap, or what is left of it for the n-th key. */
export type KeyQuota = 'none' | 'cap' | { left: number };
/** Key expiry: never (set-up), one day (Sub2API test keys), two hours after sending (New API and One API test keys). */
export type KeyExpiry = 'never' | 'one_day' | 'two_hours';

/** A key on a provider's panel (4.2-4.4). The reply's key is sealed at once with its allowed origins and never logged. */
export type ProviderCreateKeyOp = OpBase & {
  kind: 'provider.createKey';
  upstreamId: string; upstreamName: string; platform: Platform;
  /** The provider group by name (Sub2API: its id is read from groups/available at send time). Null on One API (its one group). */
  providerGroup: string | null;
  /** With `{changeId}` (keyNameFor, testKeyNameFor). */
  name: string;
  purpose: 'setup' | 'price_test' | 'speed_test';
  quota: KeyQuota;
  expiry: KeyExpiry;
  /** Sub2API panels only: `kr-{changeId}-s<position>`. */
  idempotencyKey: string | null;
};

/** Checks a new key: Sub2API `GET keys/:id` (+ `/v1/sub2api/billing` when `billing`), New API `GET /api/token/:id`. Not used on One API. */
export type ProviderCheckKeyOp = OpBase & {
  kind: 'provider.checkKey';
  upstreamId: string; upstreamName: string; platform: Platform;
  key: Ref; name: string; providerGroup: string | null;
  billing: boolean;
  /** Test keys: the panel must show a finite quota above 0 and an expiry (C28). */
  capped: boolean;
};

/** Deletes a key this dashboard made, after a name check; done only when the panel says it is gone (4.6). */
export type ProviderDeleteKeyOp = OpBase & {
  kind: 'provider.deleteKey';
  upstreamId: string; upstreamName: string; platform: Platform;
  keyId: IdOrRef; name: string;
};

/** One test request a price or speed test sends with a temporary key (4.5). Every request sets max_tokens. */
export type TestRequest = {
  group: string; model: string;
  api: 'messages' | 'chat_completions';
  maxTokens: number; stream: boolean;
  /** Rough real cost, in USD. */
  estimateUsd: number;
  /** About how many input tokens it sends (the prompt is sized to it; hashed with the rest of `writes`). */
  inputTokens?: number;
  /** Speed test: the listed API address it goes to. */
  address?: string;
  /**
   * It shares one long prompt with the other `cached` requests of its model in
   * this key (quick tests, and the cache pair of a price test): the first
   * writes the provider's cache, the rest can read it. Claude-format requests
   * mark it for caching (`cache_control`); OpenAI-style caching is automatic.
   */
  cached?: true;
  /**
   * A price test's "Measure speed and cache": one of its model's quick-test
   * requests (always `cached` too). They share their own prompt, apart from
   * a cache pair's, and only they make the model's speed and cache figures.
   */
  quick?: true;
  /**
   * The reply it asks for, in tokens, when `maxTokens` is set higher (speed-and-cache requests:
   * room for a thinking model to think, then still a short answer; 14 Dec 2026). Left out: `maxTokens`.
   */
  askTokens?: number;
};

/**
 * Sends a key's test requests: a price test's and a quick test's up to
 * PARALLEL_TEST_REQUESTS at a time for the whole run (the key's first alone,
 * then each model's first, then the rest; a shared prompt's first before the
 * others that read it), a speed test's one at a time; stops at its quota or
 * `maxMs` after the first. Never resent, except a request a panel refused
 * with 429 while others were in flight (not handled, so not charged): sent
 * once more, alone, and the run's other requests one at a time. `models` (Sub2API panels): no request; one
 * `GET /v1/models` with the key asks which models its group serves, which
 * calls no model and costs nothing (found-models.ts).
 */
export type ProviderSendTestsOp = OpBase & {
  kind: 'provider.sendTests';
  upstreamId: string; upstreamName: string; platform: Platform;
  key: Ref; name: string;
  /** `model`: a quick test of one model (its requests timed to the first token and the end, and its cache read). */
  mode: 'price' | 'speed' | 'models' | 'model';
  requests: TestRequest[];
  maxMs: number;
  /** How many of the run's requests are in flight at once at most (a price test's and a quick test's); left out: PARALLEL_TEST_REQUESTS. */
  atOnce?: number;
};

/**
 * Reads the test requests' log rows and the keys' counters, every `everyMs`
 * for at most `maxMs` (injected wait and now), before the keys are deleted.
 * `always`: it runs even after the run stopped early, for every key a request
 * was sent with.
 */
export type ProviderReadTestLogsOp = OpBase & {
  kind: 'provider.readTestLogs';
  upstreamId: string; upstreamName: string; platform: Platform;
  keys: Array<{ key: Ref; name: string }>;
  everyMs: number; maxMs: number;
};

export type Op =
  | OwnCreateAccountOp | OwnSetSchedulableOp | OwnUpdateAccountOp | OwnSetGroupRoutingOp | OwnDeleteAccountOp
  | ProviderCreateKeyOp | ProviderCheckKeyOp | ProviderDeleteKeyOp | ProviderSendTestsOp | ProviderReadTestLogsOp;
export type OpKind = Op['kind'];
export type OpOf<K extends OpKind> = Extract<Op, { kind: K }>;
export const opKinds: readonly OpKind[] = [
  'own.createAccount', 'own.setSchedulable', 'own.updateAccount', 'own.setGroupRouting', 'own.deleteAccount',
  'provider.createKey', 'provider.checkKey', 'provider.deleteKey', 'provider.sendTests', 'provider.readTestLogs',
];
/** Ops that create something whose id later steps use. */
export const createsId = (op: Op) => op.kind === 'own.createAccount' || op.kind === 'provider.createKey';

// ---------------------------------------------------------------- Steps as stored, and what handlers answer

/** What a step keeps of its reply: the created id, its name, and a 4-character hint of a key. Nothing else (rule 8). */
export type StepResult = { id?: string; name?: string; hint?: string };

/**
 * One step as stored (store.ts saveStep). `before`/`after` are non-secret
 * values read just before and just after (base_url, model_mapping, routing
 * lists, booleans, expires_at); never a request body, a reply or a key.
 */
export type StepRecord = {
  position: number;
  op: Op;
  state: StepState;
  /** ISO; set durably before the request goes out. */
  sentAt?: string | null;
  result?: StepResult;
  before?: unknown;
  after?: unknown;
  /** What was read back, in words ("read back: expired, paused"). */
  note?: string | null;
  /** Why it failed or is not known: scrubbed, then cut to 200 characters. */
  message?: string | null;
  warning?: string | null;
  notSent?: boolean;
  /** A failure that is certain (refused); false: concluded or unknown. */
  definite?: boolean;
  difference?: Difference[];
  /** A read-back found an item that fails a secondary check: Clean up deletes it. */
  foundId?: string | null;
  /** Never sent because the key or account it acts on was never made (notNeededWhy): left `planned`, never a failure. */
  notNeeded?: boolean;
  updatedAt: string;
};

/** Just before sending: send it, it is already as planned (done without a request), or what differs (stop). */
export type CheckResult = 'send' | 'already' | Difference[];

/**
 * What an op's outcome is. A done provider.createKey also hands over the key
 * it made, sealed (`sealedKey`), with the origins it was sealed for: the
 * executor keeps them in the made item, in the same write as the step, and
 * never in the step itself.
 */
export type OpOutcome =
  | { state: 'done'; result?: StepResult; before?: unknown; after?: unknown; note?: string; warning?: string; sealedKey?: string; origins?: string[] }
  | { state: 'failed'; message: string; notSent?: boolean; definite: boolean; difference?: Difference[] }
  | { state: 'unknown'; message: string; foundId?: string };

/** Why an inverse cannot be built: values that moved, or a reason. */
export type Refusal = { refused: Difference[] } | { reason: string };
export const isRefusal = (value: Op[] | Refusal): value is Refusal => !Array.isArray(value);

/**
 * One op kind's behaviour (design 7.1):
 * - check: a fresh read of the object, compared by value with what the op relies on;
 * - send: exactly one attempt, classified per 4.6 (never retried);
 * - readBack: after an unknown outcome (sentAt in ms), what really happened (7.4);
 * - inverse: the ops that take a done step back (plan.ts `inverseOf` builds them).
 */
export interface OpHandler<O extends Op = Op> {
  check(op: O, ctx: RunContext): Promise<CheckResult>;
  send(op: O, ctx: RunContext): Promise<OpOutcome>;
  readBack(op: O, ctx: RunContext, sentAt: number): Promise<OpOutcome>;
  inverse(step: StepRecord & { op: O }, steps: StepRecord[]): Op[] | Refusal;
}
/** Every op kind's handler (T2 builds it from T3's and T4's). */
export type HandlerRegistry = { [K in OpKind]: OpHandler<OpOf<K>> };

// ---------------------------------------------------------------- Wires

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

/**
 * Your Sub2API, HTTP-shaped: `path` relative to `<SUB2API_BASE_URL>/api/v1/`
 * (e.g. `admin/accounts/12`, `admin/accounts/bulk-update`), `body` sent as
 * JSON. Resolves with the envelope's `data` (or the reply as given). Rejects
 * with Sub2ApiError for an error reply (status, code, reason), and in live mode
 * with OwnSessionExpired wrapping it for a 401; any other Error is a timeout,
 * a lost connection or an unreadable reply. Never retries; live mode runs it
 * with the requesting admin's session inside their HTTP request (C19).
 */
export interface OwnWire {
  request(method: HttpMethod, path: string, body?: unknown, headers?: Record<string, string>): Promise<unknown>;
}

/** A reply to a request made with a key: status, headers (lower-case names) and the parsed body (text when not JSON). */
export type KeyedReply = { status: number; headers: Record<string, string>; body: unknown };

/**
 * A failure of a panel request, as PanelWire hands it to handlers: never a
 * Sub2ApiError (a provider's 401 must not sign the admin out). `status` null:
 * no reply (timeout, connection lost); `reason`: the panel's word
 * (panel-session.ts `panelReason`), when it gave one; `kind` says which.
 */
export class WireError extends Error {
  constructor(readonly kind: 'http' | 'timeout' | 'network' | 'unreadable', readonly status: number | null, readonly reason: string | null, message: string) {
    super(message);
    this.name = 'WireError';
  }
}

/**
 * One provider's panel, HTTP-shaped, with its stored sign-in (signer of
 * http-transport.ts). `path` from the panel root, exact (`/api/v1/keys`,
 * `/api/token/`): one attempt, no 401 resend, no 429 back-off. Resolves with
 * the reply's JSON (New API's `{success, message, data}` as given); rejects
 * with WireError, or UpstreamsError PROVIDER_AUTH_REJECTED for a refused
 * sign-in. `withKey` sends a request with a key (billing check, test
 * requests) to `url`, whose origin must be one of `origins` (sealed with the key).
 */
export interface PanelWire {
  readonly upstreamId: string;
  readonly platform: Platform;
  request(method: HttpMethod, path: string, body?: unknown, headers?: Record<string, string>): Promise<unknown>;
  withKey(input: KeyedRequest): Promise<KeyedReply>;
}

/**
 * A request with a key. `timeoutMs`: the whole request, reply included;
 * `firstByteTimeoutMs`: how long to wait for the reply's first byte (a
 * streamed reply then has the rest of `timeoutMs` to finish). A timeout is a
 * WireError of kind `timeout` whose message says how long it waited.
 */
export type KeyedRequest = {
  url: string; origins: string[]; key: string; method: HttpMethod; body?: unknown; headers?: Record<string, string>;
  timeoutMs?: number; firstByteTimeoutMs?: number; onFirstByte?: () => void;
  /** Each piece of the reply's body as it arrives, as text (a quick test times the first token with it). */
  onChunk?: (text: string) => void;
};

/** What a sealed key holds: the provider, the origins it may be sent to (sealed when it was made), the panel's key id, and the key. */
export type SealedKeyContent = { providerId: string; origins: string[]; keyId: string; key: string };

/** Seals keys this dashboard makes (T4, secrets.ts): `k1.` + encryptJson(content) under UPSTREAMS_ENCRYPTION_KEY. */
export interface KeyBox {
  seal(content: SealedKeyContent): string;
  /** Opens a key for one use: throws unless it was sealed for this provider and `origin` is one of its sealed origins. */
  open(sealed: string, use: { providerId: string; origin: string }): SealedKeyContent;
}

/** What a handler gets for one step (design 7.1). */
export interface RunContext {
  readonly changeId: string;
  readonly runId: string;
  /** The position of the step being run. */
  readonly position: number;
  /** A real id as given, or the id a Ref points to (from that step's stored result); throws when that step made nothing. */
  resolve(id: IdOrRef): string;
  readonly own: OwnWire;
  panel(upstreamId: string): PanelWire;
  readonly keys: KeyBox;
  /** The sealed key a provider.createKey step stored with its made item, while it is kept. */
  sealedKey(ref: Ref): Promise<string | undefined>;
  readonly allow: AllowList;
  draining(): boolean;
  /** No new step starts after this time (ms). */
  readonly deadline: number;
  now(): number;
  wait(ms: number): Promise<void>;
}

/** The id a Ref points to, from the stored steps; undefined when that step made nothing (yet). */
export function resolveRef(id: IdOrRef, steps: Array<Pick<StepRecord, 'position' | 'result'>>): string | undefined {
  if (!isRef(id)) return id;
  return steps.find(step => step.position === id.step)?.result?.id;
}

/** The create steps an op acts on: the Refs it carries. */
export function refsOf(op: Op): Ref[] {
  switch (op.kind) {
    case 'provider.checkKey': case 'provider.sendTests': case 'own.createAccount': return [op.key];
    case 'provider.deleteKey': return isRef(op.keyId) ? [op.keyId] : [];
    case 'provider.readTestLogs': return op.keys.map(item => item.key);
    case 'own.setSchedulable': case 'own.updateAccount': case 'own.deleteAccount': return isRef(op.accountId) ? [op.accountId] : [];
    case 'own.setGroupRouting': return Object.values(op.keys).flatMap(change => (change.after ?? []).filter(isRef));
    default: return [];
  }
}

/**
 * Why a step is not needed, or null: every key or account it acts on was
 * never made, because its create was never sent (the change stopped before
 * it) or failed with nothing found. A create whose outcome is not known
 * does not count: the thing may exist (Check again).
 */
export function notNeededWhy(op: Op, steps: ReadonlyMap<number, Pick<StepRecord, 'state' | 'result' | 'foundId'>>): string | null {
  const refs = refsOf(op);
  if (!refs.length) return null;
  const madeNothing = refs.every(ref => {
    const create = steps.get(ref.step);
    return !create?.result?.id && !create?.foundId && (!create || create.state === 'planned' || create.state === 'failed');
  });
  if (!madeNothing) return null;
  if (op.kind === 'provider.readTestLogs') return 'Not needed: no temporary key was made.';
  if (op.kind === 'own.createAccount') return 'Not needed: its key was never made.';
  return op.kind.startsWith('provider.') ? 'Not needed: this key was never made.' : 'Not needed: this account was never made.';
}

// ---------------------------------------------------------------- Ids on the wire

/**
 * A Sub2API id as the JSON integer its write bodies need (C25): `account_ids`,
 * `group_ids`, every `model_routing` list and a panel's `group_id`. KR2 keeps
 * ids as text; anything that is not a positive safe integer is refused
 * (400 BAD_ID), at plan time and again just before sending.
 */
export function toWireId(id: string): number {
  const text = String(id).trim();
  if (!/^[1-9][0-9]{0,15}$/.test(text)) throw changeErrors.badId(text);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw changeErrors.badId(text);
  return value;
}
export const isWireId = (id: string) => /^[1-9][0-9]{0,15}$/.test(String(id).trim()) && Number.isSafeInteger(Number(String(id).trim()));

// ---------------------------------------------------------------- Secrets out of messages

/**
 * A panel's or Sub2API's message, safe to keep and show: known secrets, `sk-`
 * keys and any run of 40+ letters and digits replaced first, then cut to
 * `max` characters (scrubbing after cutting could leave half a key).
 */
export function scrub(text: string, secrets: Array<string | null | undefined> = [], max = 200): string {
  let out = String(text);
  for (const secret of secrets) if (secret && secret.length >= 6) out = out.split(secret).join('…');
  out = out.replace(/sk-[A-Za-z0-9_-]{16,}/g, 'sk-…').replace(/[A-Za-z0-9_-]{40,}/g, '…');
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

// ---------------------------------------------------------------- Trial mode (UPSTREAMS_WRITE_ALLOW)

/**
 * What a live change may touch in trial mode. Empty: no limit (`open`). A
 * group op needs `group:<id>`; an account op needs `account:<id>` and
 * `group:<g>` for every group the account is in (from the fresh read); an
 * account create needs its group and its provider; a provider op needs
 * `provider:<id>`. Accounts this change made (a Ref, or an id passed to
 * `withMade`) are allowed for the rest of the change and its undo while
 * their groups are allowed.
 */
export class AllowList {
  private readonly groups: Set<string>;
  private readonly accounts: Set<string>;
  private readonly providers: Set<string>;
  private readonly made: Set<string>;

  constructor(entries: WriteAllowEntry[] = [], made: Iterable<string> = []) {
    this.groups = new Set(entries.filter(entry => entry.kind === 'group').map(entry => entry.id));
    this.accounts = new Set(entries.filter(entry => entry.kind === 'account').map(entry => entry.id));
    this.providers = new Set(entries.filter(entry => entry.kind === 'provider').map(entry => entry.id));
    this.made = new Set(made);
  }

  /** From UPSTREAMS_WRITE_ALLOW as written (entries it cannot use are left out: checkUpstreamsSettings refuses them at start). */
  static parse(list: string[]): AllowList {
    return new AllowList(parseWriteAllow(list).entries);
  }

  /** No list: every change is allowed. */
  get open(): boolean {
    return !this.groups.size && !this.accounts.size && !this.providers.size;
  }

  /** The same list, with accounts this change made added. */
  withMade(ids: Iterable<string>): AllowList {
    const entries: WriteAllowEntry[] = [
      ...[...this.groups].map(id => ({ kind: 'group' as const, id })),
      ...[...this.accounts].map(id => ({ kind: 'account' as const, id })),
      ...[...this.providers].map(id => ({ kind: 'provider' as const, id })),
    ];
    return new AllowList(entries, [...this.made, ...ids]);
  }

  group(id: string): boolean { return this.open || this.groups.has(id); }
  provider(id: string): boolean { return this.open || this.providers.has(id); }
  account(id: string, groupIds: string[]): boolean {
    if (this.open) return true;
    if (!this.made.has(id) && !this.accounts.has(id)) return false;
    return groupIds.every(group => this.groups.has(group));
  }

  /**
   * Why an op may not be sent, in short words ("account 345"), or null when
   * it may. `groupsOf`: the account's groups from a fresh read, when there is
   * one (else the op's planned groups); `resolve`: a Ref's real id once known.
   */
  refusal(op: Op, options: RefusalOptions = {}): string | null {
    const refused = this.refused(op, options);
    return refused ? `${refused.kind} ${refused.id ?? 'made by this change'}` : null;
  }

  /**
   * What trial mode refuses for an op (its kind and id, with its name where
   * the op or `names` knows one), or null when the op may be sent. trialWhat
   * puts it in words.
   */
  refused(op: Op, options: RefusalOptions = {}): TrialRefusal | null {
    if (this.open) return null;
    const groupMissing = (groupIds: string[]) => groupIds.find(group => !this.groups.has(group));
    const group = (id: string, name?: string): TrialRefusal => ({ kind: 'group', id, name: name ?? options.names?.group?.(id) });
    const provider = (id: string, name?: string): TrialRefusal => ({ kind: 'provider', id, name: name ?? options.names?.provider?.(id) });
    switch (op.kind) {
      case 'own.createAccount':
        if (!this.groups.has(op.groupId)) return group(op.groupId, op.groupName);
        if (!this.providers.has(op.upstreamId)) return provider(op.upstreamId);
        return null;
      case 'own.setGroupRouting':
        return this.groups.has(op.groupId) ? null : group(op.groupId, op.groupName);
      case 'own.setSchedulable': case 'own.updateAccount': case 'own.deleteAccount': {
        const id = isRef(op.accountId) ? options.resolve?.(op.accountId) : op.accountId;
        const groupIds = (id ? options.groupsOf?.(id) : undefined) ?? (op.kind === 'own.deleteAccount' ? op.identity.groupIds : op.groupIds);
        const missing = groupMissing(groupIds);
        if (missing) return group(missing);
        // An account this change makes is allowed with its group (its create was checked).
        if (isRef(op.accountId) || (id && this.made.has(id))) return null;
        return id && this.accounts.has(id) ? null : { kind: 'account', id: id ?? null, name: op.accountName };
      }
      default:
        return this.providers.has(op.upstreamId) ? null : provider(op.upstreamId, op.upstreamName);
    }
  }
}

export type RefusalOptions = {
  groupsOf?: (accountId: string) => string[] | undefined;
  resolve?: (id: IdOrRef) => string | undefined;
  /** Names for ids an op does not name itself (the provider of an account create, a group an account is in). */
  names?: TrialNames;
};
export type TrialNames = { provider?: (id: string) => string | undefined; group?: (id: string) => string | undefined };
/** What trial mode refuses: the entry UPSTREAMS_WRITE_ALLOW lacks (`id` null: an account this change has not made yet). */
export type TrialRefusal = { kind: WriteAllowEntry['kind']; id: string | null; name?: string | undefined };

/**
 * A refusal in plain words, with the entry the list needs in brackets so it
 * can be copied: "maticai (provider:maticai-6f2b89)", or "group 44
 * (group:44)" when no name is known.
 */
export function trialWhat(refused: TrialRefusal): string {
  const name = refused.name?.trim();
  if (refused.id === null) return `${name || 'an account'} (made by this change)`;
  return `${name && name !== refused.id ? name : `${refused.kind} ${refused.id}`} (${refused.kind}:${refused.id})`;
}

/** The provider and group names a change's own ops carry, for the refusal of an op that names one only by its id. */
export function trialNamesOf(ops: Op[]): TrialNames {
  const providers = new Map<string, string>();
  const groups = new Map<string, string>();
  for (const op of ops) {
    if ('upstreamName' in op && op.upstreamName) providers.set(op.upstreamId, op.upstreamName);
    if ((op.kind === 'own.createAccount' || op.kind === 'own.setGroupRouting') && op.groupName) groups.set(op.groupId, op.groupName);
  }
  return { provider: id => providers.get(id), group: id => groups.get(id) };
}

// ---------------------------------------------------------------- The preview hash

const OWN = '/api/v1/';
const idText = (id: IdOrRef) => isRef(id) ? `{step ${id.step}}` : id;
const quotaText = (quota: KeyQuota) => quota === 'none' ? null : quota === 'cap' ? SYMBOL.cap : quotaSymbol(quota.left);

/**
 * The request an op sends, as hashed and shown: method, path (refs as
 * `{step n}`), the exact fields written (with symbols), and what the plan
 * relied on (`assumes`). Human text and cost effects are left out.
 */
export function opShape(op: Op): { method: HttpMethod; path: string; writes: unknown; assumes: unknown } {
  switch (op.kind) {
    case 'own.createAccount':
      return {
        method: 'POST', path: `${OWN}admin/accounts`,
        writes: {
          name: op.name, platform: op.platform, type: 'apikey', credentials: { base_url: op.baseUrl, api_key: `{key of step ${op.key.step}}`, model_mapping: op.modelMapping },
          group_ids: [op.groupId], priority: op.priority, concurrency: op.concurrency, ...(op.loadFactor === null ? {} : { load_factor: op.loadFactor }),
          expires_at: 1, auto_pause_on_expired: true, upstream_billing_probe_enabled: op.billingProbe, upstream_billing_group_sync_enabled: false,
          idempotencyKey: op.idempotencyKey,
        },
        assumes: { upstreamId: op.upstreamId, providerGroup: op.providerGroup, address: op.baseUrl, groupPlatform: op.platform },
      };
    case 'own.setSchedulable':
      return { method: 'POST', path: `${OWN}admin/accounts/${idText(op.accountId)}/schedulable`, writes: { schedulable: op.after }, assumes: { schedulable: op.before, groupIds: op.groupIds } };
    case 'own.updateAccount':
      return op.field === 'expires_at'
        ? { method: 'PUT', path: `${OWN}admin/accounts/${idText(op.accountId)}`, writes: { expires_at: 0 }, assumes: { expires_at: op.before, groupIds: op.groupIds } }
        : { method: 'POST', path: `${OWN}admin/accounts/bulk-update`, writes: { account_ids: [idText(op.accountId)], credentials: { [op.field]: op.after } }, assumes: { [op.field]: op.before, groupIds: op.groupIds } };
    case 'own.setGroupRouting':
      return {
        method: 'PUT', path: `${OWN}admin/groups/${op.groupId}`,
        writes: { model_routing: Object.fromEntries(Object.entries(op.keys).map(([key, change]) => [key, change.after === null ? null : change.after.map(idText)])), model_routing_enabled: op.enabled.after },
        assumes: { keys: Object.fromEntries(Object.entries(op.keys).map(([key, change]) => [key, change.before])), enabled: op.enabled.before, updatedAt: op.updatedAt },
      };
    case 'own.deleteAccount':
      return { method: 'DELETE', path: `${OWN}admin/accounts/${idText(op.accountId)}`, writes: null, assumes: op.identity };
    case 'provider.createKey': {
      const expiry = op.expiry === 'never' ? null : op.expiry === 'one_day' ? { expires_in_days: 1 } : { expired_time: SYMBOL.sendTimePlus7200 };
      return {
        method: 'POST', path: op.platform === 'sub2api' ? '/api/v1/keys' : '/api/token/',
        writes: { name: op.name, group: op.providerGroup, quota: quotaText(op.quota), expiry, idempotencyKey: op.idempotencyKey },
        assumes: { upstreamId: op.upstreamId, platform: op.platform, providerGroup: op.providerGroup, purpose: op.purpose },
      };
    }
    case 'provider.checkKey':
      return { method: 'GET', path: op.platform === 'sub2api' ? `/api/v1/keys/${idText(op.key)}` : `/api/token/${idText(op.key)}`, writes: null, assumes: { providerGroup: op.providerGroup, billing: op.billing, capped: op.capped } };
    case 'provider.deleteKey':
      return { method: 'DELETE', path: op.platform === 'sub2api' ? `/api/v1/keys/${idText(op.keyId)}` : `/api/token/${idText(op.keyId)}`, writes: null, assumes: { name: op.name } };
    case 'provider.sendTests':
      return {
        method: op.mode === 'models' ? 'GET' : 'POST',
        path: op.mode === 'models' ? '/v1/models' : op.requests.some(request => request.api === 'messages') ? '/v1/messages' : '/v1/chat/completions',
        writes: { key: idText(op.key), mode: op.mode, requests: op.requests.map(({ estimateUsd: _estimate, ...request }) => request) },
        assumes: { upstreamId: op.upstreamId, platform: op.platform, maxMs: op.maxMs },
      };
    case 'provider.readTestLogs':
      return { method: 'GET', path: op.platform === 'sub2api' ? '/api/v1/usage' : '/api/log/self', writes: null, assumes: { keys: op.keys.map(item => ({ key: idText(item.key), name: item.name })), everyMs: op.everyMs, maxMs: op.maxMs } };
  }
}

/** JSON with object keys in order (as price-history.ts `canonical`), so equal values hash equally. */
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
  : item);

/**
 * The preview hash (design 6): SHA-256 over canonical JSON of
 * `{v:1, kind, request, ops:[{kind, method, path, writes, assumes}]}`. The
 * same state and request hash the same, whatever the clock says; a changed
 * assumed value, request or tick changes it. Apply rebuilds the plan from a
 * fresh read and compares: a mismatch is 409 PLAN_CHANGED.
 */
export function planHash(input: { kind: ChangeKind; request: unknown; ops: Op[] }): string {
  const ops = input.ops.map(op => ({ kind: op.kind, ...opShape(op), ...(op.always ? { always: true } : {}) }));
  return createHash('sha256').update(canonical({ v: 1, kind: input.kind, request: input.request, ops })).digest('hex');
}
