import type { GroupModelPrice, OwnAccount, PriceComponents, ProviderKey, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { modelKey } from './catalog.js';
import { keyOf } from './marketplace.js';
import type { OwnUsage } from './own.js';
import type { KeyLogsGroup } from './routing.js';
import { tidy } from './units.js';

/**
 * Which provider key each upstream account on your Sub2API uses. Sub2API never
 * shows an account's key, but the same request shows up twice: in your
 * Sub2API's usage (account, model, tokens, time) and in the provider's own
 * logs (key, model, tokens, time). Requests that agree on all of those tie an
 * account to a key; a few that agree, and almost none that point elsewhere,
 * settle it. Your Sub2API keeps requests one by one only for the newest half
 * hour (rollup.ts RAW_KEEP_MS), so the evidence is kept between runs
 * (`KeyEvidence`, stored by the BFF) and every run adds to it.
 *
 * A wrong match is worse than none (that account's costs would use another
 * key's price), so a request counts only when its provider log must be among
 * the logs given (`coverage`), a provider log counts for one request ever
 * (`KeyEvidence.credited`), a log as close to another account's request
 * counts for neither, and an account matches only when the logs show most of
 * its requests they cover (KEY_MATCH_MIN_FOUND).
 */

/** A provider log and one of your requests are the same request only this close in time, either way, seconds. */
export const KEY_MATCH_SECONDS = 120;
/** A key is matched to an account once at least this many of its requests matched that key… */
export const KEY_MATCH_MIN_REQUESTS = 3;
/** …and that key holds at least this share of the account's matched requests… */
export const KEY_MATCH_MIN_SHARE = 0.8;
/**
 * …and the provider's logs show at least this share of the account's requests
 * they cover (matched to one key or to several): an account whose key these
 * logs do not show (another login at the same panel, say) stays not known,
 * however many of its requests happen to look like someone else's.
 */
export const KEY_MATCH_MIN_FOUND = 0.5;
/** Covered requests kept per account, the newest: a key replaced on your Sub2API takes over within this many. */
export const KEY_MATCH_ROWS_KEPT = 50;
/**
 * Ids kept per account, the newest: of your requests already counted, so a
 * request read again is never counted twice, and of the provider logs they
 * matched, so a log is never matched to a second request. Matching reads 40
 * minutes of both logs; this many covers an account busier than 40 requests a minute.
 */
export const KEY_MATCH_SEEN_KEPT = 2000;
/** Prompt tokens two logs of one request may differ by: providers and Sub2API count a few differently. */
const PROMPT_TOLERANCE = { tokens: 8, share: 0.01 };

/** What is kept between runs for one account. */
export type KeyEvidence = {
  accountId: string;
  /** The provider the account bought from when this was gathered; evidence for another provider is dropped. */
  upstreamId: string;
  /**
   * The newest requests the provider's logs covered, newest first: the key each
   * matched, or null when none (`ambiguous`: logs of several keys, or a log as
   * close to another account's request; otherwise no log at all).
   */
  rows: Array<{ id: string; key: string | null; at: string; ambiguous?: true }>;
  /** The keys' names on the panel, when its logs give them. */
  names: Record<string, string | null>;
  /** Requests counted for no key because they were ambiguous, in all. */
  ambiguous: number;
  /** Ids of your requests already counted, oldest first. */
  seen: string[];
  /** Ids of the provider logs those requests matched, oldest first: none is matched again. Missing in evidence kept before. */
  credited?: string[];
};

/** An account matched to a key: `matched` of its `total` matched requests used it. */
export type AccountKeyMatch = { accountId: string; upstreamId: string; key: string; name: string | null; matched: number; total: number; at: string };

/** What matching needs to know of an account: the provider it buys from, and its model mapping (requested → sent upstream). */
export type KeyMatchAccount = { id: string; upstreamId: string | null; modelMapping?: Record<string, string> };

/**
 * The times a provider's logs given are complete for (ISO): every request the
 * panel served from `from` to `to` is among them. `to` is the panel's last
 * read; `from` the start of the logs given, or of the logs kept when they
 * start later.
 */
export type KeyCoverage = { from?: string; to?: string };

/** Your choices: account id → the key it uses on its provider. They win over a match. */
export type ChosenKeys = Record<string, { upstreamId: string; key: string; name: string | null; at: string }>;

const promptOf = (item: Pick<UsageLog, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>) => item.inputTokens + item.cacheReadTokens + item.cacheWriteTokens;

/** Prompt tokens (input with cache reads and writes, so either side may count cache its own way) within the tolerance. */
function samePrompt(own: OwnUsage, log: UsageLog): boolean {
  const left = promptOf(own), right = promptOf(log);
  return Math.abs(left - right) <= Math.max(PROMPT_TOLERANCE.tokens, PROMPT_TOLERANCE.share * Math.max(left, right));
}

/** How far apart two logs of a request are, ms: from your request's start, or its end when Sub2API gives the duration. */
function distance(own: OwnUsage, log: UsageLog): number {
  const at = Date.parse(log.at), start = Date.parse(own.at);
  const fromStart = Math.abs(at - start);
  return own.durationMs === undefined ? fromStart : Math.min(fromStart, Math.abs(at - (start + own.durationMs)));
}

/**
 * Matches your accounts to the provider keys they use, adding this run's
 * evidence to what was kept (`previous`):
 * - each of your requests one by one (`usage`, Sub2API's raw rows), through an
 *   account whose provider's logs are given (`logs`, by provider id);
 * - a provider log is the same request when it is for the same model (or the
 *   model the account maps it to), with equal output tokens, prompt tokens
 *   within a few tokens or 1%, and within KEY_MATCH_SECONDS of the request's
 *   start or end; each provider log matches one request at most, in this run
 *   and in any later one (`credited`);
 * - a request is looked at only once the logs given cover it (`coverage`, by
 *   provider id): from KEY_MATCH_SECONDS before its start to KEY_MATCH_SECONDS
 *   after its end. Until then its own log may still be on its way, and only
 *   other keys' logs would be there to match. Then a request with no log is
 *   counted as covered but not found. For a provider with no coverage given,
 *   the logs are taken to cover every request that matches one, and a request
 *   with none waits for a later run;
 * - a request whose matches carry different keys is ambiguous and counts for
 *   none, and so is one whose closest log is as close to a request of another
 *   account: neither is taken first come, first served;
 * - an account is matched to a key with at least KEY_MATCH_MIN_REQUESTS of
 *   its newest KEY_MATCH_ROWS_KEPT covered requests, KEY_MATCH_MIN_SHARE of
 *   those matched to a key, and KEY_MATCH_MIN_FOUND of them found in the logs.
 * Price tests are never matched. Returns the evidence to keep and the matches.
 */
export function matchAccountKeys(input: { usage: OwnUsage[]; accounts: KeyMatchAccount[]; logs: Record<string, UsageLog[]>; previous?: KeyEvidence[]; coverage?: Record<string, KeyCoverage> }): { evidence: KeyEvidence[]; matches: AccountKeyMatch[] } {
  const accounts = new Map(input.accounts.map(account => [account.id, account]));
  const shape = (model: string, output: number) => `${modelKey(model)}\u0000${output}`;
  const index = new Map<string, Map<string, UsageLog[]>>();
  for (const [upstreamId, logs] of Object.entries(input.logs)) {
    const byShape = new Map<string, UsageLog[]>();
    for (const log of logs) {
      if (log.test || !keyOf(log)) continue;
      const id = shape(log.model, log.outputTokens);
      const list = byShape.get(id);
      if (list) list.push(log); else byShape.set(id, [log]);
    }
    index.set(upstreamId, byShape);
  }

  type Working = KeyEvidence & { seenSet: Set<string>; credited: string[] };
  const evidence = new Map<string, Working>();
  // Provider logs already matched to a request, of any account: never matched to another.
  const credited = new Set<string>();
  // Your requests already matched to a log: never a rival for another log.
  const settled = new Set<string>();
  for (const kept of input.previous ?? []) {
    for (const id of kept.credited ?? []) credited.add(id);
    for (const row of kept.rows) if (row.key !== null) settled.add(row.id);
    const account = accounts.get(kept.accountId);
    if (!account || account.upstreamId !== kept.upstreamId) continue;
    evidence.set(kept.accountId, { ...kept, rows: [...kept.rows], names: { ...kept.names }, seen: [...kept.seen], seenSet: new Set(kept.seen), credited: [...kept.credited ?? []] });
  }

  // Each request with the logs that could be it, worked out first, so a log as close to another account's request is seen.
  type Item = { own: OwnUsage; account: KeyMatchAccount & { upstreamId: string }; candidates: UsageLog[] };
  const items: Item[] = [];
  const claims = new Map<string, Item[]>();
  for (const own of [...input.usage].sort((left, right) => left.at.localeCompare(right.at) || left.id.localeCompare(right.id))) {
    const account = accounts.get(own.accountId);
    if (!account?.upstreamId) continue;
    const shapes = index.get(account.upstreamId);
    if (!shapes) continue;
    const mapped = account.modelMapping?.[own.model];
    const models = new Set([own.model, ...(mapped ? [mapped] : [])].map(model => shape(model, own.outputTokens)));
    const candidates = [...models].flatMap(id => shapes.get(id) ?? [])
      .filter(log => !credited.has(log.id) && samePrompt(own, log) && distance(own, log) <= KEY_MATCH_SECONDS * 1000);
    const item: Item = { own, account: { ...account, upstreamId: account.upstreamId }, candidates };
    items.push(item);
    for (const log of candidates) {
      const list = claims.get(log.id);
      if (list) list.push(item); else claims.set(log.id, [item]);
    }
  }

  const reach = KEY_MATCH_SECONDS * 1000;
  const taken = new Set<string>();
  for (const item of items) {
    const { own, account } = item;
    let entry = evidence.get(account.id);
    if (entry?.seenSet.has(own.id)) continue;
    const span = input.coverage?.[account.upstreamId];
    const start = Date.parse(own.at), end = start + (own.durationMs ?? 0);
    // Not covered yet (or no longer): its log may still come with the next read, or is no longer among those given.
    if (span?.from !== undefined && start - reach < Date.parse(span.from)) continue;
    if (span?.to !== undefined && end + reach > Date.parse(span.to)) continue;
    const candidates = item.candidates.filter(log => !taken.has(log.id));
    if (!candidates.length && !span) continue;
    entry ??= { accountId: account.id, upstreamId: account.upstreamId, rows: [], names: {}, ambiguous: 0, seen: [], seenSet: new Set(), credited: [] };
    evidence.set(account.id, entry);
    entry.seen.push(own.id); entry.seenSet.add(own.id);
    if (!candidates.length) { entry.rows.push({ id: own.id, key: null, at: own.at }); continue; }
    const keys = new Set(candidates.map(log => keyOf(log)!));
    const best = candidates.reduce((closest, log) => distance(own, log) < distance(own, closest) ? log : closest);
    // Another account's request as close to that log, or closer, and not matched to a log of its own: it may be that one's.
    const rival = (claims.get(best.id) ?? []).some(other => other.account.id !== account.id && !settled.has(other.own.id) && distance(other.own, best) <= distance(own, best));
    if (keys.size > 1 || rival) {
      entry.ambiguous += 1;
      entry.rows.push({ id: own.id, key: null, at: own.at, ambiguous: true });
      continue;
    }
    const key = keyOf(best)!;
    taken.add(best.id);
    settled.add(own.id);
    entry.credited.push(best.id);
    entry.rows.push({ id: own.id, key, at: own.at });
    entry.names[key] = best.key?.name ?? entry.names[key] ?? null;
  }

  const kept: KeyEvidence[] = [];
  const matches: AccountKeyMatch[] = [];
  for (const entry of evidence.values()) {
    const rows = entry.rows.sort((left, right) => right.at.localeCompare(left.at) || right.id.localeCompare(left.id)).slice(0, KEY_MATCH_ROWS_KEPT);
    const names = Object.fromEntries(Object.entries(entry.names).filter(([key]) => rows.some(row => row.key === key)));
    kept.push({
      accountId: entry.accountId, upstreamId: entry.upstreamId, rows, names, ambiguous: entry.ambiguous, seen: entry.seen.slice(-KEY_MATCH_SEEN_KEPT),
      ...(entry.credited.length ? { credited: entry.credited.slice(-KEY_MATCH_SEEN_KEPT) } : {}),
    });
    const counts = new Map<string, number>();
    let found = 0;
    for (const row of rows) {
      if (row.key !== null) counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
      if (row.key !== null || row.ambiguous) found += 1;
    }
    const matched = [...counts.values()].reduce((sum, count) => sum + count, 0);
    const [key, count] = [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))[0] ?? [];
    if (key === undefined || count === undefined || count < KEY_MATCH_MIN_REQUESTS || count < KEY_MATCH_MIN_SHARE * matched || found < KEY_MATCH_MIN_FOUND * rows.length) continue;
    matches.push({ accountId: entry.accountId, upstreamId: entry.upstreamId, key, name: names[key] ?? null, matched: count, total: matched, at: rows.find(row => row.key === key)!.at });
  }
  kept.sort((left, right) => left.accountId.localeCompare(right.accountId));
  matches.sort((left, right) => left.accountId.localeCompare(right.accountId));
  return { evidence: kept, matches };
}

