import type { GroupModelPrice, OwnAccount, Runway, RunwayStatus } from '@kineticrouter/portal-contract/upstreams';
import { accountReal } from './keys.js';
import { joinKey } from './margins.js';
import { costOf, isTotal, requestsOf, type Traffic } from './rollup.js';

/**
 * How long each provider's balance lasts.
 *
 * - Spend: your own Sub2API's requests through the accounts that buy from that
 *   provider, each priced at what the provider charges (real USD after your
 *   top-ups), at the account's own key's price when the logs show it.
 * - Pace: the faster of the last 24 hours and the 7-day average, so a busy day
 *   shortens the estimate straight away.
 * - Balance: as last read from the panel, less what was spent since. That keeps
 *   the estimate honest when a sync is failing and the balance read is old.
 * - Requests that already fail for lack of balance win over any estimate.
 */
export type RunwayProvider = {
  upstreamId: string; upstreamName: string;
  /** Real USD value of the balance at the last successful sync. */
  balanceUsd: number | null; balanceAt: string | null; stale: boolean;
  prices: GroupModelPrice[];
  /** When your requests there started failing with a balance error, if they are failing now. */
  failingSince: string | null;
};

const DAY = 86_400_000;
/** Under 3 days is urgent; under 2 weeks is the time to top up, since a top-up can take a day or two to arrange. */
export const RUNWAY_CRITICAL_DAYS = 3;
export const RUNWAY_LOW_DAYS = 14;

/**
 * `usage`: requests one by one, or 10-minute totals (rollup.ts). A total
 * counts in a period by its start, and as spent since the balance was read
 * when its newest request was after the read, so a total that straddles the
 * read counts whole: the estimate errs low by at most one bucket's spend.
 */
export function runways(input: { providers: RunwayProvider[]; usage: Traffic[]; accounts: OwnAccount[]; mappings: Record<string, string>; now: number }): Runway[] {
  const { now, mappings } = input;
  const accounts = new Map(input.accounts.map(account => [account.id, account]));
  const keys = new Map<string, string>();
  const keyOf = (model: string) => { let key = keys.get(model); if (key === undefined) { key = joinKey(model, mappings); keys.set(model, key); } return key; };
  type Sum = { day: number; week: number; since: number; unknown: number };
  const sums = new Map<string, Sum>();
  const prices = new Map(input.providers.map(provider => [provider.upstreamId, new Map(provider.prices.map(price => [`${price.group}\u0000${keyOf(price.model)}`, price]))]));
  const readAt = new Map(input.providers.map(provider => [provider.upstreamId, provider.balanceAt ? Date.parse(provider.balanceAt) : null]));

  for (const item of input.usage) {
    const at = Date.parse(item.at);
    if (at < now - 7 * DAY || at > now) continue;
    const account = accounts.get(item.accountId);
    const match = account?.match;
    if (!match?.upstreamId) continue;
    const sum = sums.get(match.upstreamId) ?? { day: 0, week: 0, since: 0, unknown: 0 };
    sums.set(match.upstreamId, sum);
    const found = match.group ? prices.get(match.upstreamId)?.get(`${match.group}\u0000${keyOf(item.model)}`) : undefined;
    const real = accountReal(found, account?.key?.key);
    const cost = real ? costOf(item, real) : null;
    if (cost === null) { sum.unknown += requestsOf(item); continue; }
    sum.week += cost;
    if (at >= now - DAY) sum.day += cost;
    const read = readAt.get(match.upstreamId);
    if (read !== null && read !== undefined && (isTotal(item) ? Date.parse(item.lastAt) : at) > read) sum.since += cost;
  }

  return input.providers.map(provider => {
    const sum = sums.get(provider.upstreamId) ?? { day: 0, week: 0, since: 0, unknown: 0 };
    const perDay7d = sum.week / 7;
    const perDay = Math.max(sum.day, perDay7d);
    const estimate = provider.balanceUsd === null ? null : Math.max(0, provider.balanceUsd - sum.since);
    const daysLeft = estimate !== null && perDay > 0 ? estimate / perDay : null;
    const status: RunwayStatus = provider.failingSince ? 'empty'
      : estimate === null ? 'unknown'
      : estimate <= 0 ? 'empty'
      : daysLeft === null ? 'idle'
      : daysLeft < RUNWAY_CRITICAL_DAYS ? 'critical'
      : daysLeft < RUNWAY_LOW_DAYS ? 'low' : 'ok';
    return {
      upstreamId: provider.upstreamId, upstreamName: provider.upstreamName,
      balanceUsd: provider.balanceUsd === null ? null : round(provider.balanceUsd), balanceAt: provider.balanceAt, stale: provider.stale,
      spentSinceUsd: round(sum.since), estimateUsd: estimate === null ? null : round(estimate),
      perDay24hUsd: round(sum.day), perDay7dUsd: round(perDay7d), perDayUsd: round(perDay), basis: sum.day > perDay7d ? '24h' as const : '7d' as const,
      unknownCostRequests: sum.unknown,
      daysLeft: provider.failingSince ? 0 : daysLeft === null ? null : Math.round(daysLeft * 10) / 10,
      emptyAt: provider.failingSince ?? (daysLeft === null ? null : new Date(now + daysLeft * DAY).toISOString()),
      status, failingSince: provider.failingSince,
    };
  });
}

const round = (value: number) => Math.round(value * 10_000) / 10_000;
