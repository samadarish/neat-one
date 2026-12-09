import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DashboardSettings, GroupModelPrice, PriceComponents, Upstream, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import {
  assemble, checkAgainstLogs, checkListedPrice, compareReport, keyPrices, listedHolds, listingKey, listingStarts, newApiAdapter, sinceListing,
  type ListingStart, type ListingStarts, type NormalizedSync, type SeenSyncPoint,
} from '@kineticrouter/upstream-client';

/*
 * A provider price change resets "confirmed" (asked for on 5 Dec 2026): a
 * listed price is confirmed or contradicted only by requests made while it
 * was listed. The change is known to lie between two syncs (the old listing's
 * lastSeenAt, the new one's firstSeenAt); a request in that gap counts for the
 * new listing unless its charge agrees with the old one. Pure engines, no
 * network.
 */

const T0 = Date.UTC(2026, 11, 5, 12);
const MINUTE = 60_000, HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const MODEL = 'claude-sonnet-5-5';
/** Model ratio 1 at group ×1: $2 / $10 per 1M. */
const A = { input: 2, output: 10 };
/** Model ratio 1.2: $2.40 / $12 per 1M. */
const B = { input: 2.4, output: 12 };

let next = 0;
/** A New API request at `at`, charged at model ratio `ratio` (group ×`group`), its factors in its log. */
function request(at: number, ratio: number, extra: Partial<UsageLog> & { group?: string; groupRatio?: number } = {}): UsageLog {
  next += 1;
  const { groupRatio = 1, ...rest } = extra;
  const input = 1000 + (next % 3) * 400, output = 100 + (next % 4) * 150;
  return {
    id: `l:${next}`, upstreamId: 'p', at: iso(at), group: 'x', model: MODEL,
    inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0,
    chargedQuotaUsd: (input + output * 5) * ratio * groupRatio * 2 / 1e6, ratios: { model: ratio, group: groupRatio, completion: 5 }, ...rest,
  };
}
const test = (at: number, ratio: number) => request(at, ratio, { test: true });

/** The listing changed from `previous` (last seen at `lastSeen`) to the current one (first seen at `since`). */
const change = (since: number, lastSeen: number, previous: PriceComponents = A): ListingStart => ({ since: iso(since), previous: { prices: previous, lastSeenAt: iso(lastSeen) } });

function priced(logs: UsageLog[], listed: PriceComponents, listings?: ListingStarts, sync: Partial<NormalizedSync> = {}) {
  return assemble({
    upstreamId: 'p', usdPerRawUnit: 0.5, mappings: {}, observedAt: iso(T0 + HOUR),
    sync: { groups: [{ name: 'x', description: '', multiplier: 1, source: 'api' }], listed: [{ group: 'x', model: MODEL, billing: 'token', listed }], logs, unpricedModels: [], balanceRaw: null, ...sync },
    ...(listings ? { listings } : {}),
  }).prices.find(price => price.model === MODEL)!;
}
const at = (listing: ListingStart): ListingStarts => ({ [listingKey('x', MODEL)]: listing });

