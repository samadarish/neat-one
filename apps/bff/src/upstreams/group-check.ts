import type { OwnAccount } from '@kineticrouter/portal-contract/upstreams';
import { Sub2ApiError } from '@kineticrouter/sub2api-client';
import { checkedGroup, checkHolds, record, type GroupCheck, type OwnAccountRaw } from '@kineticrouter/upstream-client';
import { OwnSessionExpired, UpstreamsError } from './errors.js';
import { isWireId } from './ops.js';
import { ownReadError } from './own-gateway.js';

/**
 * Which provider group a hand-made account's key is in, asked of your own
 * Sub2API: `POST admin/accounts/upstream-billing-probe/group-preview` with
 * `{"account_id": <id>}` makes Sub2API call the provider's
 * `/v1/sub2api/billing?include=group` with the account's own stored key and
 * answer `{group_name, group_description}`. It stores nothing on the account
 * (upstream_billing_probe.go:725-749), works whatever the account's own probe
 * switch says, and only providers running Sub2API can answer it. It is a
 * read, not a change: it needs no write switch and no plan, and is sent once.
 *
 * The rules (own.ts runs them after each read of your Sub2API):
 * - who is asked (`groupChecksDue`): accounts at a Sub2API provider with two
 *   or more groups that can take the check (`canGroupCheck`) and have no
 *   group from Sub2API's billing snapshot, your choice or this dashboard
 *   making them. An account whose key an earlier check placed in a group is
 *   kept fresh whatever else gives its group now (your choice, agreeing or
 *   not, or the panel's only group), so a group the check names never sticks;
 * - how often (`checkDueAt`): a found group is used for 24 hours, a provider
 *   that gives no group name is asked again after 7 days, a failure after 1
 *   hour, then 2, 4, … up to 24 (no group name after a found one counts as a
 *   failure). A changed address is asked about at once; a moved `updated_at`
 *   (a new key moves it, but so does every use) makes a found group due after
 *   6 hours. It never shortens a failure's back-off;
 * - what is kept (`nextGroupCheck`): the latest answer; while later checks
 *   fail or give no name, the group an earlier one found stays in use;
 * - how much per read: at most GROUP_CHECKS_PER_READ, GROUP_CHECKS_AT_ONCE at
 *   a time, all done within GROUP_CHECK_BUDGET_MS; the rest wait for the next read.
 * - your choice of another group than the key's last answer (own.ts
 *   `setAccountGroup`) asks that one account again at once.
 */

/** Accounts asked about per read of your Sub2API, at most. */
export const GROUP_CHECKS_PER_READ = 10;
/** Asked at once. */
export const GROUP_CHECKS_AT_ONCE = 2;
/** Every check of one read ends within this long, ms, so a page waits at most about this much more. */
export const GROUP_CHECK_BUDGET_MS = 5_000;
/** A check is started only with at least this much of the budget left, ms. */
export const GROUP_CHECK_MIN_START_MS = 2_500;
/**
 * A check that had at least this long and got no reply failed; one cut
 * shorter by the end of the budget is asked again at the next read instead, ms.
 */
export const GROUP_CHECK_JUDGED_MS = 4_000;
const HOUR = 3_600_000;
/** How long an answer is used before the account is asked again, ms. */
export const GROUP_CHECK_REUSE_MS = { found: 24 * HOUR, unsupported: 7 * 24 * HOUR } as const;
/** A failure is asked again after 1 hour, then 2, 4, … at most 24, ms. */
export const GROUP_CHECK_BACKOFF_MS = { first: HOUR, max: 24 * HOUR } as const;
/**
 * A found group is due this soon once the account's `updated_at` moved, ms.
 * Sub2API moves it with every batch of last-used times too
 * (repository/account_repo.go:1453-1470), so a busy account is asked about
 * every 6 hours rather than every 24; a new key shows within that.
 */
export const GROUP_CHECK_MOVED_MS = 6 * HOUR;
/** How long checks stop when your Sub2API shows it has no group check (404 or 405 without a reason), ms. */
export const GROUP_CHECK_MISSING_PAUSE_MS = 24 * HOUR;
/** The longest group name kept (Sub2API drops names over 100 bytes, upstream_billing_probe.go:777-781). */
const NAME_MAX = 100;

/** Sub2API's concrete platforms (domain/platforms.go:38-50). */
const CONCRETE_PLATFORMS = new Set(['anthropic', 'openai', 'gemini', 'antigravity', 'grok', 'kimi', 'zhipu', 'deepseek', 'minimax', 'opencode_go', 'typesafe', 'command_code', 'cline']);