/**
 * Each account with the key it uses: your choice when it is for the provider
 * the account buys from now, else its match, else null (not known).
 */
export function withAccountKeys(accounts: OwnAccount[], matches: AccountKeyMatch[], chosen: ChosenKeys = {}): OwnAccount[] {
  const found = new Map(matches.map(match => [match.accountId, match]));
  return accounts.map(account => {
    const upstreamId = account.match.upstreamId;
    const manual = chosen[account.id];
    if (manual && upstreamId && manual.upstreamId === upstreamId) return { ...account, key: { key: manual.key, name: manual.name, source: 'manual' as const, matched: 0, total: 0, at: manual.at } };
    const match = found.get(account.id);
    if (match && upstreamId && match.upstreamId === upstreamId) return { ...account, key: { key: match.key, name: match.name, source: 'auto' as const, matched: match.matched, total: match.total, at: match.at } };
    return { ...account, key: null };
  });
}

/**
 * The group each account's key shows in its provider's own logs: for an
 * account whose key is known (matched or chosen, `withAccountKeys`), the
 * group of that key's newest request (ProviderKey.groups, from
 * `providerKeys`), and the other groups its requests showed. The newest is
 * taken as it is, even when the provider's last sync does not list it:
 * matchAccount then gives no group from the logs (never an older one) and
 * says why. Accounts whose key is not known, or whose key's requests show no
 * group, get none. matchAccount uses it below the key's own answer and your
 * choice, and above the panel's only group.
 */