describe('a listed price whose listing changed', () => {
  // Three requests at the old listing A, before the sync that last saw A (30 minutes ago); now the list says B.
  const old = () => [request(T0 - 3 * HOUR, 1), request(T0 - 2 * HOUR, 1), request(T0 - HOUR, 1)];
  const listing = change(T0, T0 - 30 * MINUTE);

  it('is checked as before when no listing change is known', () => {
    const logs = [...old(), request(T0 - 50 * MINUTE, 1)];
    const before = priced(logs, A);
    expect(priced(logs, A, {})).toEqual(before);
    // A listing that began before every request leaves none out, and says nothing of a change.
    expect(priced(logs, A, at(change(T0 - 5 * HOUR, T0 - 6 * HOUR, B)))).toEqual(before);
    expect(before).toMatchObject({ logCheck: { samples: 4, diffPct: 0, newestAt: iso(T0 - 50 * MINUTE) }, real: { input: 1, output: 5 } });
    expect(before.logCheck!.tests).toBeUndefined();
    expect(before.listedChangedAt).toBeUndefined();
  });

  it('is not confirmed by requests made before the change: listed only, costed at the new list, with when it changed', () => {
    // Without the boundary the old requests contradict the new list: a false "Charged −16.7% vs list".
    expect(priced(old(), B).charged).toMatchObject({ diffPct: -16.7 });
    const price = priced(old(), B, at(listing));
    expect(price).toMatchObject({ source: 'pricing_api', listed: B, real: { input: 1.2, output: 6 }, listedOnly: true, listedChangedAt: iso(T0) });
    expect(price.logCheck).toBeUndefined();
    expect(price.charged).toBeUndefined();
    expect(price.window).toBeUndefined();
    // Compare prices gives it no "charged vs list" mark (nor Needs attention), and knows it is not confirmed.
    const settings: DashboardSettings = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
    const report = compareReport({ upstreams: [{ upstream: { id: 'p', name: 'P', platform: 'newapi' } as Upstream, prices: [{ ...price, catalogModelId: `anthropic/${MODEL}` }], multipliers: new Map([['x', 1]]) }], settings, selling: null });
    const source = report.rows.find(row => row.catalogModelId === `anthropic/${MODEL}`)!.sources[0]!;
    expect(source.listedOnly).toBe(true);
    expect(source.logCheckPct).toBeUndefined();
  });

  it('is confirmed by requests made since that agree with it', () => {
    const since = [request(T0 + 10 * MINUTE, 1.2), request(T0 + 20 * MINUTE, 1.2), request(T0 + 30 * MINUTE, 1.2)];
    const price = priced([...old(), ...since], B, at(listing));
    expect(price).toMatchObject({ logCheck: { samples: 3, diffPct: 0, newestAt: iso(T0 + 30 * MINUTE) }, real: { input: 1.2, output: 6 }, listedChangedAt: iso(T0) });
    expect(price.logCheck!.tests).toBeUndefined();
    expect(price.listedOnly).toBeUndefined();
    expect(price.charged).toBeUndefined();
    // Requests since that disagree with it still say so.
    const higher = priced([...old(), request(T0 + 10 * MINUTE, 1.5), request(T0 + 20 * MINUTE, 1.5), request(T0 + 30 * MINUTE, 1.5)], B, at(listing));
    expect(higher.charged).toMatchObject({ diffPct: 25 });
    expect(higher.charged!.listedSince).toBeUndefined();
  });

  it('is confirmed by a price test made since', () => {
    const price = priced([...old(), test(T0 + 5 * MINUTE, 1.2)], B, at(listing));
    expect(price.logCheck).toEqual({ samples: 1, diffPct: 0, tests: 1, newestAt: iso(T0 + 5 * MINUTE) });
    expect(price.listedOnly).toBeUndefined();
    // A test made before the change does not confirm the new list.
    expect(priced([test(T0 - 2 * HOUR, 1)], B, at(listing))).toMatchObject({ listedOnly: true, listedChangedAt: iso(T0) });
  });

  it('counts a test as confirming only when its own charge agreed with the list', () => {
    const agreed = checkListedPrice({ billing: 'token', prices: A }, [request(T0 - 2 * HOUR, 1), request(T0 - HOUR, 1), test(T0 - 30 * MINUTE, 1)]);
    expect(agreed.logCheck).toMatchObject({ samples: 3, diffPct: 0, tests: 1 });
    // A test charged 40% more (raised to a minimum charge, say): the median of the three still agrees, but the test confirmed nothing.
    const raised = checkListedPrice({ billing: 'token', prices: A }, [request(T0 - 2 * HOUR, 1), request(T0 - HOUR, 1), test(T0 - 30 * MINUTE, 1.4)]);
    expect(raised.logCheck).toMatchObject({ samples: 3, diffPct: 0 });
    expect(raised.logCheck!.tests).toBeUndefined();
  });

  it('leaves out a request between the two syncs charged at the old price, and counts one charged at the new price', () => {
    // The sync that last saw A was 2 hours ago; the one that first saw B is now. The panel changed it in between.
    const gap = change(T0, T0 - 2 * HOUR);
    const atOld = [request(T0 - 3 * HOUR, 1), request(T0 - 100 * MINUTE, 1), request(T0 - 90 * MINUTE, 1)];
    const atNew = [request(T0 - 60 * MINUTE, 1.2), request(T0 - 50 * MINUTE, 1.2), request(T0 - 40 * MINUTE, 1.2)];
    expect(sinceListing([...atOld, ...atNew], gap).map(log => log.id)).toEqual(atNew.map(log => log.id));
    // The requests already charged at the new price before a sync noticed it confirm it.
    expect(priced([...atOld, ...atNew], B, at(gap))).toMatchObject({ logCheck: { samples: 3, diffPct: 0 }, listedChangedAt: iso(T0) });
    // Only the old ones: nothing confirms the new price yet.
    expect(priced(atOld, B, at(gap))).toMatchObject({ listedOnly: true, listedChangedAt: iso(T0) });
    // Within 2% of the old price is the old price.
    expect(sinceListing([request(T0 - HOUR, 1.015)], gap)).toEqual([]);
    // In the gap at neither price: it counts against the new list, and a true difference shows.
    const third = [request(T0 - 60 * MINUTE, 1.5), request(T0 - 50 * MINUTE, 1.5), request(T0 - 40 * MINUTE, 1.5)];
    expect(priced([...atOld, ...third], B, at(gap)).charged).toMatchObject({ diffPct: 25 });
  });

  it('checks the same way through checkListedPrice, checkAgainstLogs and listedHolds', () => {
    const logs = old();
    expect(checkListedPrice({ billing: 'token', prices: B }, logs, { listing })).toEqual({ listedChangedAt: iso(T0) });
    expect(checkAgainstLogs(B, logs)).toMatchObject({ samples: 3, diffPct: -16.7 });
    expect(checkAgainstLogs(B, logs, listing)).toBeUndefined();
    expect(listedHolds(B, logs)).toBe('disagrees');
    expect(listedHolds(B, logs, listing)).toBe('unchecked');
    // On a marketplace the list is a placeholder: a listing change changes nothing.
    expect(checkListedPrice({ billing: 'token', prices: B }, logs, { listing, marketplace: true })).toEqual(checkListedPrice({ billing: 'token', prices: B }, logs, { marketplace: true }));
  });
});