/**
 * Whether Sub2API can check an account's key (upstream_billing_probe.go:727-730,
 * 1111-1117): an `apikey` account on a concrete platform, or an older
 * Antigravity relay (`upstream`). Others answer 400. It also needs an id
 * Sub2API takes as an integer and an address to ask.
 */
export function canGroupCheck(account: Pick<OwnAccountRaw, 'id' | 'platform' | 'type' | 'baseUrl'>): boolean {
  const kind = (account.type === 'apikey' && CONCRETE_PLATFORMS.has(account.platform)) || (account.platform === 'antigravity' && account.type === 'upstream');
  return kind && Boolean(account.baseUrl) && isWireId(account.id);
}

/**
 * When a stored answer is due to be asked again (ms), for the account as it
 * is now. A failure's back-off holds whatever `updated_at` does: it moves
 * with every use, and a new key that would answer is asked about within the
 * back-off anyway.
 */
export function checkDueAt(check: GroupCheck, account: Pick<OwnAccountRaw, 'baseUrl' | 'updatedAt'>): number {
  if (check.fingerprint.baseUrl !== account.baseUrl) return -Infinity;
  const at = Date.parse(check.at);
  if (!Number.isFinite(at)) return -Infinity;
  const backoff = () => Math.min(GROUP_CHECK_BACKOFF_MS.max, GROUP_CHECK_BACKOFF_MS.first * 2 ** Math.max(0, (check.failures ?? 1) - 1));
  switch (check.outcome) {
    case 'found': return at + ((account.updatedAt ?? null) !== check.fingerprint.updatedAt ? GROUP_CHECK_MOVED_MS : GROUP_CHECK_REUSE_MS.found);
    // No group name right after a found one is more likely a blip than a provider without the check.
    case 'unsupported': return at + (check.lastFound ? backoff() : GROUP_CHECK_REUSE_MS.unsupported);
    case 'failed': return at + backoff();
  }
}

/**
 * The answer to keep after a check (`answer`), given the one kept before
 * (`before`). A found group replaces everything. Otherwise, for the same
 * provider, the group found last (by `before`, or kept as its `lastFound`)
 * stays as `lastFound`, so matchAccount still uses it; failures in a row,
 * and answers with no group name after a found one, count for the back-off.
 * Another provider starts afresh.
 */
export function nextGroupCheck(before: GroupCheck | undefined, answer: Omit<GroupCheck, 'failures' | 'lastFound'>): GroupCheck {
  if (answer.outcome === 'found') return answer;
  const same = before && before.upstreamId === answer.upstreamId ? before : undefined;
  const lastFound = same ? (same.outcome === 'found' && same.group ? { group: same.group, at: same.at } : same.lastFound) : undefined;
  const counted = (check: GroupCheck) => check.outcome === 'failed' || (check.outcome === 'unsupported' && Boolean(check.lastFound));
  const failures = answer.outcome === 'failed' || lastFound ? (same && counted(same) ? same.failures ?? 1 : 0) + 1 : undefined;
  return { ...answer, ...(failures ? { failures } : {}), ...(lastFound ? { lastFound } : {}) };
}

/** One account to ask about, with the provider it buys from. */
export type DueCheck = { account: OwnAccountRaw; upstreamId: string };

/**
 * The accounts to ask about now, the most needed first (never asked, or
 * asked about another provider or address; then the longest overdue), at most
 * `limit`. `accounts`: your accounts as matched from what is known so far
 * (own.ts, before the keys' logs are added); `providers`: each provider's
 * platform and number of groups; `busy`: accounts being asked about now.
 */
export function groupChecksDue(input: {
  accounts: OwnAccount[]; raw: OwnAccountRaw[]; providers: Array<{ upstreamId: string; platform: string; groups: number }>;
  checks: GroupCheck[]; busy?: ReadonlySet<string>; now: number; limit?: number;
}): DueCheck[] {
  const raws = new Map(input.raw.map(account => [account.id, account]));
  const providers = new Map(input.providers.map(provider => [provider.upstreamId, provider]));
  const checks = new Map(input.checks.map(check => [check.accountId, check]));
  const due: Array<DueCheck & { at: number }> = [];
  for (const account of input.accounts) {
    const raw = raws.get(account.id);
    const upstreamId = account.match.upstreamId;
    const provider = upstreamId ? providers.get(upstreamId) : undefined;
    if (!raw || !upstreamId || provider?.platform !== 'sub2api' || !canGroupCheck(raw)) continue;
    if (raw.billingGroup || account.madeHere || input.busy?.has(account.id)) continue;
    const stored = checks.get(account.id);
    const check = stored && checkHolds(stored, upstreamId) ? stored : undefined;
    // A group the key named before is kept fresh: it may override your choice, agree with it, or be one the sync doesn't list.
    if (!check || !checkedGroup(check)) {
      // Otherwise your choice or the panel's only group settles it.
      const source = account.match.groupSource;
      if (provider.groups === 1 || source === 'billing_snapshot' || source === 'created' || source === 'single_group' || source === 'manual') continue;
    }
    const at = check ? checkDueAt(check, raw) : -Infinity;
    if (at <= input.now) due.push({ account: raw, upstreamId, at });
  }
  return due
    .sort((left, right) => left.at - right.at || left.account.id.localeCompare(right.account.id, 'en', { numeric: true }))
    .slice(0, input.limit ?? GROUP_CHECKS_PER_READ)
    .map(({ account, upstreamId }) => ({ account, upstreamId }));
}