export function keyLogGroups(accounts: Array<Pick<OwnAccount, 'id' | 'match' | 'key'>>, providers: Array<{ upstreamId: string; keys: ProviderKey[] }>): Record<string, KeyLogsGroup> {
  const byId = new Map(providers.map(provider => [provider.upstreamId, provider]));
  const found: Record<string, KeyLogsGroup> = {};
  for (const account of accounts) {
    const key = account.key;
    const provider = account.match.upstreamId ? byId.get(account.match.upstreamId) : undefined;
    if (!key || !provider) continue;
    const shown = provider.keys.find(item => item.key === key.key);
    const groups = shown?.groups ?? [];
    if (!groups.length) continue;
    found[account.id] = { key: key.key, name: key.name ?? shown?.name ?? null, group: groups[0]!, others: groups.slice(1) };
  }
  return found;
}

/** What an account pays for a model in its provider group: its key's price when the logs show it (GroupModelPrice.byKey), else the group's. */
export function accountReal(price: GroupModelPrice | undefined, key: string | null | undefined): PriceComponents | null {
  if (!price) return null;
  const own = key ? price.byKey?.find(entry => entry.key === key) : undefined;
  return own?.real ?? price.real;
}

/** Several prices as one: each part weighted by `weight`, over the prices that have it. Null when none has any part. */
export function blendPrices(items: Array<{ real: PriceComponents | null; weight: number }>): PriceComponents | null {
  const result: PriceComponents = {};
  for (const part of ['input', 'output', 'cacheRead', 'cacheWrite', 'perRequest'] as const) {
    let total = 0, weight = 0;
    for (const item of items) {
      const value = item.real?.[part];
      if (value === undefined || item.weight <= 0) continue;
      total += value * item.weight; weight += item.weight;
    }
    if (weight > 0) result[part] = tidy(total / weight);
  }
  return Object.keys(result).length ? result : null;
}