describe('when each listed price began, from the kept sync points', () => {
  const point = (from: number, to: number, multiplier: number, ratio: number, more: Record<string, PriceComponents> = {}): SeenSyncPoint => ({
    at: iso(from), lastSeenAt: iso(to), multipliers: { x: multiplier, y: 1 },
    base: { [listingKey('x', MODEL)]: { input: 2 * ratio, output: 10 * ratio }, [listingKey('x', 'gpt-6.1-sol')]: { input: 1, output: 5 }, ...more },
  });
  const listedAt = (multiplier: number, ratio: number) => [
    { group: 'x', model: MODEL, billing: 'token' as const, listed: { input: 2 * ratio * multiplier, output: 10 * ratio * multiplier } },
    { group: 'x', model: 'gpt-6.1-sol', billing: 'token' as const, listed: { input: multiplier, output: 5 * multiplier } },
  ];

  it('finds a model price change for that model only', () => {
    const starts = listingStarts([point(T0 - 48 * HOUR, T0 - 30 * HOUR, 1, 1), point(T0 - 10 * HOUR, T0, 1, 1.2)], listedAt(1, 1.2));
    expect(starts).toEqual({ [listingKey('x', MODEL)]: { since: iso(T0 - 10 * HOUR), previous: { prices: A, lastSeenAt: iso(T0 - 30 * HOUR) } } });
  });

  it('counts a change of the group multiplier as a listing change for every model of the group', () => {
    const starts = listingStarts([point(T0 - 48 * HOUR, T0 - 30 * HOUR, 1, 1), point(T0 - 10 * HOUR, T0, 1.25, 1)], listedAt(1.25, 1));
    expect(Object.keys(starts).sort()).toEqual([listingKey('x', 'gpt-6.1-sol'), listingKey('x', MODEL)].sort());
    expect(starts[listingKey('x', 'gpt-6.1-sol')]).toEqual({ since: iso(T0 - 10 * HOUR), previous: { prices: { input: 1, output: 5 }, lastSeenAt: iso(T0 - 30 * HOUR) } });
  });

  it('begins a new period when the listing goes back to an earlier price (A, then B, then A)', () => {
    const points = [point(T0 - 48 * HOUR, T0 - 30 * HOUR, 1, 1), point(T0 - 20 * HOUR, T0 - 10 * HOUR, 1, 1.2), point(T0 - 2 * HOUR, T0, 1, 1)];
    const starts = listingStarts(points, listedAt(1, 1));
    expect(starts[listingKey('x', MODEL)]).toEqual({ since: iso(T0 - 2 * HOUR), previous: { prices: B, lastSeenAt: iso(T0 - 10 * HOUR) } });
    // Requests during the first A are left out: they confirm the A of then, not the A of now.
    const first = [request(T0 - 40 * HOUR, 1), request(T0 - 35 * HOUR, 1), request(T0 - 31 * HOUR, 1)];
    expect(priced(first, A).logCheck).toMatchObject({ samples: 3, diffPct: 0 });
    expect(priced(first, A, starts)).toMatchObject({ listedOnly: true, listedChangedAt: iso(T0 - 2 * HOUR) });
    expect(priced([...first, test(T0 - HOUR, 1)], A, starts).logCheck).toMatchObject({ samples: 1, tests: 1 });
  });

  it('knows no change, and checks as before, with one sync so far, a trimmed history, or no earlier listing of the pair', () => {
    const logs = [request(T0 - 3 * HOUR, 1), request(T0 - 2 * HOUR, 1), request(T0 - HOUR, 1)];
    expect(listingStarts([point(T0 - 2 * HOUR, T0, 1, 1.2)], listedAt(1, 1.2))).toEqual({});
    // Every kept point lists B: the point that listed A was trimmed.
    const trimmed = listingStarts([point(T0 - 20 * HOUR, T0 - 10 * HOUR, 1, 1.2), point(T0 - 2 * HOUR, T0, 1, 1.2, { [listingKey('y', 'new')]: { input: 1, output: 1 } })], listedAt(1, 1.2));
    expect(trimmed).toEqual({});
    expect(priced(logs, B, trimmed)).toEqual(priced(logs, B));
    // A model listed for the first time has no earlier listing.
    const added = listingStarts([point(T0 - 20 * HOUR, T0 - 10 * HOUR, 1, 1), point(T0 - 2 * HOUR, T0, 1, 1, { [listingKey('y', 'new')]: { input: 1, output: 1 } })],
      [...listedAt(1, 1), { group: 'y', model: 'new', billing: 'token', listed: { input: 1, output: 1 } }]);
    expect(added).toEqual({});
    // The newest point must be the read the listed price comes from.
    expect(listingStarts([point(T0 - 48 * HOUR, T0 - 30 * HOUR, 1, 1), point(T0 - 10 * HOUR, T0, 1, 1.2)], listedAt(1, 1.5))).toEqual({});
  });

  it('passes over a sync that did not list the pair: the gap reaches back to the last sync that listed another price', () => {
    // A sync 6 hours ago did not list the model (taken off the list for a while); the one before listed A.
    const without: SeenSyncPoint = { at: iso(T0 - 6 * HOUR), lastSeenAt: iso(T0 - 4 * HOUR), multipliers: { x: 1, y: 1 }, base: { [listingKey('x', 'gpt-6.1-sol')]: { input: 1, output: 5 } } };
    const starts = listingStarts([point(T0 - 30 * HOUR, T0 - 26 * HOUR, 1, 1), without, point(T0, T0, 1, 1.2)], listedAt(1, 1.2));
    expect(starts[listingKey('x', MODEL)]).toEqual({ since: iso(T0), previous: { prices: A, lastSeenAt: iso(T0 - 26 * HOUR) } });
    // The requests at A, a price test among them, neither confirm nor contradict B: no false "Charged −16.7% vs list".
    const old = [request(T0 - 29 * HOUR, 1), test(T0 - 28 * HOUR, 1), request(T0 - 27 * HOUR, 1)];
    expect(priced(old, B).charged).toMatchObject({ diffPct: -16.7 });
    expect(priced(old, B, starts)).toMatchObject({ listedOnly: true, listedChangedAt: iso(T0), real: { input: 1.2, output: 6 } });
    // One made while it was off the list, charged at B, counts for B.
    expect(priced([...old, test(T0 - 5 * HOUR, 1.2)], B, starts).logCheck).toMatchObject({ samples: 1, diffPct: 0, tests: 1 });
    // A sync that showed the group without its multiplier is passed over the same way.
    const noMultiplier: SeenSyncPoint = { ...point(T0 - 6 * HOUR, T0 - 4 * HOUR, 1, 1.2), multipliers: { y: 1 } };
    expect(listingStarts([point(T0 - 30 * HOUR, T0 - 26 * HOUR, 1, 1), noMultiplier, point(T0, T0, 1, 1.2)], listedAt(1, 1.2))[listingKey('x', MODEL)])
      .toEqual(starts[listingKey('x', MODEL)]);
    // Off the list for a sync and back at the same price: one listing, and nothing older lists another price.
    expect(listingStarts([point(T0 - 30 * HOUR, T0 - 26 * HOUR, 1, 1.2), without, point(T0, T0, 1, 1.2)], listedAt(1, 1.2))).toEqual({});
  });

  it('knows no change when the multiplier and the base price change together and the listed price stays the same', () => {
    // ×2 at base 1 / 5, then ×1 at base 2 / 10: the listed price is 2 / 10 in both.
    const doubled: SeenSyncPoint = { at: iso(T0 - 48 * HOUR), lastSeenAt: iso(T0 - 30 * HOUR), multipliers: { x: 2, y: 1 }, base: { [listingKey('x', MODEL)]: { input: 1, output: 5 } } };
    const starts = listingStarts([doubled, point(T0 - 10 * HOUR, T0, 1, 1)], listedAt(1, 1));
    expect(starts).toEqual({});
    const logs = [request(T0 - 40 * HOUR, 1), request(T0 - 35 * HOUR, 1), request(T0 - 31 * HOUR, 1)];
    expect(priced(logs, A, starts)).toMatchObject({ logCheck: { samples: 3, diffPct: 0 } });
    expect(priced(logs, A, starts).listedChangedAt).toBeUndefined();
  });
});