/** A group name as the provider gave it: text on one line, at most 100 characters, else none. */
function nameOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || name.length > NAME_MAX || /\p{Cc}/u.test(name)) return null;
  return name;
}

/** What a group check's reply says (its `data`, or the whole envelope): a group's name, or none (the provider does not support the check, or gave no usable name). Its description is never kept. */
export function readGroupCheckReply(reply: unknown): { outcome: 'found' | 'unsupported'; group: string | null } {
  const body = record(reply);
  const data = 'group_name' in body ? body : record(body.data);
  const group = nameOf(data.group_name);
  return group ? { outcome: 'found', group } : { outcome: 'unsupported', group: null };
}

/** What a failed check means. `gone`: the account no longer exists; `retry`: cut short by the read's budget, so not kept; `stop`: no more checks this read, or for a while (`all`: your Sub2API has no group check). */
export type CheckFailure =
  | { outcome: 'gone' }
  | { outcome: 'retry' }
  | { outcome: 'unsupported' | 'failed'; reason: string; stop?: 'all' | 'read' };

/**
 * A failed group check as the dashboard keeps it, in a few plain words from a
 * fixed list, never Sub2API's or the provider's own message. Your own session
 * ending (401, after the refresh every read gets) and the compliance notice
 * (423) are thrown, as every read's are, so the console signs in again.
 * Sub2API's reason words: account_upstream_billing_probe.go:96-150,
 * upstream_billing_probe.go:78-83, 726-746.
 */
export function groupCheckFailure(error: unknown, options: { timeoutMs: number }): CheckFailure {
  if (error instanceof OwnSessionExpired) throw error.original instanceof Sub2ApiError ? error.original : error;
  if (error instanceof UpstreamsError) return { outcome: 'failed', reason: 'it could not be sent', stop: 'read' };
  if (!(error instanceof Sub2ApiError)) throw error;
  if (error.status === 401 || error.status === 423) throw ownReadError(error, 'account');
  const timedOut = error.status === 504 || error.code === 'UPSTREAM_TIMEOUT';
  if (timedOut && options.timeoutMs < GROUP_CHECK_JUDGED_MS) return { outcome: 'retry' };
  switch (error.reason) {
    case 'ACCOUNT_NOT_FOUND': return { outcome: 'gone' };
    case 'UPSTREAM_BILLING_PROBE_ACCOUNT_INVALID': return { outcome: 'unsupported', reason: 'Sub2API can’t check this kind of account' };
    case 'UPSTREAM_GROUP_PREVIEW_FAILED': return { outcome: 'failed', reason: 'the key may be refused, or the panel down or slow' };
    case 'UPSTREAM_GROUP_PREVIEW_INVALID': return { outcome: 'failed', reason: 'its reply was not a Sub2API billing reply' };
    case 'UPSTREAM_BILLING_PROBE_UNAVAILABLE': return { outcome: 'failed', reason: 'Sub2API’s billing check is not running', stop: 'read' };
  }
  if ((error.status === 404 || error.status === 405) && !error.reason) return { outcome: 'failed', reason: `your Sub2API has no group check: it answered ${error.status}`, stop: 'all' };
  if (timedOut) return { outcome: 'failed', reason: `no reply within ${Math.round(options.timeoutMs / 1000)} seconds` };
  if (error.status === 429) return { outcome: 'failed', reason: 'your Sub2API asked to slow down', stop: 'read' };
  if (error.status === 403) return { outcome: 'failed', reason: 'your Sub2API refused it with 403', stop: 'read' };
  return { outcome: 'failed', reason: `your Sub2API answered ${error.status}` };
}