describe('what the listing change leaves alone', () => {
  it('changes nothing on a marketplace, whose list is a placeholder', () => {
    const raw = JSON.parse(readFileSync(new URL('./fixtures/a6api-marketplace.json', import.meta.url), 'utf8'));
    const sync = newApiAdapter.normalize(structuredClone({ status: raw.status, self: raw.self, groups: raw.groups, pricing: raw.pricing, logs: raw.logs, errors: raw.errors }), 'a6');
    // Every listed price "changed" after every request: on any other panel all of them would be left out.
    const listings: ListingStarts = Object.fromEntries(sync.listed.map(item => [listingKey(item.group, item.model), { since: '2026-12-03T17:00:00.000Z', previous: { prices: { input: 9, output: 9 }, lastSeenAt: '2026-12-03T16:59:00.000Z' } }]));
    const input = { upstreamId: 'a6', sync, usdPerRawUnit: 1, mappings: {}, observedAt: '2026-12-03T16:45:00.000Z' };
    expect(Object.keys(listings).length).toBeGreaterThan(0);
    expect(assemble({ ...input, listings })).toEqual(assemble(input));
  });

  it('applies to each key’s check too: a key whose requests all came before the change pays the new list', () => {
    const listing = change(T0, T0 - 30 * MINUTE);
    const keyA = [request(T0 - 3 * HOUR, 1, { key: { id: '1', name: 'key-A' } }), request(T0 - 2 * HOUR, 1, { key: { id: '1', name: 'key-A' } }), request(T0 - HOUR, 1, { key: { id: '1', name: 'key-A' } })];
    const keyB = [request(T0 + 10 * MINUTE, 1.2, { key: { id: '2', name: 'key-B' } }), request(T0 + 20 * MINUTE, 1.2, { key: { id: '2', name: 'key-B' } }), request(T0 + 30 * MINUTE, 1.2, { key: { id: '2', name: 'key-B' } })];
    const options = { usdPerRawUnit: 0.5, observedAt: iso(T0 + HOUR), basis: B, listed: { billing: 'token' as const, prices: B } };
    const paidBy = (prices: ReturnType<typeof keyPrices>) => Object.fromEntries((prices ?? []).map(entry => [entry.name, entry.prices]));
    // Without it, key-A's old requests contradict the new list, so key-A pays its old average.
    expect(paidBy(keyPrices([...keyA, ...keyB], options))).toEqual({ 'key-A': A, 'key-B': B });
    expect(paidBy(keyPrices([...keyA, ...keyB], { ...options, listing }))).toEqual({ 'key-A': B, 'key-B': B });
    // A key whose requests since the change disagree pays what those requests paid, not the old ones.
    const keyC = [request(T0 - HOUR, 1, { key: { id: '3', name: 'key-C' } }), ...[10, 20, 30].map(minutes => request(T0 + minutes * MINUTE, 1.5, { key: { id: '3', name: 'key-C' } }))];
    expect(paidBy(keyPrices([...keyB, ...keyC], { ...options, listing }))['key-C']).toEqual({ input: 3, output: 15 });
    // Its request count is of the requests behind that price: the 3 since, not the 4 of its window.
    expect(keyPrices([...keyB, ...keyC], { ...options, listing })!.find(entry => entry.name === 'key-C')).toMatchObject({ prices: { input: 3, output: 15 }, requests: 3 });
    // Through assemble: the group's price and each key's follow the same boundary.
    const price = priced([...keyA, ...keyB], B, at(listing));
    expect(price.logCheck).toMatchObject({ samples: 3, diffPct: 0 });
    expect(paidBy(price.byKey)).toEqual({ 'key-A': B, 'key-B': B });
  });
});

describe('what Compare prices says a cell is', () => {
  const settings: DashboardSettings = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
  const sourceOf = (price: GroupModelPrice) => compareReport({
    upstreams: [{ upstream: { id: 'p', name: 'P', platform: 'newapi' } as Upstream, prices: [{ ...price, catalogModelId: `anthropic/${MODEL}` }], multipliers: new Map([['x', 1]]) }], settings, selling: null,
  }).rows.find(row => row.catalogModelId === `anthropic/${MODEL}`)!.sources[0]!;

  it('marks “confirmed” only a listed price that requests made at it agreed with', () => {
    const confirmed = sourceOf(priced([request(T0 - 2 * HOUR, 1), request(T0 - HOUR, 1), request(T0 - 30 * MINUTE, 1)], A));
    expect(confirmed).toMatchObject({ source: 'pricing_api', confirmed: true });
    expect(confirmed.listedOnly).toBeUndefined();
    const unconfirmed = sourceOf(priced([], A));
    expect(unconfirmed).toMatchObject({ listedOnly: true });
    expect(unconfirmed.confirmed).toBeUndefined();
    // The price changed to the list inside the 4 hours: the cell is the average of what requests paid, not a confirmed list.
    const changed = sourceOf(priced([request(T0 - 3 * HOUR, 1), request(T0 - 150 * MINUTE, 1), request(T0 - 2 * HOUR, 1), request(T0 - HOUR, 1.2), request(T0 - 50 * MINUTE, 1.2), request(T0 - 40 * MINUTE, 1.2)], B));
    expect(changed).toMatchObject({ listedSince: iso(T0 - HOUR) });
    expect(changed.confirmed).toBeUndefined();
    expect(changed.logCheckPct).toBeUndefined();
  });

  it('never marks a marketplace cell “confirmed”: its list is a placeholder', () => {
    const raw = JSON.parse(readFileSync(new URL('./fixtures/a6api-marketplace.json', import.meta.url), 'utf8'));
    const sync = newApiAdapter.normalize(structuredClone({ status: raw.status, self: raw.self, groups: raw.groups, pricing: raw.pricing, logs: raw.logs, errors: raw.errors }), 'a6');
    const { prices } = assemble({ upstreamId: 'a6', sync, usdPerRawUnit: 1, mappings: {}, observedAt: '2026-12-03T16:45:00.000Z' });
    const report = compareReport({ upstreams: [{ upstream: { id: 'a6', name: 'a6api', platform: 'newapi' } as Upstream, prices, multipliers: new Map() }], settings, selling: null });
    const sources = report.rows.flatMap(row => row.sources);
    expect(sources.some(source => source.source === 'pricing_api' && !source.listedOnly)).toBe(true);
    for (const source of sources) {
      expect(source.marketplace).toBe(true);
      expect(source.confirmed).toBeUndefined();
      expect(source.listedSince).toBeUndefined();
    }
  });
});
